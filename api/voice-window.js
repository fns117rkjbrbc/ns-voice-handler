// Keypad step of a timed record window (Fred 2026-12-08).
// Some directories (Data Axle) show a code on screen, call the listing number,
// and ask the answerer to key the code in. voice.js answers such a call, waits for
// the prompt, then redirects here. We read the code from a one-line public file
// (ns-greetings: verify/<number>.txt, written the moment the code appears),
// key it in, and record the reply so the result can be checked.
// Only works while the number's record_until is in the future; otherwise it just hangs up.

import phones from "../data/phones.json" with { type: "json" };

const CODE_BASE = "https://pub-ea83f771b0e5402ab21e46c842f82083.r2.dev/verify/";

export default async function handler(req, res) {
  const n = String((req.query || {}).n || "").replace(/\D/g, "");
  const entry = phones[n];
  const open = entry?.record_until && Date.now() < Date.parse(entry.record_until);
  let digits = "";
  if (open) {
    try {
      const r = await fetch(`${CODE_BASE}${n}.txt?t=${Date.now()}`, { cache: "no-store" });
      if (r.ok) {
        const t = (await r.text()).trim();
        if (/^[0-9*#]{1,16}$/.test(t)) digits = t.endsWith("#") ? t : t + "#"; // Data Axle wants the code then # (12/19)
      }
    } catch {
      // no code file: record only
    }
  }
  const xml = open
    ? `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${digits ? `<Play digits="w${digits.split("").join("w")}"/>` : ""}
  <Record maxLength="40" timeout="10" playBeep="false" finishOnKey="" trim="do-not-trim"/>
  <Hangup/>
</Response>`
    : `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("X-NS-Window-Digits", digits ? "1" : "0");
  res.status(200).send(xml);
}
