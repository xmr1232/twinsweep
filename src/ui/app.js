const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  folders: [],
  result: null,
  groups: [],
  selected: new Map(),
  filter: "",
  jobId: null,
  scanning: false,
  busy: false,
  bannerDismissed: false,
  version: "1.0.0",
};

/* ---------------- helpers ---------------- */

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  const digits = i === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[i]}`;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "2-digit" });
function fmtDate(ms) {
  try { return dateFmt.format(new Date(ms)); } catch { return "—"; }
}

function plural(n, word) { return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`; }
function splitList(value) { return value.split(/[,\n;]/).map((s) => s.trim()).filter(Boolean); }

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...opts });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const msg = (data && (data.error || (Array.isArray(data.errors) && data.errors[0]))) || `Request failed (${res.status})`;
    const err = new Error(msg);
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------------- preferences ---------------- */

const PREFS_KEY = "twinsweep:prefs:v1";

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      folders: state.folders,
      minSize: $("#min-size").value,
      excludeDirs: $("#exclude-dirs").value,
      excludeExts: $("#exclude-exts").value,
      includeHidden: $("#include-hidden").checked,
    }));
  } catch {}
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (Array.isArray(p.folders)) state.folders = p.folders.filter((f) => typeof f === "string");
    if (typeof p.minSize === "string" && $(`#min-size option[value="${p.minSize}"]`)) $("#min-size").value = p.minSize;
    if (typeof p.excludeDirs === "string") $("#exclude-dirs").value = p.excludeDirs;
    if (typeof p.excludeExts === "string") $("#exclude-exts").value = p.excludeExts;
    if (typeof p.includeHidden === "boolean") $("#include-hidden").checked = p.includeHidden;
  } catch {}
}

/* ---------------- toasts, modal ---------------- */

function toast(message, kind = "info", opts = {}) {
  const host = $("#toasts");
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  const text = document.createElement("span");
  text.textContent = message;
  el.appendChild(text);
  if (opts.actionLabel) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = opts.actionLabel;
    btn.addEventListener("click", () => { el.remove(); if (opts.onAction) opts.onAction(); });
    el.appendChild(btn);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => el.remove());
  el.appendChild(close);
  host.appendChild(el);
  const ttl = opts.duration ?? (opts.actionLabel ? 15000 : 4500);
  setTimeout(() => el.remove(), ttl);
}

function confirmDialog({ title, body, confirmLabel, danger = false }) {
  return new Promise((resolve) => {
    const overlay = $("#modal");
    const ok = $("#modal-confirm");
    const cancel = $("#modal-cancel");
    $("#modal-title").textContent = title;
    $("#modal-body").textContent = body;
    ok.textContent = confirmLabel;
    ok.className = "btn " + (danger ? "btn-danger" : "btn-primary");
    overlay.classList.remove("hidden");
    const finish = (val) => {
      overlay.classList.add("hidden");
      ok.onclick = null; cancel.onclick = null; overlay.onclick = null;
      document.removeEventListener("keydown", onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === "Escape") finish(false); };
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    overlay.onclick = (e) => { if (e.target === overlay) finish(false); };
    document.addEventListener("keydown", onKey);
    ok.focus();
  });
}

/* ---------------- folders ---------------- */

function renderFolders() {
  const list = $("#folder-list");
  if (state.folders.length === 0) {
    list.innerHTML = `<li class="folder-empty">No folders yet. Add one below or pick a shortcut.</li>`;
    return;
  }
  list.innerHTML = state.folders.map((f, i) => `
    <li class="folder-item">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
      <span class="folder-path" title="${esc(f)}">${esc(f)}</span>
      <button class="icon-btn" type="button" data-remove="${i}" aria-label="Remove folder" title="Remove">×</button>
    </li>`).join("");
}

async function addFolder(rawPath) {
  const raw = (rawPath || "").trim();
  if (!raw) return false;
  try {
    const res = await api("/api/validate-dir", { method: "POST", body: JSON.stringify({ path: raw }) });
    if (!res.ok) { toast(res.error || "Folder not found.", "warn"); return false; }
    const resolved = res.path;
    if (state.folders.some((f) => f.toLowerCase() === resolved.toLowerCase())) {
      toast("That folder is already in the list.", "info");
      return false;
    }
    state.folders.push(resolved);
    renderFolders();
    savePrefs();
    return true;
  } catch (err) {
    toast(err.message, "error");
    return false;
  }
}

