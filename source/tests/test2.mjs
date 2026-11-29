import fs from "node:fs";
import * as C from "../src/core.js";

// folder-style input: fake FileList with webkitRelativePath
const files = [
  { webkitRelativePath: "MyPack/mods/a.jar", name: "a.jar", arrayBuffer: async () => new TextEncoder().encode("A").buffer },
  { webkitRelativePath: "MyPack/config/c.cfg", name: "c.cfg", arrayBuffer: async () => new TextEncoder().encode("C").buffer },
];
const folderSrc = C.srcFromFolder("MyPack", files);
const cf = await C.srcFromZip("cf.zip", (() => {
  // build a small CurseForge zip in-memory
  return null;
})() ?? undefined).catch(()=>null);

const extras = [{ dest: "mods/extra.jar", bytes: new TextEncoder().encode("extra") }];
const steps = [
  { type: "input", label: "MyPack", src: folderSrc },
  { type: "files", label: "extra", entries: extras },
  { type: "url", url: "http://localhost:8099/files/remote.jar", dest: "mods/remote.jar" },
  { type: "cf", project: 306612, file: 1, dest: "mods/jei.jar" },
];
const { pack, formats } = await C.buildPack(steps, { name: "Mixed", version: "0.1", mc: "1.20.1", loader: "fabric", loaderVersion: "0.15.0" });
console.log("formats:", formats.map(f => `${f.label}:${f.format}+${f.added}`).join(", "));
console.log("items:", [...pack.items.keys()]);

const excluded = new Set(["config/c.cfg"]);
const view = C.viewPack(pack, excluded);
console.log("after exclude:", [...view.items.keys()]);

const re = C.globToRegex("mods/*.jar");
console.log("glob mods/*.jar matches mods/a.jar:", re.test("mods/a.jar"), " config/x:", re.test("config/x"), " ** test:", C.globToRegex("config/**").test("config/a/b.cfg"));

// export without fetch: url item has no bytes -> skipped
const r1 = await C.exportPack(view, ["mrpack", "folder"], { fetch: false });
for (const r of r1.results) console.log("no-fetch", r.id, "written", r.written, "skipped", r.skipped.map(s=>s[0]));

// export with fetch: url item downloaded and hashed
const r2 = await C.exportPack(view, ["mrpack", "packwiz"], { fetch: true });
for (const r of r2.results) console.log("fetch", r.id, "written", r.written, "skipped", r.skipped.map(s=>s[0]), "name", r.name);
console.log("warnings", r2.warnings);

// missing mc error surfaces as an error result, not a crash
const { pack: nomc } = await C.buildPack([{ type: "files", entries: extras }]);
const r3 = await C.exportPack(nomc, ["mrpack"]);
console.log("no-mc:", r3.results[0].error);
