import assert from "node:assert/strict";
import JSZip from "jszip";
import { Item, previewItem } from "../src/core.js";

const zip = new JSZip();
zip.file("fabric.mod.json", JSON.stringify({
  name: "Example Mod", description: { en_us: "A test mod" }, icon: "assets/example/icon.png",
}));
zip.file("assets/example/icon.png", new Uint8Array([1, 2, 3, 4]));
const bytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
const preview = await previewItem(new Item("mods/example.jar", { data: bytes }));

assert.equal(preview.name, "Example Mod");
assert.equal(preview.description, "A test mod");
assert.equal(preview.icon.length, 4);
assert.equal(await previewItem(new Item("mods/plain.jar", { data: bytes.slice(0, 2) })), null);
console.log("preview self-check ok");