async function addFolderFromInput() {
  const input = $("#folder-input");
  const ok = await addFolder(input.value);
  if (ok) { input.value = ""; input.focus(); }
}

async function browseFolder() {
  const btn = $("#folder-browse");
  btn.disabled = true;
  try {
    const res = await api("/api/pick-folder", { method: "POST", body: "{}" });
    if (res.unsupported) { toast("The native picker is Windows-only. Paste the folder path instead.", "info"); return; }
    if (res.error) { toast(res.error, "error"); return; }
    if (res.path) { await addFolder(res.path); }
  } catch (err) {
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- scanning ---------------- */

function showProgress(prog, elapsedMs) {
  $("#progress").classList.remove("hidden");
  $("#scan-btn").classList.add("hidden");
  const bar = $("#progress-bar");
  const pct = $("#progress-pct");
  const secs = ((elapsedMs || 0) / 1000).toFixed(1);
  if (prog.phase === "walking") {
    $("#progress-phase").textContent = "Listing files…";
    $("#progress-detail").textContent = `${(prog.scannedFiles || 0).toLocaleString()} files found · ${secs}s`;
    bar.classList.add("indeterminate");
    bar.style.width = "";
    pct.textContent = "";
  } else {
    $("#progress-phase").textContent = "Comparing files…";
    const total = Math.max(1, prog.totalToHash || 1);
    const p = Math.min(100, Math.round(((prog.hashedFiles || 0) / total) * 100));
    bar.classList.remove("indeterminate");
    bar.style.width = p + "%";
    pct.textContent = p + "%";
    $("#progress-detail").textContent = `${(prog.hashedFiles || 0).toLocaleString()} of ${(prog.totalToHash || 0).toLocaleString()} compared · ${formatBytes(prog.hashedBytes || 0)} read · ${secs}s`;
  }
}

function hideProgress() {
  $("#progress").classList.add("hidden");
  $("#scan-btn").classList.remove("hidden");
  $("#progress-bar").classList.remove("indeterminate");
}

async function startScan() {
  if (state.scanning) return;
  if (state.folders.length === 0) {
    toast("Add at least one folder to scan.", "warn");
    $("#folder-input").focus();
    return;
  }
  savePrefs();
  state.scanning = true;
  state.result = null;
  state.groups = [];
  state.selected = new Map();
  state.filter = "";
  $("#search").value = "";
  $("#stats").classList.add("hidden");
  $("#toolbar").classList.add("hidden");
  $("#empty").classList.add("hidden");
  $("#groups").innerHTML = `<div class="scan-note">Scanning your folders… results appear here when the scan finishes.</div>`;
  showProgress({ phase: "walking", scannedFiles: 0, candidateFiles: 0, hashedFiles: 0, totalToHash: 0, hashedBytes: 0 }, 0);

  try {
    const res = await api("/api/scan", {
      method: "POST",
      body: JSON.stringify({
        roots: state.folders,
        minSize: Number($("#min-size").value),
        excludeDirs: splitList($("#exclude-dirs").value),
        excludeExts: splitList($("#exclude-exts").value),
        includeHidden: $("#include-hidden").checked,
      }),
    });
    state.jobId = res.jobId;
    pollJob(res.jobId);
  } catch (err) {
    state.scanning = false;
    state.jobId = null;
    hideProgress();
    renderAll();
    toast(err.message, "error");
  }
}

async function pollJob(jobId) {
  try {
    const job = await api(`/api/job/${jobId}`);
    if (state.jobId !== jobId) return;
    if (job.state === "running") {
      showProgress(job.progress, job.elapsedMs);
      setTimeout(() => pollJob(jobId), 200);
      return;
    }
    state.scanning = false;
    state.jobId = null;
    hideProgress();
    if (job.state === "done") {
      onScanDone(job.result, job.elapsedMs);
    } else if (job.state === "cancelled") {
      toast("Scan cancelled.", "info");
      state.result = null;
      renderAll();
    } else {
      toast(job.error || "The scan failed.", "error");
      state.result = null;
      renderAll();
    }
  } catch (err) {
    if (state.jobId !== jobId) return;
    state.scanning = false;
    state.jobId = null;
    hideProgress();
    renderAll();
    toast(err.message, "error");
  }
}

async function cancelScan() {
  const jobId = state.jobId;
  if (!jobId) return;
  try { await api(`/api/job/${jobId}/cancel`, { method: "POST", body: "{}" }); } catch {}
}

function onScanDone(result, elapsedMs) {
  state.result = result;
  state.groups = result.groups || [];
  state.selected = new Map();
  state.filter = "";
  const secs = ((elapsedMs || 0) / 1000).toFixed(1);
  state.elapsedLabel = `${secs}s scan`;
  renderAll();
  const wasted = state.groups.reduce((s, g) => s + g.wasted, 0);
  if (state.groups.length > 0) {
    toast(`Found ${plural(state.groups.length, "duplicate group")} · ${formatBytes(wasted)} can be reclaimed.`, "good");
  }
}

/* ---------------- rendering ---------------- */

function renderStats() {
  const r = state.result;
  if (!r) {
    $("#stats").classList.add("hidden");
    $("#toolbar").classList.add("hidden");
    return;
  }
  const copies = state.groups.reduce((s, g) => s + g.files.length - 1, 0);
  const wasted = state.groups.reduce((s, g) => s + g.wasted, 0);
  $("#stat-files").textContent = r.scannedFiles.toLocaleString();
  $("#stat-bytes").textContent = formatBytes(r.totalBytes) + " scanned";
  $("#stat-groups").textContent = state.groups.length.toLocaleString();
  $("#stat-copies").textContent = copies.toLocaleString();
  $("#stat-wasted").textContent = formatBytes(wasted);
  $("#stat-time").textContent = state.elapsedLabel || `${(r.durationMs / 1000).toFixed(1)}s scan`;
  $("#stats").classList.remove("hidden");
  $("#toolbar").classList.toggle("hidden", state.groups.length === 0);
}

function keepIndexFor(files, strategy) {
  let best = 0;
  const better = (a, b) => {
    if (strategy === "newest") return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.path.length < b.path.length);
    if (strategy === "shortest") return a.path.length < b.path.length || (a.path.length === b.path.length && a.mtimeMs < b.mtimeMs);
    return a.mtimeMs < b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.path.length < b.path.length);
  };
  for (let i = 1; i < files.length; i++) if (better(files[i], files[best])) best = i;
  return best;
}

