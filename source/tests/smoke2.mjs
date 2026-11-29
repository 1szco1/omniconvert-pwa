import fs from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM(fs.readFileSync("../index.html", "utf8"), { pretendToBeVisual: true, url: "https://example.test/" });
const w = dom.window;
globalThis.window = w;
globalThis.document = w.document;
globalThis.HTMLElement = w.HTMLElement;
globalThis.Node = w.Node;
globalThis.matchMedia = () => ({ matches: false });
globalThis.URL.createObjectURL = () => "blob:test";
globalThis.URL.revokeObjectURL = () => {};
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node-test", onLine: true }, configurable: true });
const errors = [];
process.on("uncaughtException", (e) => errors.push(e.message));

(0, eval)(fs.readFileSync("../app.js", "utf8"));

const $ = (id) => w.document.getElementById(id);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(100); } return false; };
await wait(300);

// 1. import the skpack through the real file input
const bytes = fs.readFileSync("/mnt/user-data/uploads/PvP_Optimized__MODPACK_.skpack");
Object.defineProperty($("packs-input"), "files", { value: [new File([bytes], "PvP_Optimized__MODPACK_.skpack")] });
$("packs-input").dispatchEvent(new w.Event("change"));
await until(() => $("items").children.length > 0);
console.log("steps:", $("steps").textContent);
console.log("summary:\n" + $("summary").textContent);
console.log("rows rendered:", $("items").children.length, "| metadata placeholder mc:", $("meta-mc").placeholder, "| name:", $("meta-name").placeholder);

// 2. uncheck one item (optional removal)
const firstBox = $("items").querySelector("input[type=checkbox]");
firstBox.checked = false;
firstBox.dispatchEvent(new w.Event("change"));
console.log("after uncheck:", $("summary").textContent.split("\n").pop());

// 3. glob uncheck
$("glob").value = "resourcepacks/*";
$("apply-glob").dispatchEvent(new w.Event("click"));
console.log("after glob:", $("summary").textContent.split("\n").pop());
$("include-all").dispatchEvent(new w.Event("click"));

// 4. export two formats through the real build button
[...w.document.querySelectorAll("input[name=target]")].forEach((i) => (i.checked = ["mrpack", "packwiz"].includes(i.value)));
$("build").dispatchEvent(new w.Event("click"));
await until(() => $("results").querySelector(".result"));
console.log("results:", [...$("results").querySelectorAll(".result strong")].map((s) => s.textContent));
console.log("download links:", [...$("results").querySelectorAll("a.button")].map((a) => a.getAttribute("download")));
console.log("bundle button:", [...$("results").querySelectorAll("button")].map((b) => b.textContent));
console.log("uncaught errors:", errors.length ? errors : "none");
process.exit(0);
