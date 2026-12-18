const fs = require("fs");
const path = require("path");
const root = process.argv[2];
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const files = fs.readdirSync(root).filter((f) => /\.(js|html)$/.test(f));
const manifest = read("manifest.json");
const en = JSON.parse(read("_locales/en/messages.json"));
const pl = JSON.parse(read("_locales/pl/messages.json"));
const used = new Set();
for (const m of manifest.matchAll(/__MSG_(\w+)__/g)) used.add(m[1]);
for (const f of files) {
  const src = read(f);
  for (const m of src.matchAll(/\bt\(\s*"(\w+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/getMessage\(\s*"(\w+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/data-i18n[\w-]*="(\w+)"/g)) used.add(m[1]);
  // ternaries inside t(...): t(cond ? "a" : "b")
  for (const m of src.matchAll(/\bt\([^()]*?\?\s*"(\w+)"\s*:\s*"(\w+)"/g)) { used.add(m[1]); used.add(m[2]); }
  // keys listed in lookup tables
  for (const m of src.matchAll(/(?:label|hint):\s*"(\w+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/\["(view\w+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/:\s*"(cmd\w+)"/g)) used.add(m[1]);
}
const keysEn = new Set(Object.keys(en));
const keysPl = new Set(Object.keys(pl));
let bad = 0;
for (const k of used) if (!keysEn.has(k)) { console.log("MISSING in en:", k); bad++; }
for (const k of keysEn) if (!keysPl.has(k)) { console.log("MISSING in pl:", k); bad++; }
for (const k of keysPl) if (!keysEn.has(k)) { console.log("EXTRA in pl:", k); bad++; }
for (const k of keysEn) if (!used.has(k)) { console.log("UNUSED:", k); bad++; }
for (const k of keysEn) {
  const a = Object.keys(en[k].placeholders || {}).sort().join();
  const b = Object.keys(pl[k]?.placeholders || {}).sort().join();
  if (a !== b) { console.log("PLACEHOLDER MISMATCH:", k, a, b); bad++; }
}
if (en.extDescription.message.length > 132 || pl.extDescription.message.length > 132) { console.log("description too long"); bad++; }
console.log(bad ? `${bad} problem(s)` : `i18n ok (${keysEn.size} keys, ${used.size} used)`);
process.exit(bad ? 1 : 0);