function groupCardHtml(g) {
  const sel = state.selected.get(g.id) || new Set();
  const rows = g.files.map((f) => {
    const on = sel.has(f.path);
    return `
      <div class="file-row ${on ? "is-selected" : "is-kept"}" data-path="${esc(f.path)}">
        <input type="checkbox" class="cb-input" ${on ? "checked" : ""} aria-label="Mark ${esc(f.name)} for removal">
        <div class="file-main">
          <div class="file-name"><span class="fname">${esc(f.name)}</span><span class="badge badge-keep">Keep</span><span class="badge badge-remove">Remove</span></div>
          <div class="file-dir" title="${esc(f.dir)}">${esc(f.dir)}</div>
        </div>
        <div class="file-meta"><span class="size">${formatBytes(f.size)}</span><span class="date">${fmtDate(f.mtimeMs)}</span></div>
      </div>`;
  }).join("");
  return `
    <article class="group-card" data-card="${esc(g.id)}">
      <header class="group-head">
        <div class="group-title">
          <h3>${esc(g.files[0].name)}</h3>
          <p>${esc(groupSummaryText(g))}</p>
        </div>
        <div class="group-tools">
          <span class="group-sel" data-role="selcount">${sel.size} of ${g.files.length - 1} marked</span>
          <button class="btn btn-mini" type="button" data-strategy="oldest" data-group="${esc(g.id)}" title="Keep the oldest copy, mark the rest">Keep oldest</button>
          <button class="btn btn-mini" type="button" data-strategy="newest" data-group="${esc(g.id)}" title="Keep the newest copy, mark the rest">Keep newest</button>
          <button class="btn btn-mini" type="button" data-strategy="shortest" data-group="${esc(g.id)}" title="Keep the copy with the shortest path, mark the rest">Keep shortest path</button>
        </div>
      </header>
      <div class="file-rows">${rows}</div>
    </article>`;
}

function groupSummaryText(g) {
  return `${plural(g.files.length, "copy")} · ${formatBytes(g.size)} each · ${formatBytes(g.wasted)} reclaimable`;
}

