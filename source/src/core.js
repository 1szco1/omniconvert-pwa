// omniconvert core: read / add / select / write modpacks between launcher formats.
// Runs in the browser and in Node (for tests). No DOM access in this file.

import JSZip from "jszip";
import { parse as parseToml } from "smol-toml";

export const LOADERS = ["fabric", "forge", "quilt", "neoforge"];

const MRPACK_DEP = { fabric: "fabric-loader", forge: "forge", quilt: "quilt-loader", neoforge: "neoforge" };
const MRPACK_DEP_REV = Object.fromEntries(Object.entries(MRPACK_DEP).map(([k, v]) => [v, k]));
const PRISM_UID = {
  fabric: "net.fabricmc.fabric-loader", forge: "net.minecraftforge",
  quilt: "org.quiltmc.quilt-loader", neoforge: "net.neoforged",
};
const PRISM_UID_REV = Object.fromEntries(Object.entries(PRISM_UID).map(([k, v]) => [v, k]));
const PRISM_NAME = { fabric: "Fabric Loader", forge: "Forge", quilt: "Quilt Loader", neoforge: "NeoForge" };
const MR_CDN = /cdn\.modrinth\.com\/data\/([^/]+)\/versions\/([^/]+)\//;

const enc = new TextEncoder();
const dec = new TextDecoder();

export class OmniError extends Error {}

// ---------------------------------------------------------------- helpers
export function normPath(p) {
  const parts = String(p).replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter((x) => x !== "" && x !== ".");
  if (parts.includes("..")) throw new OmniError(`unsafe path rejected: ${p}`);
  return parts.join("/");
}

const legacyFix = (p) => p.split("#U00a7").join("\u00a7");

export function kindOf(path) {
  const top = path.split("/", 1)[0];
  return { mods: "mod", resourcepacks: "resourcepack", shaderpacks: "shaderpack", datapacks: "datapack" }[top] || "other";
}

async function digestHex(alg, bytes) {
  const buf = await crypto.subtle.digest(alg, bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const sha1 = (b) => digestHex("SHA-1", b);
export const sha256 = (b) => digestHex("SHA-256", b);
export const sha512 = (b) => digestHex("SHA-512", b);

export function slug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "pack";
}

// Minimal glob: * stays in one folder, ** crosses folders, ? is one non-slash char.
export function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const re = esc.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp("^" + re + "$");
}

// ---------------------------------------------------------------- model
export class Item {
  constructor(path, opts = {}) {
    Object.assign(this, {
      path, enabled: true, required: true, env: null, sha1: null, sha512: null,
      size: null, urls: [], cf: null, mr: null, data: null, origin: "local",
    }, opts);
  }
  kind() { return kindOf(this.path); }
  side() {
    if (!this.env) return "both";
    const c = (this.env.client ?? "required") !== "unsupported";
    const s = (this.env.server ?? "required") !== "unsupported";
    return c && s ? "both" : c ? "client" : "server";
  }
}

export class Pack {
  constructor() {
    this.name = ""; this.version = ""; this.author = ""; this.summary = "";
    this.mc = null; this.loader = null; this.loaderVersion = null; this.icon = null;
    this.items = new Map(); this.notes = []; this.preferLast = false;
  }
  note(msg) { this.notes.push(msg); }
  add(item, replace = false) {
    item.path = normPath(item.path);
    if (this.items.has(item.path)) {
      if (!(replace || this.preferLast)) {
        this.note(`conflict on ${item.path}: kept the existing one`);
        return false;
      }
      this.note(`conflict on ${item.path}: replaced with the new one`);
    }
    this.items.set(item.path, item);
    return true;
  }
  absorb(meta) {
    for (const [k, v] of Object.entries(meta)) {
      if (v === null || v === undefined || v === "") continue;
      const cur = this[k];
      if (!cur) this[k] = v;
      else if (cur !== v && ["mc", "loader", "loaderVersion"].includes(k)) {
        this.note(`${k} differs between inputs: kept ${cur}, ignored ${v}`);
      }
    }
  }
}

// ---------------------------------------------------------------- sources
// A Src is a flat map of name -> async reader, for zips and folders alike.
export class Src {
  constructor(label, map, isFolder) {
    this.label = label; this.map = map; this.isFolder = isFolder;
  }
  names() { return [...this.map.keys()]; }
  has(n) { return this.map.has(n); }
  read(n) {
    const f = this.map.get(n);
    if (!f) throw new OmniError(`missing ${n} in ${this.label}`);
    return f();
  }
  async text(n) { return dec.decode(await this.read(n)); }
}

