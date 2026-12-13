// SignalWire LaML voice webhook.
// SignalWire POSTs application/x-www-form-urlencoded with To/From/CallSid/...
// We look up the dialed number in data/phones.json and respond with LaML.
//
// Brand routing:
//   ALB → Greeting + "Press 1 to be connected" IVR (filters spam),
//         retries the prompt once, then hangs up if no input.
//   SMSSC → Greeting only, then hangup (no forwarding; buyer not yet wired).
//   LPJ → per-listing intro inside the press-1 gate; a key press plays a
//         "can't take your call right now" clip and hangs up (no forward yet).
//   Other brands → Greeting + immediate Dial to the brand forward.

import phones from "../data/phones.json" with { type: "json" };

const FALLBACK_FORWARD = "+14302263095";
const DEFAULT_ACTION = "https://your-n8n-webhook-url.com/call-complete";

// Per-brand press-1 spam-filter prompt. A brand only runs the press-1 IVR when
// it has a prompt here (or a press1_url on its phones.json entry); otherwise it
// falls through to greeting + immediate Dial to the brand forward.
const BRAND_PRESS1 = {
  ALB: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_alb_press1.mp3",
  // SMSSC: greeting -> press-1 spam filter -> Dial the Genex line (+18886651257).
  // Prompt is Jamie (fleet voice), matching the city greetings.
  SMSSC: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_smssc_press1.mp3",
  // GX: Genex-branded PPC site (sellmystructuredsettlement.org). Same flow and
  // audio as SMSSC (the recorded brand name matches); brand=GX in the action
  // query keeps call attribution deterministic.
  GX: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_smssc_press1.mp3",
  // CHB + DHB only (past GBP verification): press-1 gate before the Dial to PL/4BBH.
  // FHB/HHB/SS are NOT gated - their per-number city greetings must keep playing
  // ungated for Google bulk phone verification (verification robocalls cannot press 1).
  // Per-entry press1_url (CHB DMV 32) wins over these.
  CHB: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_chb_press1.mp3",
  DHB: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_dhb_press1.mp3",
  FHB: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_fhb_press1.mp3",
  HHB: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_hhb_press1.mp3",
  SS:  "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_ss_press1.mp3",
};