function renderGroups() {
  const wrap = $("#groups");
  if (!state.result) { wrap.innerHTML = ""; return; }
  if (state.groups.length === 0) {
    const r = state.result;
    wrap.innerHTML = `
      <div class="empty-state">
        <div class="empty-check">✓</div>
        <h3>No duplicates found</h3>
        <p>Scanned ${r.scannedFiles.toLocaleString()} files (${formatBytes(r.totalBytes)})${r.skipped ? ` · skipped ${r.skipped.toLocaleString()} unreadable items` : ""}. Nothing to clean.</p>
        <button class="btn btn-ghost" type="button" id="rescan-btn">Scan again</button>
      </div>`;
    const again = $("#rescan-btn");
    if (again) again.addEventListener("click", startScan);
    return;
  }
  const q = state.filter.trim().toLowerCase();
  const groups = state.groups.filter((g) => !q || g.files.some((f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)));
  if (groups.length === 0) {
    wrap.innerHTML = `<div class="empty-state"><h3>No groups match</h3><p>Try a different search.</p></div>`;
    return;
  }
  wrap.innerHTML = groups.map((g) => groupCardHtml(g)).join("");
}

function renderAll() {
  renderStats();
  if (!state.result) {
    $("#groups").innerHTML = "";
    if (!state.scanning) $("#empty").classList.remove("hidden");
  } else {
    $("#empty").classList.add("hidden");
    renderGroups();
  }
  updateActionBar();
}

/* ---------------- selection ---------------- */

function selectedSummary() {
  let count = 0;
  let bytes = 0;
  for (const g of state.groups) {
    const set = state.selected.get(g.id);
    if (!set || set.size === 0) continue;
    for (const f of g.files) if (set.has(f.path)) { count++; bytes += f.size; }
  }
  return { count, bytes };
}

function selectedPaths() {
  const out = [];
  for (const g of state.groups) {
    const set = state.selected.get(g.id);
    if (!set) continue;
    for (const f of g.files) if (set.has(f.path)) out.push(f.path);
  }
  return out;
}

function updateActionBar() {
  const { count, bytes } = selectedSummary();
  const bar = $("#action-bar");
  document.body.classList.toggle("has-action-bar", count > 0);
  if (count === 0) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  $("#sel-count").textContent = `${plural(count, "file")} selected`;
  $("#sel-size").textContent = `${formatBytes(bytes)} reclaimable`;
  $("#quarantine-btn").disabled = state.busy;
  $("#trash-btn").disabled = state.busy;
}

function syncCard(g) {
  const card = $(`#groups [data-card="${g.id}"]`);
  if (!card) return;
  const set = state.selected.get(g.id) || new Set();
  for (const row of $$(".file-row", card)) {
    const on = set.has(row.dataset.path);
    row.classList.toggle("is-selected", on);
    row.classList.toggle("is-kept", !on);
    const cb = $("input.cb-input", row);
    if (cb) cb.checked = on;
  }
  const counter = $('[data-role="selcount"]', card);
  if (counter) counter.textContent = `${set.size} of ${g.files.length - 1} marked`;
}

function syncAllCards() {
  for (const g of state.groups) syncCard(g);
  updateActionBar();
}

function toggleFile(groupId, filePath, force) {
  const g = state.groups.find((x) => x.id === groupId);
  if (!g) return;
  let set = state.selected.get(groupId);
  if (!set) { set = new Set(); state.selected.set(groupId, set); }
  const has = set.has(filePath);
  const next = force === undefined ? !has : !!force;
  if (next === has) return;
  if (next) {
    if (set.size >= g.files.length - 1) {
      toast("Keep at least one copy in each group.", "warn");
      syncCard(g);
      return;
    }
    set.add(filePath);
  } else {
    set.delete(filePath);
  }
  syncCard(g);
  updateActionBar();
}

function applyStrategy(groupId, strategy) {
  const g = state.groups.find((x) => x.id === groupId);
  if (!g) return;
  const keep = keepIndexFor(g.files, strategy);
  const set = new Set(g.files.filter((_, i) => i !== keep).map((f) => f.path));
  state.selected.set(groupId, set);
  syncCard(g);
  updateActionBar();
}

