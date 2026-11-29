import * as C from "./core.js";

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

// ---------------------------------------------------------------- state
const SETTINGS_KEY = "omniconvert.settings";
const DEFAULT_SETTINGS = { extraDest: "mods/", urlDest: "mods/", output: "", fetch: false, preferLast: false };
function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") }; }
  catch { return { ...DEFAULT_SETTINGS }; }
}

const state = {
  steps: [],            // formation steps, replayed in order
  excluded: new Set(),  // paths the user unchecked (optional removal)
  meta: {},             // metadata overrides typed by the user
  preferLast: false,
  pack: null,
  detected: {},
  formats: [],
  results: [],
  urls: [],             // object URLs to revoke
  settings: loadSettings(),
  embeds: new Map(),    // original path -> bytes attached in place of a blocked link
  enabled: new Map(),   // original path -> enabled override
  pathMap: new Map(),   // original path -> renamed path
  previewCache: new Map(),
  previewUrls: new Map(),
  iconUrl: null,
  pendingAttach: null,
  retryBuild: false,
};

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch {}
}

function originalPath(path) {
  for (const [orig, cur] of state.pathMap) if (cur === path) return orig;
  return path;
}

const previewNodes = new Map();

function toast(msg, kind = "info") {
  const t = $("toast");
  t.textContent = msg;
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4500);
}

let queue = Promise.resolve();
function refresh() {
  queue = queue.then(doRefresh).catch((e) => toast(e.message, "error"));
  return queue;
}

async function doRefresh() {
  const { pack, formats, detected } = await C.buildPack(state.steps, state.meta, state.preferLast);
  for (const [orig, cur] of state.pathMap) {
    const it = pack.items.get(orig);
    if (it && !pack.items.has(cur)) {
      pack.items.delete(orig);
      it.path = cur;
      pack.items.set(cur, it);
    }
  }
  for (const [orig, bytes] of state.embeds) {
    const it = pack.items.get(state.pathMap.get(orig) || orig);
    if (it) {
      it.data = bytes;
      it.urls = [];
      it.cf = null;
      it.mr = null;
    }
  }
  for (const [orig, enabled] of state.enabled) {
    const it = pack.items.get(state.pathMap.get(orig) || orig);
    if (it) it.enabled = enabled;
  }
  state.pack = pack;
  state.formats = formats;
  state.detected = detected;
  for (const p of [...state.excluded]) if (!pack.items.has(p)) state.excluded.delete(p);
  if (state.iconUrl) URL.revokeObjectURL(state.iconUrl);
  state.iconUrl = pack.icon ? URL.createObjectURL(new Blob([pack.icon], { type: "image/png" })) : null;
  renderSteps();
  renderMeta();
  renderReview();
  $("build").disabled = pack.items.size === 0;
}

// ---------------------------------------------------------------- packs (step 1)
async function addPackFiles(files) {
  for (const f of files) {
    try {
      const src = await C.srcFromZip(f.name, new Uint8Array(await f.arrayBuffer()));
      state.steps.push({ type: "input", label: f.name, src });
    } catch (e) {
      toast(`${f.name} is not a readable archive`, "error");
    }
  }
  await refresh();
}

async function addPackFolder(files) {
  if (!files.length) return;
  const root = (files[0].webkitRelativePath || files[0].name).split("/")[0];
  state.steps.push({ type: "input", label: `${root}/ (folder)`, src: C.srcFromFolder(root, files) });
  await refresh();
}