const HB_RETRY = "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_hb_press1_retry.mp3";
const BRAND_PRESS1_RETRY = { CHB: HB_RETRY, DHB: HB_RETRY, FHB: HB_RETRY, HHB: HB_RETRY, SS: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_ss_press1_retry.mp3" };
// Brands past Google GBP verification: skip the city greeting, forward on ring.
// Greeting mp3s stay in phones.json - re-enable by removing the brand here.
const NO_GREETING_BRANDS = new Set(["DHB", "CHB", "FHB", "HHB", "SS"]);

// Brands with no destination number yet (LPJ = Luxe Private Jet Charter Flights).
// Their numbers run the normal press-1 gate (per-listing intro clip =
// entry.press1_url, which speaks the listing name + address for Google bulk
// phone verification). A key press is answered in voice-digit.js with this
// clip + Hangup. These brands never Dial and never use FALLBACK_FORWARD.
// To go live: add forward + action to the phones.json entries and remove the
// brand here and in voice-digit.js.
const NOT_CONNECTED_BRANDS = {
  LPJ: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_lpj_not_connected.mp3",
  // ASBL = American Small Business Loans (212 numbers, no destination yet).
  ASBL: "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/greetings/_asbl_not_connected.mp3",
};

const DIGIT_HANDLER_URL = "https://ns-voice-handler.vercel.app/api/voice-digit";

// Callers a brand never answers (Fred, 2026-12-12). Exact numbers only; the call is rejected before it is
// answered, so nothing plays and nothing is forwarded.
// ALB: 650-204-1111 is an automated caller that says it is Google Maps checking business hours. It rang 183 ALB
// listing numbers 382 times between 11/5 and 12/12/2026 and got through the press-1 gate to the phone assistant.
// Kept per brand on purpose: brands still waiting on Google phone verification must answer every caller.
const BLOCKED_CALLERS = {
  ALB: new Set(["+16502041111"]),
};
const GATHER_TIMEOUT_SEC = 5;

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeE164(raw) {
  if (!raw) return "";
  const digits = String(raw).replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return digits.startsWith("+") ? digits : "+" + digits;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return Object.fromEntries(new URLSearchParams(req.body));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return Object.fromEntries(new URLSearchParams(raw));
}

function greetingOnlyResponse({ play }) {
  const playTag = play ? `<Play>${xmlEscape(play)}</Play>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${playTag}
  <Hangup/>
</Response>`;
}

function dialResponse({ play, forward, action }) {
  const dialAttrs =
    `record="record-from-answer-dual" action="${xmlEscape(action)}" method="POST"`;
  const playTag = play ? `<Play>${xmlEscape(play)}</Play>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${playTag}
  <Dial ${dialAttrs}>${xmlEscape(forward)}</Dial>
</Response>`;
}

// Citation verification lines (entry.mode === "record_only", added 2026-12-07):
// answer and record so a listing site's spoken verification code can be read
// from the recording. Never forwards, no greeting, no press-1.
function recordOnlyResponse() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record maxLength="180" timeout="20" playBeep="false" finishOnKey="" trim="do-not-trim"/>
  <Hangup/>
</Response>`;
}

// ALB IVR: greeting → press-1 → retry press-1 → hangup if no input.
// SignalWire passes To/Called through to the Gather action URL so the
// digit handler can resolve the brand's forward number from phones.json.
function ivrResponse({ play, prompt, retryPrompt }) {
  const gatherAttrs =
    `numDigits="1" timeout="${GATHER_TIMEOUT_SEC}" ` +
    `action="${xmlEscape(DIGIT_HANDLER_URL)}" method="POST"`;
  const greetingTag = play ? `<Play>${xmlEscape(play)}</Play>` : "";
  const promptTag = `<Play>${xmlEscape(prompt)}</Play>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${greetingTag}
  <Gather ${gatherAttrs}>
    ${promptTag}
  </Gather>
  <Gather ${gatherAttrs}>
    ${retryPrompt ? `<Play>${xmlEscape(retryPrompt)}</Play>` : promptTag}
  </Gather>
  <Hangup/>
</Response>`;
}

export default async function handler(req, res) {
  const body = await readBody(req).catch(() => ({}));
  const query = req.query || {};
  const to = normalizeE164(body.To || body.to || query.To || query.to || "");
  const key = to.replace(/^\+/, "");

  const entry = phones[key];
  const play = entry?.mp3_url || "";
  const forward = entry?.forward || FALLBACK_FORWARD;
  const action = entry?.action || DEFAULT_ACTION;
  const brand = entry?.brand || "";

  const greetingOnlyBrands = new Set([]);
  const press1 = entry?.press1_url || BRAND_PRESS1[brand] || "";
  const from = normalizeE164(body.From || body.from || query.From || query.from || "");
  const blocked = !!from && !!BLOCKED_CALLERS[brand] && BLOCKED_CALLERS[brand].has(from);
  let xml;
  // Timed record window (Fred 2026-12-08): entry.record_until (ISO time, at most 15 min ahead)
  // makes a listing number record calls so a directory's verification call can be read.
  // It reverts on its own once the time passes; a bad or past date changes nothing.
  const recordWindow = entry?.record_until && Date.now() < Date.parse(entry.record_until);
  if (blocked) {
    // Blocked caller for this brand: reject without answering.
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Reject/>
</Response>`;
  } else if (recordWindow && entry?.window_forward) {
    // Ring a person directly (no greeting, no press-1) so they can key in a code by hand.
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="30" record="record-from-answer-dual">${xmlEscape(entry.window_forward)}</Dial>
</Response>`;
  } else if (recordWindow && entry?.window_keypad) {
    // Keypad sites (Data Axle): wait out their prompt, then key in the code (api/voice-window.js).
    const wait = Math.min(Math.max(Number(entry.window_keypad_wait) || 7, 1), 20);
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="${wait}"/>
  <Redirect method="POST">https://ns-voice-handler.vercel.app/api/voice-window?n=${key}</Redirect>
</Response>`;
  } else if (entry?.mode === "record_only" || recordWindow) {
    // Citation verification line: record only, checked before every brand rule.
    xml = recordOnlyResponse();
  } else if (greetingOnlyBrands.has(brand)) {
    xml = greetingOnlyResponse({ play });
  } else if (press1) {
    // Press-1 spam filter in front of the Dial (ALB, and any brand once it has a prompt).
    xml = ivrResponse({ play: NO_GREETING_BRANDS.has(brand) ? "" : play, prompt: press1, retryPrompt: entry?.press1_retry_url || BRAND_PRESS1_RETRY[brand] || "" });
  } else if (NOT_CONNECTED_BRANDS[brand]) {
    // Safety net: a not-connected brand entry with no press-1 clip still never dials.
    xml = greetingOnlyResponse({ play: NOT_CONNECTED_BRANDS[brand] });
  } else {
    // Greeting then immediate Dial to the brand forward (SMSSC -> Genex line).
    // Verified brands (NO_GREETING_BRANDS) forward on ring with no greeting.
    // entry.play_override (e.g. a consent bumper for partner-forwarded numbers) beats the brand skip.
    xml = dialResponse({ play: entry?.play_override || (NO_GREETING_BRANDS.has(brand) ? "" : play), forward, action });
  }

  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("X-NS-Phone-Key", key || "unknown");
  res.setHeader("X-NS-Brand", brand || "unknown");
  res.setHeader("X-NS-Has-Greeting", play ? "1" : "0");
  res.setHeader("X-NS-Blocked", blocked ? "1" : "0");
  res.status(200).send(xml);
}