function smartSelect() {
  if (state.groups.length === 0) return;
  for (const g of state.groups) {
    const keep = keepIndexFor(g.files, "oldest");
    state.selected.set(g.id, new Set(g.files.filter((_, i) => i !== keep).map((f) => f.path)));
  }
  syncAllCards();
  const { count } = selectedSummary();
  toast(`Marked ${plural(count, "duplicate")}. The oldest copy in each group is kept.`, "info", { duration: 3500 });
}

function clearSelection() {
  state.selected = new Map();
  syncAllCards();
}

/* ---------------- actions ---------------- */

function removeFromResults(paths) {
  const removed = new Set(paths);
  const kept = [];
  for (const g of state.groups) {
    const files = g.files.filter((f) => !removed.has(f.path));
    if (files.length < 2) continue;
    g.files = files;
    g.wasted = g.size * (files.length - 1);
    const set = state.selected.get(g.id);
    if (set) {
      for (const p of [...set]) if (removed.has(p)) set.delete(p);
      if (set.size === 0) state.selected.delete(g.id);
    }
    kept.push(g);
  }
  state.groups = kept;
  if (state.result) state.result.groups = kept;
  renderAll();
}

async function runAction(mode) {
  if (state.busy) return;
  const paths = selectedPaths();
  if (paths.length === 0) return;
  const { bytes } = selectedSummary();
  const n = plural(paths.length, "file");
  const ok = mode === "quarantine"
    ? await confirmDialog({
        title: `Move ${n} to quarantine?`,
        body: `This frees ${formatBytes(bytes)}. Quarantined files stay on your disk in a TwinSweep folder until you restore or purge them, so you can undo this.`,
        confirmLabel: "Move to quarantine",
      })
    : await confirmDialog({
        title: `Send ${n} to the Recycle Bin?`,
        body: `This frees ${formatBytes(bytes)}. The files go to the Windows Recycle Bin, so you can still restore them from there.`,
        confirmLabel: "Send to Recycle Bin",
        danger: true,
      });
  if (!ok) return;

  state.busy = true;
  updateActionBar();
  try {
    const res = await api("/api/action", { method: "POST", body: JSON.stringify({ paths, mode }) });
    // Only forget the files the server reports as moved; anything that failed stays visible in the list.
    const moved = Array.isArray(res.movedPaths) ? res.movedPaths : paths;
    removeFromResults(moved);
    if (mode === "quarantine") {
      state.bannerDismissed = false;
      toast(`Moved ${plural(res.moved, "file")} to quarantine. ${formatBytes(res.freedBytes)} freed.`, "good", {
        actionLabel: "Undo",
        onAction: () => restoreBatch(res.batchId),
      });
      refreshQuarantine();
    } else {
      toast(`Sent ${plural(res.moved, "file")} to the Recycle Bin. ${formatBytes(res.freedBytes)} freed.`, "good");
    }
    if (Array.isArray(res.errors) && res.errors.length > 0) {
      setTimeout(() => toast(res.errors[0], "warn"), 400);
    }
  } catch (err) {
    toast(err.message, "error");
    refreshQuarantine();
  } finally {
    state.busy = false;
    updateActionBar();
  }
}

async function restoreBatch(batchId) {
  try {
    const res = await api("/api/restore", { method: "POST", body: JSON.stringify({ batchId }) });
    if (res.restored > 0) {
      toast(`Restored ${plural(res.restored, "file")} to the original location. Scan again to review them.`, "good");
    }
    if (res.failed > 0) {
      toast(`${plural(res.failed, "file")} could not be restored. ${res.errors && res.errors[0] ? res.errors[0] : ""}`, "warn");
    }
    refreshQuarantine();
  } catch (err) {
    toast(err.message, "error");
  }
}

let quarantineInfo = { count: 0, bytes: 0, batches: [] };

async function refreshQuarantine() {
  try {
    const res = await api("/api/quarantine");
    quarantineInfo = res;
    renderBanner();
  } catch {}
}

function renderBanner() {
  const el = $("#quarantine-banner");
  const { count, bytes } = quarantineInfo;
  if (state.bannerDismissed || !count) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  el.innerHTML = `
    <span>${esc(plural(count, "file"))} (${esc(formatBytes(bytes))}) from an earlier cleanup ${count === 1 ? "is" : "are"} in quarantine.</span>
    <span class="banner-actions">
      <button class="btn btn-mini" type="button" data-q="restore-all">Restore all</button>
      <button class="btn btn-mini btn-danger-ghost" type="button" data-q="purge">Delete forever</button>
      <button class="btn btn-mini btn-ghost" type="button" data-q="dismiss">Dismiss</button>
    </span>`;
}