// ---------------------------------------------------------------- extras (step 2)
async function addExtraFiles(files) {
  const prefixRaw = $("extra-dest").value.trim();
  const prefix = prefixRaw && !prefixRaw.endsWith("/") ? prefixRaw + "/" : prefixRaw;
  const entries = [];
  for (const f of files) {
    entries.push({ dest: prefix + f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  }
  state.steps.push({ type: "files", label: `${files.length} extra file(s) → ${prefix || "game root"}`, entries });
  await refresh();
}

async function addUrl() {
  const url = $("url-src").value.trim();
  const dest = $("url-dest").value.trim();
  if (!/^https?:\/\//.test(url)) return toast("URL must start with http:// or https://", "error");
  if (!dest) return toast("give the destination path, e.g. mods/name.jar", "error");
  state.steps.push({ type: "url", label: `URL → ${dest}`, url, dest });
  $("url-src").value = "";
  await refresh();
}

async function addCf() {
  const project = $("cf-project").value.trim();
  const file = $("cf-file").value.trim();
  const dest = $("cf-dest").value.trim();
  if (!/^\d+$/.test(project) || !/^\d+$/.test(file)) return toast("CurseForge IDs are numbers", "error");
  if (!dest) return toast("give the destination path, e.g. mods/name.jar", "error");
  state.steps.push({ type: "cf", label: `CurseForge ${project}/${file} → ${dest}`, project, file, dest });
  await refresh();
}

function startOver() {
  state.steps = [];
  state.excluded.clear();
  state.meta = {};
  state.embeds.clear();
  state.enabled.clear();
  state.pathMap.clear();
  state.retryBuild = false;
  state.previewCache.clear();
  for (const u of state.previewUrls.values()) URL.revokeObjectURL(u);
  state.previewUrls.clear();
  for (const u of state.urls) URL.revokeObjectURL(u);
  state.urls = [];
  state.results = [];
  $("results").replaceChildren();
  for (const id of ["meta-name", "meta-version", "meta-author", "meta-mc", "meta-loader-version"]) $(id).value = "";
  $("meta-loader").value = "";
  refresh();
}

// ---------------------------------------------------------------- rendering
function renderSteps() {
  const list = $("steps");
  list.replaceChildren();
  let fi = 0;
  for (const s of state.steps) {
    let text = s.label;
    if (s.type === "input") {
      const f = state.formats[fi++];
      if (f) text = `${s.label}  ·  ${f.format}  ·  +${f.added} items`;
    }
    list.append(el("li", {}, text));
  }
  $("steps-empty").hidden = state.steps.length > 0;
  $("start-over").disabled = state.steps.length === 0;
}

function renderMeta() {
  const d = state.detected;
  const fields = [
    ["meta-name", "name"], ["meta-version", "version"], ["meta-author", "author"],
    ["meta-mc", "mc"], ["meta-loader", "loader"], ["meta-loader-version", "loaderVersion"],
  ];
  for (const [id, key] of fields) {
    const input = $(id);
    const shown = d[key] || "";
    if (input.tagName === "SELECT") {
      input.dataset.detected = shown;
      if (!state.meta[key] && input.value !== shown) input.value = shown;
    } else {
      input.placeholder = shown || "";
    }
  }
}

function setMeta(key, value) {
  state.meta[key] = value.trim();
  refresh();
}

function renderPackPreview() {
  const box = $("pack-preview");
  box.replaceChildren();
  const pack = state.pack;
  if (!pack || !pack.items.size) { box.hidden = true; return; }
  if (state.iconUrl) box.append(el("img", { src: state.iconUrl, alt: "Pack icon" }));
  box.append(el("div", {},
    el("strong", {}, pack.name || "Untitled"),
    el("span", { class: "muted small" }, pack.summary || state.detected.author || "")));
  box.hidden = false;
}

function itemRow(it) {
  const box = el("input", { type: "checkbox" });
  box.checked = !state.excluded.has(it.path);
  box.addEventListener("change", () => {
    if (box.checked) state.excluded.delete(it.path);
    else state.excluded.add(it.path);
    renderReview();
  });
  const tag = it.urls.length || it.cf ? "linked" : it.data ? "bundled" : "no source";
  const info = el("div", { class: "preview", "data-preview": it.path },
    el("span", { class: "path" }, it.path), el("span", { class: "desc" }, ""));
  previewNodes.set(it.path, info);
  const actions = el("div", { class: "actions" },
    el("button", { class: "button", type: "button", onclick: () => renameItem(it) }, "Rename"),
    el("button", { class: "button", type: "button", onclick: () => setEnabled(it.path, !it.enabled) },
      it.enabled ? "Disable" : "Enable"),
    (it.urls.length || it.cf) && !it.data
      ? el("button", { class: "button", type: "button", onclick: () => attachFor(it.path) }, "Attach")
      : null);
  return el("div", { class: "item", role: "listitem" }, box, info,
    el("span", { class: "tag " + tag.replace(" ", "-") }, tag), actions);
}

function renderTree(items) {
  $("items").replaceChildren();
  const root = { folders: new Map(), items: [] };
  for (const it of items) {
    let node = root;
    const parts = it.path.split("/");
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), items: [] });
      node = node.folders.get(part);
    }
    node.items.push(it);
  }
  const fill = (host, node) => {
    for (const [name, child] of node.folders) {
      const d = el("details", {}, el("summary", {}, name + "/"));
      const branch = el("div", { class: "branch" });
      fill(branch, child);
      d.append(branch);
      host.append(d);
    }
    for (const it of node.items) host.append(itemRow(it));
  };
  fill($("items"), root);
}