export async function srcFromZip(label, data) {
  const zip = await JSZip.loadAsync(data);
  const map = new Map();
  zip.forEach((rel, entry) => {
    if (!entry.dir) map.set(rel, () => entry.async("uint8array"));
  });
  return new Src(label, map, false);
}

// From <input type="file" webkitdirectory> (a FileList with webkitRelativePath)
export function srcFromFolder(label, fileList) {
  const files = [...fileList];
  const first = files[0] && files[0].webkitRelativePath;
  const root = first ? first.split("/")[0] : "";
  const map = new Map();
  for (const f of files) {
    let rel = f.webkitRelativePath || f.name;
    if (root && rel.startsWith(root + "/")) rel = rel.slice(root.length + 1);
    map.set(rel, async () => new Uint8Array(await f.arrayBuffer()));
  }
  return new Src(label, map, true);
}

async function takeOverrides(src, prefix, pack, { fix = false, replace = false } = {}) {
  let n = 0;
  for (const raw of src.names()) {
    if (!raw.startsWith(prefix)) continue;
    let rel = raw.slice(prefix.length);
    if (!rel) continue;
    if (fix) rel = legacyFix(rel);
    pack.add(new Item(rel, { data: await src.read(raw), origin: "bundled" }), replace);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- readers
export async function readMrpack(src, pack) {
  const idx = JSON.parse(await src.text("modrinth.index.json"));
  const deps = idx.dependencies || {};
  let loader = null, loaderVersion = null;
  for (const [k, v] of Object.entries(deps)) {
    if (MRPACK_DEP_REV[k]) { loader = MRPACK_DEP_REV[k]; loaderVersion = v; }
  }
  pack.absorb({ name: idx.name, version: idx.versionId, summary: idx.summary, mc: deps.minecraft, loader, loaderVersion });
  for (const f of idx.files || []) {
    const h = f.hashes || {};
    const urls = [...(f.downloads || [])];
    let mr = null;
    for (const u of urls) {
      const m = MR_CDN.exec(u);
      if (m) { mr = [m[1], m[2]]; break; }
    }
    pack.add(new Item(f.path, {
      env: f.env || null, sha1: h.sha1 || null, sha512: h.sha512 || null,
      size: f.fileSize ?? null, urls, mr, origin: "mrpack",
    }));
  }
  await takeOverrides(src, "overrides/", pack);
  await takeOverrides(src, "client-overrides/", pack, { replace: true });
  if (src.names().some((n) => n.startsWith("server-overrides/"))) {
    pack.note("server-overrides/ was not read (this tool keeps client-side packs)");
  }
}

export async function readCurseforge(src, pack) {
  const m = JSON.parse(await src.text("manifest.json"));
  const mc = m.minecraft || {};
  let loader = null, loaderVersion = null;
  for (const ml of mc.modLoaders || []) {
    const idx = (ml.id || "").indexOf("-");
    const name = idx >= 0 ? ml.id.slice(0, idx) : ml.id;
    const ver = idx >= 0 ? ml.id.slice(idx + 1) : null;
    if (LOADERS.includes(name) && (ml.primary || loader === null)) { loader = name; loaderVersion = ver || null; }
  }
  pack.absorb({ name: m.name, version: m.version, author: m.author, mc: mc.version, loader, loaderVersion });
  const files = m.files || [];
  for (const f of files) {
    const pid = Number(f.projectID), fid = Number(f.fileID);
    pack.add(new Item(`mods/cf-${pid}-${fid}.jar`, { required: f.required ?? true, cf: [pid, fid], origin: "curseforge" }));
  }
  if (files.length) {
    pack.note("CurseForge manifests carry no file names; mods are named mods/cf-<project>-<file>.jar until you rename them");
  }
  await takeOverrides(src, (m.overrides || "overrides") + "/", pack);
}

export async function readSkpack(src, pack) {
  const d = JSON.parse(await src.text("skpack.json"));
  const mc = d.minecraft || {};
  pack.absorb({ name: d.name, version: d.version, mc: mc.minecraftVersion, loader: mc.gameType, loaderVersion: mc.loaderVersion });
  const iconName = (d.icon && d.icon.value) || "icon.png";
  if (src.has(iconName)) pack.icon = await src.read(iconName);
  for (const f of d.files || []) {
    const it = new Item(legacyFix(f.path), {
      enabled: f.enabled ?? true, size: f.size ?? null, urls: [...(f.downloads || [])], origin: "sklauncher",
    });
    const h = f.hashes || {};
    it.sha1 = h.sha1 || null;
    it.sha512 = h.sha512 || null;
    if (f.source === "modrinth" && f.projectId && f.versionId) it.mr = [String(f.projectId), String(f.versionId)];
    else if (f.source === "curseforge" && f.projectId && f.versionId) it.cf = [Number(f.projectId), Number(f.versionId)];
    pack.add(it);
  }
  await takeOverrides(src, "overrides/", pack, { fix: true });
}

export async function readPrism(src, pack) {
  const mm = JSON.parse(await src.text("mmc-pack.json"));
  let mc = null, loader = null, loaderVersion = null;
  for (const c of mm.components || []) {
    if (c.uid === "net.minecraft") mc = c.version;
    else if (PRISM_UID_REV[c.uid]) { loader = PRISM_UID_REV[c.uid]; loaderVersion = c.version; }
  }
  let name = "";
  if (src.has("instance.cfg")) {
    for (const line of (await src.text("instance.cfg")).split(/\r?\n/)) {
      if (line.startsWith("name=")) name = line.slice(5).trim();
    }
  }
  pack.absorb({ name, mc, loader, loaderVersion });
  const game = src.names().some((n) => n.startsWith("minecraft/")) ? "minecraft/" : ".minecraft/";
  await takeOverrides(src, game, pack);
}

export async function readPackwiz(src, pack) {
  const pk = parseToml(await src.text("pack.toml"));
  const vers = pk.versions || {};
  const loader = LOADERS.find((k) => k in vers) || null;
  pack.absorb({
    name: pk.name, author: pk.author, version: pk.version, mc: vers.minecraft,
    loader, loaderVersion: loader ? vers[loader] : null,
  });
  const indexFile = (pk.index && pk.index.file) || "index.toml";
  const idx = parseToml(await src.text(indexFile));
  for (const entry of idx.files || []) {
    const rel = entry.file;
    if (!entry.metafile) {
      pack.add(new Item(rel, { data: await src.read(rel), origin: "packwiz" }));
      continue;
    }
    const meta = parseToml(await src.text(rel));
    const cut = rel.lastIndexOf("/");
    const parent = cut >= 0 ? rel.slice(0, cut + 1) : "";
    const side = meta.side || "both";
    const it = new Item(parent + meta.filename, {
      env: side === "client" ? { client: "required", server: "unsupported" }
         : side === "server" ? { client: "unsupported", server: "required" } : null,
      origin: "packwiz",
    });
    const dl = meta.download || {};
    if (dl.url) it.urls = [dl.url];
    if (dl["hash-format"] === "sha1") it.sha1 = dl.hash;
    if (dl["hash-format"] === "sha512") it.sha512 = dl.hash;
    const upd = meta.update || {};
    if (upd.modrinth) it.mr = [String(upd.modrinth["mod-id"]), String(upd.modrinth.version)];
    if (upd.curseforge) it.cf = [Number(upd.curseforge["project-id"]), Number(upd.curseforge["file-id"])];
    pack.add(it);
  }
}

export async function readFolder(src, pack) {
  if (!pack.name) pack.name = src.label.replace(/\.[^.]+$/, "");
  if (!src.isFolder) pack.note("unrecognized archive: every file was read as-is");
  await takeOverrides(src, "", pack);
}

export function detect(src) {
  const names = new Set(src.names());
  if (names.has("modrinth.index.json")) return "mrpack";
  if (names.has("skpack.json")) return "skpack";
  if (names.has("pack.toml")) return "packwiz";
  if (names.has("manifest.json")) return "curseforge";
  if (names.has("mmc-pack.json")) return "prism";
  return "folder";
}

export const READERS = {
  mrpack: readMrpack, curseforge: readCurseforge, skpack: readSkpack,
  prism: readPrism, packwiz: readPackwiz, folder: readFolder,
};

// ---------------------------------------------------------------- fetching
export class Ctx {
  constructor(fetchEnabled) { this.fetch = !!fetchEnabled; this.warnings = []; }
  warn(msg) { this.warnings.push(msg); }
}

export async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new OmniError(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// Make sure item.data exists (downloading when fetching is enabled), then fill hashes.
export async function materialize(item, ctx, needHash = false) {
  if (!item.data && ctx.fetch && item.urls.length) {
    for (const u of item.urls) {
      let data;
      try {
        data = await download(u);
      } catch (e) {
        ctx.warn(`${item.path}: download failed from ${u} (${e.message})`);
        continue;
      }
      if ((item.sha512 && (await sha512(data)) !== item.sha512) ||
          (item.sha1 && (await sha1(data)) !== item.sha1)) {
        ctx.warn(`${item.path}: hash mismatch from ${u}, not used`);
        continue;
      }
      item.data = data;
      break;
    }
  }
  if (!item.data) return false;
  if (needHash) {
    if (!item.sha1) item.sha1 = await sha1(item.data);
    if (!item.sha512) item.sha512 = await sha512(item.data);
  }
  item.size = item.size || item.data.length;
  return true;
}

// ---------------------------------------------------------------- previews
function firstText(v) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") return firstText(Object.values(v)[0]);
  return "";
}

// Read a mod's own name, description and icon out of its bundled jar.
export async function previewItem(item) {
  if (!item.data || !/\.(jar|zip)$/i.test(item.path)) return null;
  try {
    const zip = await JSZip.loadAsync(item.data);
    let name = "", description = "", icon = "";
    const fabric = zip.file("fabric.mod.json");
    if (fabric) {
      const j = JSON.parse(await fabric.async("string"));
      name = firstText(j.name); description = firstText(j.description); icon = j.icon;
    } else {
      const quilt = zip.file("quilt.mod.json");
      if (quilt) {
        const j = JSON.parse(await quilt.async("string"));
        const m = j.quilt_loader?.metadata || j.metadata || {};
        name = firstText(m.name); description = firstText(m.description); icon = m.icon;
      } else {
        const toml = zip.file("META-INF/mods.toml");
        if (toml) {
          const m = (parseToml(await toml.async("string")).mods || [])[0] || {};
          name = m.displayName || m.name || ""; description = m.description || ""; icon = m.logoFile || "";
        } else {
          const info = zip.file("mcmod.info");
          if (info) {
            const j = JSON.parse(await info.async("string"));
            const m = Array.isArray(j) ? j[0] || {} : j;
            name = m.name || ""; description = m.description || ""; icon = m.logoFile || "";
          }
        }
      }
    }
    const iconPath = (typeof icon === "string" ? icon : icon?.x || icon?.icon || firstText(icon)).replace(/^\/+/, "");
    const iconFile = iconPath && zip.file(iconPath);
    const iconData = iconFile ? await iconFile.async("uint8array") : null;
    if (!name && !description && !iconData) return null;
    return { name, description: String(description).replace(/\s+/g, " ").slice(0, 240), icon: iconData };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- writers
// Every writer returns { files: Map<path, string|Uint8Array>, written, skipped: [[path, reason]] }

function requireMc(pack) {
  if (!pack.mc) throw new OmniError("pack has no Minecraft version; set it in Metadata");
  if (pack.loader && !pack.loaderVersion) throw new OmniError(`loader ${pack.loader} has no version; set it in Metadata`);
}

const ordered = (pack) => [...pack.items.values()];

export async function writeMrpack(pack, ctx) {
  requireMc(pack);
  const files = [], overrides = [], skipped = [];
  for (const it of ordered(pack)) {
    if (!it.enabled) { skipped.push([it.path, "disabled (mrpack has no disabled state)"]); continue; }
    if (it.urls.length && !(it.sha1 && it.sha512)) await materialize(it, ctx, true);
    if (it.urls.length && it.sha1 && it.sha512) {
      const e = { path: it.path, hashes: { sha1: it.sha1, sha512: it.sha512 }, downloads: it.urls };
      if (it.size) e.fileSize = it.size;
      if (it.env) e.env = it.env;
      files.push(e);
      continue;
    }
    if (await materialize(it, ctx)) { overrides.push(it); continue; }
    skipped.push([it.path, "no download URL with hashes and no bundled bytes (use Fetch)"]);
  }
  const deps = { minecraft: pack.mc };
  if (pack.loader) deps[MRPACK_DEP[pack.loader]] = pack.loaderVersion;
  const index = { formatVersion: 1, game: "minecraft", versionId: pack.version || "1.0.0",
                  name: pack.name || "Untitled", files, dependencies: deps };
  if (pack.summary) index.summary = pack.summary;
  const out = new Map([["modrinth.index.json", JSON.stringify(index, null, 2)]]);
  for (const it of overrides) out.set("overrides/" + it.path, it.data);
  return { files: out, written: files.length + overrides.length, skipped };
}

export async function writeCurseforge(pack, ctx) {
  requireMc(pack);
  const fileList = [], overrides = [], skipped = [];
  for (const it of ordered(pack)) {
    if (!it.enabled) { skipped.push([it.path, "disabled (CurseForge manifests have no disabled state)"]); continue; }
    if (it.cf) { fileList.push({ projectID: it.cf[0], fileID: it.cf[1], required: it.required }); continue; }
    if (await materialize(it, ctx)) { overrides.push(it); continue; }
    skipped.push([it.path, "no CurseForge IDs and no bundled bytes (CurseForge can only reference CurseForge files)"]);
  }
  const mc = { version: pack.mc, modLoaders: [] };
  if (pack.loader) mc.modLoaders.push({ id: `${pack.loader}-${pack.loaderVersion}`, primary: true });
  const manifest = { minecraft: mc, manifestType: "minecraftModpack", manifestVersion: 1,
    name: pack.name || "Untitled", version: pack.version || "1.0.0", author: pack.author || "",
    files: fileList, overrides: "overrides" };
  const out = new Map([["manifest.json", JSON.stringify(manifest, null, 2)]]);
  for (const it of overrides) out.set("overrides/" + it.path, it.data);
  return { files: out, written: fileList.length + overrides.length, skipped };
}

export async function writeSkpack(pack, ctx) {
  requireMc(pack);
  const entries = [], overrides = [], skipped = [];
  for (const it of ordered(pack)) {
    if (!it.enabled && !(it.mr || it.cf)) { skipped.push([it.path, "disabled bundled file (cannot be represented)"]); continue; }
    if (it.mr && it.urls.length) {
      if (!(it.sha1 && it.sha512)) await materialize(it, ctx, true);
      if (it.sha1 && it.sha512) {
        entries.push({ path: it.path, enabled: it.enabled, contentType: it.kind(), source: "modrinth",
          projectId: it.mr[0], versionId: it.mr[1], hashes: { sha1: it.sha1, sha512: it.sha512 },
          size: it.size || 0, downloads: it.urls });
        continue;
      }
    }
    if (it.cf) {
      entries.push({ path: it.path, enabled: it.enabled, contentType: it.kind(), source: "curseforge",
        projectId: String(it.cf[0]), versionId: String(it.cf[1]), size: it.size || 0 });
      continue;
    }
    if (await materialize(it, ctx)) {
      if (it.enabled) overrides.push(it);
      else skipped.push([it.path, "disabled bundled file (cannot be represented)"]);
      continue;
    }
    skipped.push([it.path, "no Modrinth/CurseForge ID and no bundled bytes (SKLauncher entries need one; use Fetch)"]);
  }
  const doc = {
    formatVersion: 1, game: "minecraft", name: pack.name || "Untitled", version: pack.version || "1.0.0",
    createdAt: new Date().toISOString(), launcherVersion: "omniconvert-pwa-1.0",
    minecraft: { gameType: pack.loader || "vanilla", minecraftVersion: pack.mc, loaderVersion: pack.loaderVersion || "" },
    files: entries,
  };
  const out = new Map();
  if (pack.icon) {
    doc.icon = { kind: "file", value: "icon.png" };
    out.set("icon.png", pack.icon);
  }
  out.set("skpack.json", JSON.stringify(doc, null, 2));
  for (const it of overrides) out.set("overrides/" + it.path, it.data);
  return { files: out, written: entries.length + overrides.length, skipped };
}

export async function writePrism(pack, ctx) {
  requireMc(pack);
  const bundled = [], skipped = [];
  for (const it of ordered(pack)) {
    if (!it.enabled) { skipped.push([it.path, "disabled (Prism needs files present)"]); continue; }
    if (await materialize(it, ctx)) bundled.push(it);
    else skipped.push([it.path, "Prism needs the file itself and none is bundled (use Fetch)"]);
  }
  const components = [{ cachedName: "Minecraft", cachedVersion: pack.mc, important: true, uid: "net.minecraft", version: pack.mc }];
  if (pack.loader) {
    components.push({ cachedName: PRISM_NAME[pack.loader], cachedVersion: pack.loaderVersion,
      uid: PRISM_UID[pack.loader], version: pack.loaderVersion });
  }
  const out = new Map([
    ["mmc-pack.json", JSON.stringify({ components, formatVersion: 1 }, null, 2)],
    ["instance.cfg", `InstanceType=OneSix\nname=${pack.name || "Untitled"}\niconKey=default\n`],
  ]);
  for (const it of bundled) out.set("minecraft/" + it.path, it.data);
  return { files: out, written: bundled.length, skipped };
}

function pwMetafile(it, stem, basename) {
  const q = (s) => JSON.stringify(s);
  const lines = [`name = ${q(stem)}`, `filename = ${q(basename)}`, `side = "${it.side()}"`, ""];
  if (it.cf) {
    lines.push("[download]", 'mode = "metadata:curseforge"', "");
  } else {
    const [algo, digest] = it.sha512 ? ["sha512", it.sha512] : ["sha1", it.sha1];
    lines.push("[download]", `url = ${q(it.urls[0])}`, `hash-format = "${algo}"`, `hash = ${q(digest)}`, "");
  }
  if (it.mr) lines.push("[update.modrinth]", `mod-id = ${q(it.mr[0])}`, `version = ${q(it.mr[1])}`, "");
  if (it.cf) lines.push("[update.curseforge]", `file-id = ${it.cf[1]}`, `project-id = ${it.cf[0]}`, "");
  return lines.join("\n");
}

export async function writePackwiz(pack, ctx) {
  requireMc(pack);
  const out = new Map(), rows = [], skipped = [];
  const sorted = ordered(pack).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const it of sorted) {
    if (!it.enabled) { skipped.push([it.path, "disabled (packwiz enable state not mapped)"]); continue; }
    if (it.urls.length && !(it.sha1 || it.sha512)) await materialize(it, ctx, true);
    const linked = !!it.cf || (it.urls.length > 0 && !!(it.sha1 || it.sha512));
    if (linked) {
      const cut = it.path.lastIndexOf("/");
      const parent = cut >= 0 ? it.path.slice(0, cut) : "";
      const base = it.path.slice(cut + 1);
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const rel = (parent ? parent + "/" : "") + slug(stem) + ".pw.toml";
      const text = pwMetafile(it, stem, base);
      out.set(rel, text);
      rows.push({ file: rel, hash: await sha256(enc.encode(text)), metafile: true });
      continue;
    }
    if (await materialize(it, ctx)) {
      out.set(it.path, it.data);
      rows.push({ file: it.path, hash: await sha256(it.data) });
      continue;
    }
    skipped.push([it.path, "no link with hashes and no bundled bytes (use Fetch)"]);
  }
  const lines = ['hash-format = "sha256"', ""];
  for (const r of rows) {
    lines.push("[[files]]", `file = ${JSON.stringify(r.file)}`, `hash = ${JSON.stringify(r.hash)}`);
    if (r.metafile) lines.push("metafile = true");
    lines.push("");
  }
  const indexText = lines.join("\n");
  out.set("index.toml", indexText);
  const pl = [`name = ${JSON.stringify(pack.name || "Untitled")}`];
  if (pack.author) pl.push(`author = ${JSON.stringify(pack.author)}`);
  pl.push(`version = ${JSON.stringify(pack.version || "1.0.0")}`, 'pack-format = "packwiz:1.1.0"', "",
    "[index]", 'file = "index.toml"', 'hash-format = "sha256"',
    `hash = ${JSON.stringify(await sha256(enc.encode(indexText)))}`, "",
    "[versions]", `minecraft = ${JSON.stringify(pack.mc)}`);
  if (pack.loader) pl.push(`${pack.loader} = ${JSON.stringify(pack.loaderVersion)}`);
  out.set("pack.toml", pl.join("\n") + "\n");
  return { files: out, written: rows.length, skipped };
}

export async function writeFolder(pack, ctx) {
  const out = new Map(), skipped = [];
  let written = 0;
  for (const it of ordered(pack)) {
    if (!it.enabled) { skipped.push([it.path, "disabled (folder output has no disabled state)"]); continue; }
    if (await materialize(it, ctx)) { out.set(it.path, it.data); written++; }
    else skipped.push([it.path, "not bundled and no bytes (use Fetch)"]);
  }
  return { files: out, written, skipped };
}

// ext = the extension of the archive we hand back to the user
export const TARGETS = {
  mrpack:     { label: "Modrinth (.mrpack)",        ext: ".mrpack", write: writeMrpack },
  curseforge: { label: "CurseForge (.zip)",         ext: ".zip",    write: writeCurseforge },
  skpack:     { label: "SKLauncher (.skpack)",      ext: ".skpack", write: writeSkpack },
  prism:      { label: "Prism / MultiMC (.zip)",    ext: ".zip", write: writePrism },
  packwiz:    { label: "packwiz (folder, zipped)",  ext: ".zip", write: writePackwiz },
  folder:     { label: "Plain folder (zipped)",     ext: ".zip", write: writeFolder },
};

export async function archiveBlob(files) {
  const z = new JSZip();
  for (const [p, d] of files) z.file(p, d);
  return z.generateAsync({ type: "blob", compression: "DEFLATE" });
}

// ---------------------------------------------------------------- formation
// steps: ordered list. Replaying them in order builds the pack. Nothing is removed.
//   { type: "input",  label, src }
//   { type: "files",  label, entries: [{ dest, bytes }] }
//   { type: "url",    url, dest }
//   { type: "cf",     project, file, dest }
export async function buildPack(steps, meta = {}, preferLast = false) {
  const pack = new Pack();
  pack.preferLast = preferLast;
  const formats = [];
  for (const s of steps) {
    if (s.type === "input") {
      const fmt = detect(s.src);
      formats.push({ label: s.label, format: fmt, before: pack.items.size });
      await READERS[fmt](s.src, pack);
      formats[formats.length - 1].added = pack.items.size - formats[formats.length - 1].before;
    } else if (s.type === "files") {
      for (const e of s.entries) pack.add(new Item(e.dest, { data: e.bytes, origin: "local" }));
    } else if (s.type === "url") {
      pack.add(new Item(s.dest, { urls: [s.url], origin: "cli" }));
    } else if (s.type === "cf") {
      pack.add(new Item(s.dest, { cf: [Number(s.project), Number(s.file)], origin: "cli" }));
    }
  }
  const detected = {
    name: pack.name, version: pack.version, author: pack.author,
    mc: pack.mc, loader: pack.loader, loaderVersion: pack.loaderVersion,
  };
  // metadata overrides: only non-empty values win
  for (const k of ["name", "version", "author", "mc", "loader", "loaderVersion"]) {
    if (meta[k]) pack[k] = meta[k];
  }
  return { pack, formats, detected };
}

// Same pack minus the paths the user unchecked.
export function viewPack(pack, excluded) {
  const v = new Pack();
  Object.assign(v, { name: pack.name, version: pack.version, author: pack.author, summary: pack.summary,
    mc: pack.mc, loader: pack.loader, loaderVersion: pack.loaderVersion, icon: pack.icon, notes: pack.notes });
  for (const [p, it] of pack.items) if (!excluded.has(p)) v.items.set(p, it);
  return v;
}

// ---------------------------------------------------------------- export
export async function exportPack(pack, targetIds, { fetch: doFetch = false, onProgress = null } = {}) {
  const ctx = new Ctx(doFetch);
  const base = `${slug(pack.name || "pack")}-${slug(pack.version || "1.0.0")}`;
  const results = [];
  for (let i = 0; i < targetIds.length; i++) {
    const id = targetIds[i];
    const t = TARGETS[id];
    onProgress?.(i, targetIds.length, t.label);
    try {
      const r = await t.write(pack, ctx);
      results.push({
        id, label: t.label, name: `${base}-${id}${t.ext}`,
        blob: await archiveBlob(r.files), written: r.written, skipped: r.skipped,
      });
    } catch (e) {
      results.push({ id, label: t.label, error: e.message });
    }
    onProgress?.(i + 1, targetIds.length, t.label);
  }
  return { results, warnings: ctx.warnings };
}

export async function bundleBlob(results) {
  const z = new JSZip();
  for (const r of results) if (r.blob) z.file(r.name, await r.blob.arrayBuffer());
  return z.generateAsync({ type: "blob", compression: "DEFLATE" });
}