/* ---------------- events ---------------- */

function bindEvents() {
  $("#folder-add-btn").addEventListener("click", addFolderFromInput);
  $("#folder-browse").addEventListener("click", browseFolder);
  $("#folder-input").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addFolderFromInput(); } });

  $("#shortcuts").addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-path]");
    if (chip) addFolder(chip.dataset.path);
  });

  $("#folder-list").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-remove]");
    if (!btn) return;
    const idx = Number(btn.dataset.remove);
    if (Number.isInteger(idx) && idx >= 0 && idx < state.folders.length) {
      state.folders.splice(idx, 1);
      renderFolders();
      savePrefs();
    }
  });

  for (const id of ["#min-size", "#exclude-dirs", "#exclude-exts", "#include-hidden"]) {
    $(id).addEventListener("change", savePrefs);
  }

  $("#scan-btn").addEventListener("click", startScan);
  $("#cancel-scan").addEventListener("click", cancelScan);

  $("#search").addEventListener("input", (e) => {
    state.filter = e.target.value;
    renderGroups();
  });

  $("#select-safe").addEventListener("click", smartSelect);
  $("#clear-selection").addEventListener("click", clearSelection);
  $("#clear-sel-2").addEventListener("click", clearSelection);
  $("#quarantine-btn").addEventListener("click", () => runAction("quarantine"));
  $("#trash-btn").addEventListener("click", () => runAction("trash"));

  const groupsEl = $("#groups");
  groupsEl.addEventListener("click", (e) => {
    const strat = e.target.closest("button[data-strategy]");
    if (strat) { applyStrategy(strat.dataset.group, strat.dataset.strategy); return; }
    if (e.target.closest("input.cb-input")) return;
    const row = e.target.closest(".file-row");
    if (!row) return;
    const card = row.closest(".group-card");
    if (card) toggleFile(card.dataset.card, row.dataset.path);
  });
  groupsEl.addEventListener("change", (e) => {
    const input = e.target.closest("input.cb-input");
    if (!input) return;
    const row = input.closest(".file-row");
    const card = input.closest(".group-card");
    if (row && card) toggleFile(card.dataset.card, row.dataset.path);
  });

  $("#quarantine-banner").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-q]");
    if (!btn) return;
    const action = btn.dataset.q;
    if (action === "dismiss") {
      state.bannerDismissed = true;
      renderBanner();
    } else if (action === "restore-all") {
      await restoreBatch(null);
    } else if (action === "purge") {
      const n = plural(quarantineInfo.count, "file");
      const ok = await confirmDialog({
        title: `Delete ${n} forever?`,
        body: `This permanently removes ${formatBytes(quarantineInfo.bytes)} from the TwinSweep quarantine folder. This cannot be undone.`,
        confirmLabel: "Delete forever",
        danger: true,
      });
      if (!ok) return;
      try {
        await api("/api/quarantine/purge", { method: "POST", body: "{}" });
        toast("Quarantine emptied.", "good");
        refreshQuarantine();
      } catch (err) { toast(err.message, "error"); }
    }
  });
}

/* ---------------- init ---------------- */

async function init() {
  loadPrefs();
  bindEvents();
  renderFolders();
  renderAll();

  try {
    const home = await api("/api/home");
    state.version = home.version || state.version;
    $("#version-pill").textContent = "v" + state.version;
    const host = $("#shortcuts");
    host.innerHTML = (home.shortcuts || []).map((s) => `<button class="chip" type="button" data-path="${esc(s.path)}" title="${esc(s.path)}">${esc(s.label)}</button>`).join("");
  } catch {}

  refreshQuarantine();

  const params = new URLSearchParams(location.search);
  const scanParam = params.get("scan");
  if (scanParam) {
    const ok = await addFolder(scanParam);
    if (!ok) {
      // Path from URL failed validation; do not keep it in prefs.
      state.folders = state.folders.filter((f) => f.toLowerCase() !== scanParam.toLowerCase());
      savePrefs();
    }
  }
  if (params.get("autorun") === "1" && state.folders.length > 0) {
    startScan();
  }
}

init();