async function fillPreviews(items) {
  let n = 0;
  for (const it of items) {
    if (n++ >= 12) break;
    if (!it.data) continue;
    const node = previewNodes.get(it.path);
    if (!node) continue;
    let preview = state.previewCache.get(it.path);
    if (!preview) {
      preview = C.previewItem(it);
      state.previewCache.set(it.path, preview);
    }
    const p = await preview;
    if (!p) continue;
    if (p.icon && !state.previewUrls.has(it.path)) {
      const url = URL.createObjectURL(new Blob([p.icon], { type: "image/png" }));
      state.previewUrls.set(it.path, url);
      node.prepend(el("img", { src: url, alt: "" }));
    }
    const text = [p.name, p.description].filter(Boolean).join(" - ").slice(0, 160);
    if (text) node.querySelector(".desc").textContent = text;
  }
}

function renameItem(it) {
  const next = prompt("New path", it.path);
  if (!next || next === it.path) return;
  let path;
  try { path = C.normPath(next); } catch (e) { return toast(e.message, "error"); }
  const orig = originalPath(it.path);
  const old = it.path;
  if ([...state.pathMap.values()].includes(path) && state.pathMap.get(orig) !== path) {
    return toast("that path is already used", "error");
  }
  state.pathMap.set(orig, path);
  if (state.excluded.delete(old)) state.excluded.add(path);
  state.previewCache.delete(old);
  state.previewCache.delete(path);
  refresh();
}

function attachFor(path) {
  state.pendingAttach = path;
  $("attach-input").click();
}

async function setEnabled(path, enabled, retry = false) {
  const it = state.pack?.items.get(path);
  if (!it) return;
  state.enabled.set(originalPath(path), enabled);
  await refresh();
  if (retry) {
    state.retryBuild = false;
    runExport();
  }
}

function renderReview() {
  const pack = state.pack;
  const summary = $("summary");
  renderPackPreview();
  if (!pack || !pack.items.size) {
    summary.textContent = "Nothing added yet. Add a pack above to start.";
    $("items").replaceChildren();
    $("notes").replaceChildren();
    return;
  }
  const items = [...pack.items.values()];
  const mods = items.filter((i) => i.kind() === "mod").length;
  const linked = items.filter((i) => i.urls.length || i.cf).length;
  const bundled = items.filter((i) => i.data).length;
  const included = items.length - state.excluded.size;
  summary.textContent =
    `${pack.name || "Untitled"} ${pack.version || ""} · MC ${pack.mc || "?"} · ` +
    `${pack.loader ? pack.loader + " " + (pack.loaderVersion || "") : "no loader"}\n` +
    `${items.length} items · ${mods} mods · ${linked} linked · ${bundled} bundled · ` +
    `${included} will export, ${state.excluded.size} unchecked`;

  const notes = $("notes");
  notes.replaceChildren();
  if (pack.notes.length) {
    notes.append(el("p", { class: "muted" }, `${pack.notes.length} note(s):`));
    for (const n of pack.notes.slice(0, 5)) notes.append(el("p", { class: "muted small" }, n));
  }

  const filter = $("filter").value.trim().toLowerCase();
  const shownItems = filter ? items.filter((i) => i.path.toLowerCase().includes(filter)) : items;
  previewNodes.clear();
  renderTree(shownItems);
  $("filter-count").textContent = filter ? `${shownItems.length} shown` : "";
  fillPreviews(shownItems);
}

