import fs from "node:fs";
import * as C from "../src/core.js";

const skpack = fs.readFileSync("/mnt/user-data/uploads/PvP_Optimized__MODPACK_.skpack");
const src = await C.srcFromZip("pack.skpack", skpack);
const { pack, formats } = await C.buildPack([{ type: "input", label: "pack.skpack", src }]);
console.log("format:", formats[0].format, "items:", pack.items.size, "name:", pack.name, pack.mc, pack.loader, pack.loaderVersion);

const all = Object.keys(C.TARGETS);
const { results, warnings } = await C.exportPack(pack, all, { fetch: false });
for (const r of results) {
  if (r.error) { console.log("FAIL", r.id, r.error); continue; }
  console.log(r.id.padEnd(11), "written", String(r.written).padStart(4), "skipped", String(r.skipped.length).padStart(3), "->", r.name, r.blob.size, "bytes");
}
console.log("warnings:", warnings);

// round trip each archive back through the readers
for (const r of results.filter((x) => !x.error)) {
  const buf = Buffer.from(await r.blob.arrayBuffer());
  const s = await C.srcFromZip(r.name, buf);
  const { pack: p2, formats: f2 } = await C.buildPack([{ type: "input", label: r.name, src: s }]);
  console.log("roundtrip", r.id.padEnd(11), "detected", f2[0].format.padEnd(10), "items", p2.items.size, "mods", [...p2.items.values()].filter(i=>i.kind()==="mod").length, "linked", [...p2.items.values()].filter(i=>i.urls.length||i.cf).length);
}
