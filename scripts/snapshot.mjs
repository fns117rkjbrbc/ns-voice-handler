// Calls the voice handler for every number in phones.json (plus extras) and writes key -> response XML.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const repo = process.argv[2], out = process.argv[3], extras = process.argv.slice(4);
const { default: handler } = await import(pathToFileURL(path.join(repo, "api/voice.js")).href + "?t=" + Date.now());
const phones = JSON.parse(fs.readFileSync(path.join(repo, "data/phones.json"), "utf8"));
const keys = [...new Set([...Object.keys(phones), ...extras])];
const result = {};
for (const k of keys) {
  let xml = null;
  const res = { setHeader() {}, status() { return this; }, send(x) { xml = x; } };
  await handler({ body: { To: "+" + k }, query: {} }, res);
  result[k] = xml;
}
fs.writeFileSync(out, JSON.stringify(result));
console.log("numbers:", keys.length);