// ---------------------------------------------------------------- review actions
function applyGlob() {
  const glob = $("glob").value.trim();
  if (!glob || !state.pack) return;
  const re = C.globToRegex(glob);
  let n = 0;
  for (const p of state.pack.items.keys()) {
    if (re.test(p)) { state.excluded.add(p); n++; }
  }
  toast(`unchecked ${n} item(s) matching ${glob}`);
  renderReview();
}

function includeAll() {
  state.excluded.clear();
  renderReview();
}

// ---------------------------------------------------------------- export (step 5)
function selectedTargets() {
  return [...document.querySelectorAll("input[name=target]:checked")].map((i) => i.value);
}

function missingMeta() {
  const missing = [];
  if (!state.pack?.mc) missing.push(["mc", "Minecraft version", "1.20.1"]);
  if (state.pack?.loader && !state.pack.loaderVersion) missing.push(["loaderVersion", `${state.pack.loader} version`, "0.14.25"]);
  return missing;
}

function askMissing(missing) {
  const fields = $("need-fields");
  fields.replaceChildren();
  for (const [key, label, placeholder] of missing) {
    fields.append(el("label", { class: "field", "data-need": key }, label,
      el("input", { type: "text", placeholder })));
  }
  $("need-settings").showModal();
}

async function runExport() {
  if (!state.pack || !state.pack.items.size) return toast("add a pack first", "error");
  const ids = selectedTargets();
  if (!ids.length) return toast("pick at least one format", "error");
  const missing = missingMeta();
  if (missing.length) return askMissing(missing);
  const btn = $("build");
  btn.disabled = true;
  btn.textContent = "Building…";
  const bar = $("build-bar");
  $("build-progress").hidden = false;
  bar.max = ids.length;
  bar.value = 0;
  try {
    const view = C.viewPack(state.pack, state.excluded);
    const { results, warnings } = await C.exportPack(view, ids, {
      fetch: $("fetch").checked,
      onProgress: (done, total, label) => {
        bar.value = done;
        $("build-progress-text").textContent = done < total ? `Building ${label} (${done + 1}/${total})…` : `Built ${total} format(s)`;
      },
    });
    const output = state.settings.output.trim();
    if (output) {
      const prefix = `${C.slug(state.pack.name || "pack")}-${C.slug(state.pack.version || "1.0.0")}-`;
      for (const r of results) if (r.name?.startsWith(prefix)) r.name = C.slug(output) + "-" + r.name.slice(prefix.length);
    }
    state.results = results;
    renderResults(results, warnings);
    const stuck = results.reduce((n, r) => n + (r.skipped?.length || 0), 0);
    toast(stuck ? `${stuck} item(s) need a file attached; nothing was skipped` : "done", stuck ? "error" : "info");
  } catch (e) {
    toast(e.message, "error");
  } finally {
    $("build-progress").hidden = true;
    btn.disabled = false;
    btn.textContent = "Build selected formats";
  }
}

function renderResults(results, warnings) {
  for (const u of state.urls) URL.revokeObjectURL(u);
  state.urls = [];
  const box = $("results");
  box.replaceChildren();
  const blocked = new Map();
  for (const r of results) {
    for (const [path, why] of r.skipped || []) if (!blocked.has(path)) blocked.set(path, why);
  }
  if (blocked.size) {
    const card = el("div", { class: "result error" },
      el("strong", {}, `${blocked.size} item(s) need attention before export`),
      el("p", { class: "muted small" }, "Nothing is skipped. Attach the missing file or enable the item, then build again."));
    for (const [path, why] of blocked) {
      const disabled = /disabled/i.test(why);
      card.append(el("div", { class: "row" },
        el("code", {}, path),
        el("span", { class: "muted small" }, why),
        disabled
          ? el("button", { class: "button", type: "button", onclick: () => setEnabled(path, true, true) }, "Enable and rebuild")
          : el("button", { class: "button", type: "button", onclick: () => { state.retryBuild = true; attachFor(path); } }, "Attach and rebuild")));
    }
    box.append(card);
    for (const w of warnings) box.append(el("p", { class: "muted small" }, "warning: " + w));
    return;
  }

  const good = results.filter((r) => r.blob);
  if (!good.length) box.append(el("p", { class: "muted" }, "Nothing was produced."));

  for (const r of results) {
    if (r.error) {
      box.append(el("div", { class: "result error" }, el("strong", {}, r.label), el("p", {}, r.error)));
      continue;
    }
    const url = URL.createObjectURL(r.blob);
    state.urls.push(url);
    box.append(el("div", { class: "result" },
      el("strong", {}, r.label),
      el("p", { class: "muted small" }, `${r.written} entries written`),
      el("div", { class: "row" },
        el("a", { class: "button primary", href: url, download: r.name }, "Download " + r.name),
        navigator.canShare && navigator.share ? el("button", { class: "button", onclick: () => shareOne(r) }, "Share") : null)));
  }
  if (good.length > 1) {
    box.append(el("div", { class: "row" },
      el("button", { class: "button", onclick: downloadBundle }, `Download all ${good.length} as one .zip`)));
  }
  for (const w of warnings) box.append(el("p", { class: "muted small" }, "warning: " + w));
}

async function downloadBundle() {
  const blob = await C.bundleBlob(state.results);
  const url = URL.createObjectURL(blob);
  state.urls.push(url);
  const a = el("a", { href: url, download: "omniconvert-bundle.zip" });
  document.body.append(a);
  a.click();
  a.remove();
}

async function shareOne(r) {
  try {
    const file = new File([r.blob], r.name, { type: r.blob.type || "application/octet-stream" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: r.name });
    } else {
      toast("this browser cannot share files; use Download", "error");
    }
  } catch (e) {
    if (e.name !== "AbortError") toast(e.message, "error");
  }
}

// ---------------------------------------------------------------- wiring
function bind() {
  $("pick-packs").addEventListener("click", () => $("packs-input").click());
  $("packs-input").addEventListener("change", (e) => addPackFiles([...e.target.files]).then(() => (e.target.value = "")));
  $("pick-folder").addEventListener("click", () => $("folder-input").click());
  $("folder-input").addEventListener("change", (e) => addPackFolder([...e.target.files]).then(() => (e.target.value = "")));

  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    addPackFiles([...e.dataTransfer.files]);
  });

  $("extra-input").addEventListener("change", (e) => addExtraFiles([...e.target.files]).then(() => (e.target.value = "")));
  $("pick-extra").addEventListener("click", () => $("extra-input").click());
  $("add-url").addEventListener("click", addUrl);
  $("add-cf").addEventListener("click", addCf);

  for (const [id, key] of [["meta-name", "name"], ["meta-version", "version"], ["meta-author", "author"],
                           ["meta-mc", "mc"], ["meta-loader", "loader"], ["meta-loader-version", "loaderVersion"]]) {
    $(id).addEventListener("change", (e) => setMeta(key, e.target.value));
  }

  $("prefer-last").addEventListener("change", (e) => {
    state.preferLast = e.target.checked;
    state.settings.preferLast = e.target.checked;
    saveSettings();
    refresh();
  });
  $("start-over").addEventListener("click", startOver);

  for (const [id, key] of [["set-extra-dest", "extraDest"], ["set-url-dest", "urlDest"], ["set-output", "output"]]) {
    $(id).addEventListener("change", (e) => { state.settings[key] = e.target.value.trim(); saveSettings(); });
  }
  $("set-fetch").addEventListener("change", (e) => {
    state.settings.fetch = e.target.checked;
    $("fetch").checked = e.target.checked;
    saveSettings();
  });
  $("fetch").addEventListener("change", (e) => {
    state.settings.fetch = e.target.checked;
    $("set-fetch").checked = e.target.checked;
    saveSettings();
  });
  $("attach-input").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    const path = state.pendingAttach;
    state.pendingAttach = null;
    e.target.value = "";
    if (!f || !path) return;
    state.embeds.set(originalPath(path), new Uint8Array(await f.arrayBuffer()));
    state.previewCache.delete(path);
    toast(`${f.name} embedded into ${path}`);
    const retry = state.retryBuild;
    state.retryBuild = false;
    await refresh();
    if (retry) runExport();
  });
  $("need-cancel").addEventListener("click", () => $("need-settings").close());
  $("need-save").addEventListener("click", () => {
    for (const label of $("need-fields").children) {
      const v = label.querySelector("input").value.trim();
      if (v) state.meta[label.dataset.need] = v;
    }
    $("need-settings").close();
    refresh().then(runExport);
  });

  $("filter").addEventListener("input", renderReview);
  $("apply-glob").addEventListener("click", applyGlob);
  $("include-all").addEventListener("click", includeAll);

  $("select-all-targets").addEventListener("click", () => {
    document.querySelectorAll("input[name=target]").forEach((i) => (i.checked = true));
  });
  $("build").addEventListener("click", runExport);
}

function buildTargetChecks() {
  const box = $("targets");
  for (const [id, t] of Object.entries(C.TARGETS)) {
    box.append(el("label", { class: "check" },
      el("input", { type: "checkbox", name: "target", value: id, ...(id === "mrpack" ? { checked: true } : {}) }),
      el("span", {}, t.label)));
  }
}

// ---------------------------------------------------------------- install / offline
function wireInstall() {
  let deferred = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    $("install").hidden = false;
  });
  $("install").addEventListener("click", async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    $("install").hidden = true;
  });
  window.addEventListener("appinstalled", () => {
    $("install").hidden = true;
    toast("installed. it now works offline.");
  });
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIOS && !standalone) $("ios-hint").hidden = false;
  if (standalone) $("install-state").textContent = "Installed";
}

function wireNetwork() {
  const show = () => {
    $("net").textContent = navigator.onLine ? "online" : "offline";
    $("net").dataset.state = navigator.onLine ? "on" : "off";
    if (!navigator.onLine) $("fetch").checked = false;
    $("fetch").disabled = !navigator.onLine;
  };
  window.addEventListener("online", show);
  window.addEventListener("offline", show);
  show();
}

function registerSW() {
  if (!("serviceWorker" in navigator)) {
    $("cache-state").textContent = "this browser cannot work offline";
    return;
  }
  navigator.serviceWorker.register("./sw.js").then(() => {
    navigator.serviceWorker.ready.then(() => ($("cache-state").textContent = "ready offline"));
  }).catch((e) => ($("cache-state").textContent = "offline cache failed: " + e.message));
}

// ---------------------------------------------------------------- boot
buildTargetChecks();
$("extra-dest").value = state.settings.extraDest;
$("url-dest").placeholder = state.settings.urlDest || "mods/name.jar";
$("set-extra-dest").value = state.settings.extraDest;
$("set-url-dest").value = state.settings.urlDest;
$("set-output").value = state.settings.output;
$("set-fetch").checked = state.settings.fetch;
$("fetch").checked = state.settings.fetch;
$("prefer-last").checked = state.settings.preferLast;
state.preferLast = state.settings.preferLast;
bind();
wireInstall();
wireNetwork();
registerSW();
refresh();
