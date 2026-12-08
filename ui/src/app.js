import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { esc } from "./highlighter.js";
import { createCodeEditor } from "./editor.js";

const app = new App({ name: "Anti-IDE", version: "1.3.0" }, {});
let activeEditor = null;
let isDarkTheme = false;

const state = {
  caps: {},
  wsEpoch: 0,
  openReqSeq: 0,
  config: {
    activeWorkspace: "",
    recentWorkspaces: [],
    hideNoise: true,
    showSize: true,
    refStyle: "relative",
    peekLines: 4000,
    devprocProject: "",
    pollMs: 3000,
    probeUrls: true,
    wechatCli: ""
  },
  devproc: { running: false, procs: [], agent: { state: "idle", note: "", files: [] } },
  tab: "files",
  treeVisible: true,
  // file tree
  treeCache: new Map(),
  expanded: new Set([""]),
  searchQuery: "",
  searchHits: [],
  searching: false,
  // multi-file tabs (rel -> doc object)
  openTabs: [], // array of rel strings
  docs: new Map(), // rel -> { rel, name, absPath, content, draft, editing, size, mtimeMs, version, lineCount, hasMore, eol, trailingNewline, binary, gitInfo, scrollTop }
  activeRel: "",
  saving: false,
  findQuery: "",
  findIdx: 0,
  selection: null,
  highlightLine: 0,
  // Quick Open (Ctrl+P)
  flatFiles: null, // cached array for current workspace
  qpOpen: false,
  qpQuery: "",
  qpIdx: 0,
  // Git Changes / Diff
  gitChanges: { git: false, branch: "", files: [] },
  activeDiffRel: "",
  activeDiffText: "",
  // terminal
  termShell: "powershell",
  termCmd: "",
  termHistory: [],
  termHistIdx: -1,
  termSessionId: null,
  termOut: "",
  termRunning: false,
  termCursor: 0
};

let toastTimer = null;
function toast(msg, ms = 2400) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), ms);
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.structuredContent) return res.structuredContent;
  try {
    const text = res?.content?.[0]?.text;
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function getActiveDoc() {
  return state.activeRel ? state.docs.get(state.activeRel) || null : null;
}

function fmtSize(n) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function fileIcon(name, isDir) {
  if (isDir) return `<span style="color:#dcb67a">📁</span>`;
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const map = {
    ts: ["#3178c6", "TS"], tsx: ["#3178c6", "TX"],
    js: ["#d97706", "JS"], mjs: ["#d97706", "JS"], jsx: ["#d97706", "JX"],
    vue: ["#42b883", "V"], wxml: ["#07c160", "WX"], wxss: ["#06b6d4", "XS"],
    py: ["#3b82f6", "PY"], json: ["#d97706", "{}"], md: ["#64748b", "MD"],
    css: ["#0284c7", "#"], scss: ["#db2777", "#"], html: ["#ea580c", "<>"],
    sh: ["#16a34a", "$"], ps1: ["#0284c7", ">_"], yml: ["#9333ea", "Y"], yaml: ["#9333ea", "Y"]
  };
  const [color, badge] = map[ext] || ["#64748b", "•"];
  return `<span style="color:${color};font-weight:700;font-size:9.5px">${badge}</span>`;
}

function toFileUri(absPath) {
  const norm = absPath.replace(/\\/g, "/");
  if (norm.startsWith("//")) return "file:" + encodeURI(norm);
  const parts = norm.replace(/^\/+/, "").split("/").map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)));
  return "file:///" + parts.join("/");
}

/* ==================== Floating Selection Popover ==================== */
function hideSelectionPopover() {
  state.selection = null;
  const pop = document.getElementById("sel-popover");
  if (pop) pop.classList.remove("show");
}

function showSelectionPopover(rect) {
  const pop = document.getElementById("sel-popover");
  if (!pop || !state.selection) return;
  const s = state.selection;
  const rangeLabel = `L${s.startLine}${s.endLine !== s.startLine ? "-" + s.endLine : ""}`;
  pop.querySelector("#pop-badge").textContent = rangeLabel;
  pop.querySelector("#pop-send").style.display = state.caps.message ? "" : "none";
  pop.classList.add("show");

  const popW = pop.offsetWidth || 280;
  const popH = pop.offsetHeight || 32;
  let top = rect.top - popH - 8;
  if (top < 8) top = rect.bottom + 8;
  let left = rect.left;
  if (left + popW > window.innerWidth - 10) left = Math.max(8, window.innerWidth - popW - 10);
  if (left < 8) left = 8;
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

/* ==================== Quick Open (Ctrl+P) ==================== */
async function openQuickOpen() {
  if (!state.config.activeWorkspace) {
    toast("请先选择工作区目录");
    return;
  }
  state.qpOpen = true;
  state.qpQuery = "";
  state.qpIdx = 0;
  const ov = document.getElementById("qp-overlay");
  ov.classList.add("show");
  const inp = document.getElementById("qp-input");
  inp.value = "";
  inp.focus();
  renderQuickOpenList();

  if (!state.flatFiles) {
    const epoch = state.wsEpoch;
    const res = await callTool("wb_files_flat", { root: state.config.activeWorkspace });
    if (epoch !== state.wsEpoch) return;
    state.flatFiles = res.ok ? res.files || [] : [];
    renderQuickOpenList();
  }
}

function closeQuickOpen() {
  state.qpOpen = false;
  document.getElementById("qp-overlay")?.classList.remove("show");
}

function getFilteredQuickOpen() {
  const files = state.flatFiles || [];
  const q = state.qpQuery.trim().toLowerCase();
  if (!q) return files.slice(0, 60);
  const scored = [];
  for (const f of files) {
    const nameL = f.name.toLowerCase();
    const relL = f.rel.toLowerCase();
    if (nameL.includes(q)) scored.push({ f, score: nameL.startsWith(q) ? 0 : 1 });
    else if (relL.includes(q)) scored.push({ f, score: 2 });
  }
  scored.sort((a, b) => a.score - b.score || a.f.rel.length - b.f.rel.length);
  return scored.slice(0, 60).map((s) => s.f);
}

function renderQuickOpenList() {
  const listEl = document.getElementById("qp-list");
  if (!listEl) return;
  if (!state.flatFiles) {
    listEl.innerHTML = `<div style="padding:12px;color:var(--fg-2)">正在索引工作区文件…</div>`;
    return;
  }
  const items = getFilteredQuickOpen();
  if (items.length === 0) {
    listEl.innerHTML = `<div style="padding:12px;color:var(--fg-2)">未找到匹配文件</div>`;
    return;
  }
  state.qpIdx = Math.max(0, Math.min(state.qpIdx, items.length - 1));
  listEl.innerHTML = items
    .map(
      (f, idx) => `
      <div class="qp-item ${idx === state.qpIdx ? "sel" : ""}" data-qp-rel="${esc(f.rel)}">
        <span class="qp-item-name">${fileIcon(f.name, false)} ${esc(f.name)}</span>
        <span class="qp-item-rel">${esc(f.rel)}</span>
      </div>`
    )
    .join("");
}

/* ==================== Workspace & File Actions ==================== */
function resetWorkspaceState() {
  state.wsEpoch++;
  state.treeCache.clear();
  state.expanded = new Set([""]);
  state.openTabs = [];
  state.docs.clear();
  state.activeRel = "";
  state.flatFiles = null;
  state.gitChanges = { git: false, branch: "", files: [] };
  state.activeDiffRel = "";
  state.activeDiffText = "";
  hideSelectionPopover();
}

async function loadDir(rel = "") {
  const root = state.config.activeWorkspace;
  if (!root) return;
  const epoch = state.wsEpoch;
  const res = await callTool("wb_list", { root, rel });
  if (epoch !== state.wsEpoch) return;
  if (res.ok) {
    state.treeCache.set(rel, res.entries || []);
    renderTreeOnly();
  } else {
    toast("目录加载失败: " + (res.error || ""));
  }
}

async function refreshGitChanges() {
  const root = state.config.activeWorkspace;
  if (!root) return;
  const epoch = state.wsEpoch;
  const res = await callTool("wb_git_changes", { root }).catch(() => null);
  if (epoch !== state.wsEpoch || !res?.ok) return;
  state.gitChanges = res;
  const badge = document.getElementById("git-tab-badge");
  if (badge) {
    const cnt = res.files?.length || 0;
    badge.textContent = cnt > 0 ? String(cnt) : "";
    badge.style.display = cnt > 0 ? "" : "none";
  }
  if (state.tab === "changes") renderChangesTab(document.getElementById("body"));
}

async function openDiffFor(rel) {
  state.tab = "changes";
  state.activeDiffRel = rel;
  state.activeDiffText = "加载 Diff 中…";
  renderBody();
  const epoch = state.wsEpoch;
  const [changes, diffRes] = await Promise.all([
    callTool("wb_git_changes", { root: state.config.activeWorkspace }),
    callTool("wb_git_diff", { root: state.config.activeWorkspace, rel })
  ]);
  if (epoch !== state.wsEpoch) return;
  if (changes?.ok) state.gitChanges = changes;
  state.activeDiffText = diffRes?.ok ? (diffRes.empty ? "当前文件没有未提交改动。" : diffRes.diff) : "读取 Diff 失败: " + (diffRes?.error || "");
  if (state.tab === "changes") renderChangesTab(document.getElementById("body"));
}

function destroyActiveEditor() {
  if (activeEditor) {
    activeEditor.destroy();
    activeEditor = null;
  }
}

function saveCurrentScroll() {
  const doc = getActiveDoc();
  if (doc && activeEditor) {
    doc.scrollTop = activeEditor.view.scrollDOM.scrollTop;
  }
}

async function openFile(rel, lineToJump = 0, forceReload = false) {
  const root = state.config.activeWorkspace;
  if (!root || !rel) return;
  saveCurrentScroll();
  hideSelectionPopover();
  const needSwitchTab = state.tab !== "files";
  state.tab = "files";
  state.highlightLine = lineToJump;
  state.findQuery = "";
  state.findIdx = 0;

  if (!state.openTabs.includes(rel)) {
    state.openTabs.push(rel);
    if (state.openTabs.length > 12) {
      const removed = state.openTabs.shift();
      const rmDoc = state.docs.get(removed);
      if (rmDoc && !rmDoc.editing) state.docs.delete(removed);
    }
  }
  state.activeRel = rel;

  if (needSwitchTab) {
    renderBody();
  } else {
    // Update tree active row without touching tree scroll!
    document.querySelectorAll("#tree-scroll .tree-row.active").forEach((el) => el.classList.remove("active"));
    document.querySelectorAll("#tree-scroll .tree-row").forEach((el) => {
      if (el.dataset.rel === rel) el.classList.add("active");
    });
  }

  const existing = state.docs.get(rel);
  if (existing && !forceReload) {
    renderFileTabsOnly();
    renderPreviewOnly(true);
    if (lineToJump > 0) activeEditor?.scrollToLine(lineToJump);
    return;
  }

  const reqSeq = ++state.openReqSeq;
  const epoch = state.wsEpoch;
  renderFileTabsOnly();
  const [peek, git] = await Promise.all([
    callTool("wb_peek", { root, rel, limit: state.config.peekLines || 4000 }),
    callTool("wb_git", { root, rel })
  ]);
  if (epoch !== state.wsEpoch || reqSeq !== state.openReqSeq) return;
  if (!peek.ok) {
    toast("读取失败: " + (peek.error || ""));
    return;
  }
  state.docs.set(rel, {
    rel,
    name: rel.split("/").pop(),
    absPath: peek.absPath || "",
    content: peek.content || "",
    draft: peek.content || "",
    editing: false,
    size: peek.size,
    mtimeMs: peek.mtimeMs,
    version: peek.version,
    lineCount: peek.lineCount,
    hasMore: Boolean(peek.hasMore),
    eol: peek.eol || "\n",
    trailingNewline: Boolean(peek.trailingNewline),
    binary: Boolean(peek.binary),
    gitInfo: git?.ok ? git : null,
    scrollTop: 0
  });
  renderFileTabsOnly();
  renderPreviewOnly();
  if (lineToJump > 0) activeEditor?.scrollToLine(lineToJump);
}

function closeFileTab(rel) {
  const doc = state.docs.get(rel);
  if (doc?.editing && doc.draft !== doc.content) {
    if (!confirm(`「${doc.name}」有未保存修改，确定关闭吗？`)) return;
  }
  const idx = state.openTabs.indexOf(rel);
  if (idx >= 0) state.openTabs.splice(idx, 1);
  state.docs.delete(rel);
  if (state.activeRel === rel) {
    state.activeRel = state.openTabs[Math.max(0, idx - 1)] || state.openTabs[0] || "";
  }
  hideSelectionPopover();
  renderFileTabsOnly();
  renderPreviewOnly(true);
}

async function saveCurrentFile() {
  const doc = getActiveDoc();
  if (!doc || state.saving) return;
  if (doc.hasMore) {
    toast("大文件分页预览禁止覆盖保存，防止截断原文件");
    return;
  }
  const epoch = state.wsEpoch;
  const targetRel = doc.rel;
  state.saving = true;
  renderPreviewOnly();
  const res = await callTool("wb_write", {
    root: state.config.activeWorkspace,
    rel: targetRel,
    content: doc.draft,
    expectedVersion: doc.version,
    eol: doc.eol,
    trailingNewline: doc.trailingNewline
  });
  state.saving = false;
  if (epoch !== state.wsEpoch) return;
  const latestDoc = state.docs.get(targetRel);
  if (!latestDoc) return;

  if (res.ok) {
    latestDoc.content = latestDoc.draft;
    latestDoc.size = res.size;
    latestDoc.mtimeMs = res.mtimeMs;
    latestDoc.version = res.version;
    latestDoc.lineCount = latestDoc.content.split("\n").length;
    latestDoc.editing = false;
    toast("已原子保存 ✓");
    refreshGitChanges();
  } else if (res.error === "file-changed") {
    toast("保存冲突：文件已被外部修改！草稿已保留，请先核对再保存", 4000);
  } else {
    toast("保存失败: " + (res.error || ""));
  }
  renderFileTabsOnly();
  updatePreviewSaveButtons();
}

function updatePreviewSaveButtons() {
  const f = getActiveDoc();
  const isDirty = Boolean(f && f.draft !== f.content);
  const saveBtn = document.getElementById("btn-save");
  const revertBtn = document.getElementById("btn-revert");
  if (saveBtn) {
    saveBtn.style.display = isDirty ? "" : "none";
    saveBtn.disabled = state.saving;
    saveBtn.textContent = state.saving ? "保存中…" : "保存 (Ctrl+S)";
  }
  if (revertBtn) revertBtn.style.display = isDirty ? "" : "none";
}

/* ==================== File Tree CRUD (Create / Rename / Delete) ==================== */
let ctxTarget = null; // { rel, isDir }

function hideCtxMenu() {
  ctxTarget = null;
  document.getElementById("ctx-menu")?.classList.remove("show");
}

function showCtxMenu(x, y, target) {
  ctxTarget = target;
  const menu = document.getElementById("ctx-menu");
  if (!menu) return;
  menu.querySelectorAll("[data-ctx-need-target]").forEach((el) => {
    el.style.display = target.rel ? "" : "none";
  });
  menu.classList.add("show");
  const w = menu.offsetWidth || 180;
  const h = menu.offsetHeight || 220;
  menu.style.left = `${Math.min(x, window.innerWidth - w - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - h - 8)}px`;
}

function parentDirOf(rel, isDir) {
  if (!rel) return "";
  if (isDir) return rel;
  const idx = rel.lastIndexOf("/");
  return idx >= 0 ? rel.slice(0, idx) : "";
}

async function promptCreateEntry(baseDir, kind) {
  const label = kind === "directory" ? "文件夹名" : "文件名";
  const prefix = baseDir ? `${baseDir}/` : "";
  const input = prompt(`在 ${baseDir || "根目录"} 下新建${label}：`, "");
  if (!input || !input.trim()) return;
  const rel = prefix + input.trim().replace(/^\/+/, "");
  const res = await callTool("wb_create", { root: state.config.activeWorkspace, rel, kind });
  if (!res.ok) {
    toast(`新建失败: ${res.error || ""}`);
    return;
  }
  state.flatFiles = null;
  state.expanded.add(baseDir);
  await loadDir(baseDir);
  toast(`已新建 ${rel} ✓`);
  if (kind === "file") openFile(rel);
}

async function promptRenameEntry(oldRel) {
  if (!oldRel) return;
  const next = prompt("重命名为（相对路径）：", oldRel);
  if (!next || !next.trim() || next.trim() === oldRel) return;
  const newRel = next.trim().replace(/^\/+/, "");
  const res = await callTool("wb_rename", { root: state.config.activeWorkspace, oldRel, newRel });
  if (!res.ok) {
    toast(`重命名失败: ${res.error || ""}`);
    return;
  }
  state.flatFiles = null;
  // Update open tab if renamed
  const tabIdx = state.openTabs.indexOf(oldRel);
  if (tabIdx >= 0) {
    state.openTabs[tabIdx] = newRel;
    const doc = state.docs.get(oldRel);
    if (doc) {
      doc.rel = newRel;
      doc.name = newRel.split("/").pop();
      doc.absPath = res.abs || doc.absPath;
      state.docs.delete(oldRel);
      state.docs.set(newRel, doc);
    }
    if (state.activeRel === oldRel) state.activeRel = newRel;
    renderFileTabsOnly();
    renderPreviewOnly(true);
  }
  state.treeCache.clear();
  await loadDir("");
  for (const dir of state.expanded) {
    if (dir) await loadDir(dir);
  }
  toast(`已重命名为 ${newRel} ✓`);
}

async function promptDeleteEntry(rel) {
  if (!rel) return;
  if (!confirm(`确定永久删除「${rel}」吗？（文件夹会递归删除，不可撤销）`)) return;
  const res = await callTool("wb_delete", { root: state.config.activeWorkspace, rel });
  if (!res.ok) {
    toast(`删除失败: ${res.error || ""}`);
    return;
  }
  state.flatFiles = null;
  // Close any open tabs under deleted path
  const toClose = state.openTabs.filter((t) => t === rel || t.startsWith(rel + "/"));
  for (const t of toClose) {
    const doc = state.docs.get(t);
    if (doc) doc.editing = false;
    closeFileTab(t);
  }
  const parent = parentDirOf(rel, false);
  await loadDir(parent);
  toast(`已删除 ${rel} ✓`);
}

async function attachContext(text, label) {
  if (!state.caps.updateModelContext) {
    await copyText(text, label + "（已复制到剪贴板）");
    return;
  }
  try {
    await app.updateModelContext({ content: [{ type: "text", text }] });
    toast(`已添加到聊天框上下文：${label}`);
  } catch (e) {
    toast("添加失败: " + String(e?.message || e));
  }
}

async function sendToChat(text) {
  if (!state.caps.message) {
    await copyText(text, "当前视图无对话窗口，已复制到剪贴板");
    return;
  }
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    toast("已发送到对话 ✓");
  } catch (e) {
    toast("发送失败: " + String(e?.message || e));
  }
}

async function copyText(text, msg = "已复制") {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    toast(msg);
  }
}

async function openInNativePane(absPath) {
  if (!absPath) return;
  try {
    const res = await app.request(
      { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri: toFileUri(absPath) } },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) toast("当前视图不支持打开原生侧栏文件");
  } catch {
    toast("当前宿主视图不支持原生文件标签");
  }
}

let dpInFlight = false;
async function refreshDevproc(force = false) {
  if (dpInFlight && !force) return;
  dpInFlight = true;
  const epoch = state.wsEpoch;
  try {
    const res = await callTool("dp_status", { force });
    if (epoch !== state.wsEpoch) return;
    if (res?.ok) {
      state.devproc = res;
      if (!state.config.activeWorkspace && res.project) {
        state.config.activeWorkspace = res.project;
        renderWorkspaceBar();
        renderBody();
        loadDir("");
      }
      renderDevprocBar();
    }
  } finally {
    dpInFlight = false;
  }
}

/* ==================== Terminal (Monotonic Cursor) ==================== */
let termPollTimer = null;
let termStarting = false;
async function startTerminal(cmdOverride) {
  const cmd = (cmdOverride ?? state.termCmd).trim();
  if (!cmd) return;
  if (!state.config.activeWorkspace) {
    toast("请先选择工作区目录");
    return;
  }
  if (termStarting || (state.termRunning && state.termSessionId)) {
    toast("当前命令仍在运行，请先点「停止」再启动新命令");
    return;
  }
  termStarting = true;
  if (state.termHistory[0] !== cmd) state.termHistory.unshift(cmd);
  state.termHistIdx = -1;
  state.termCmd = "";
  let res;
  try {
    res = await callTool("wb_exec", {
      action: "start",
      root: state.config.activeWorkspace,
      cmd,
      shell: state.termShell
    });
  } finally {
    termStarting = false;
  }
  if (!res.ok) {
    toast("执行失败: " + (res.error || ""));
    return;
  }
  state.termSessionId = res.id;
  state.termOut += `\n$ ${cmd}\n`;
  state.termCursor = 0;
  state.termRunning = true;
  renderBody();
  clearInterval(termPollTimer);
  termPollTimer = setInterval(pollTerminal, 450);
}

async function pollTerminal() {
  if (!state.termSessionId) return;
  const res = await callTool("wb_exec", { action: "poll", id: state.termSessionId, since: state.termCursor });
  if (!res.ok) {
    clearInterval(termPollTimer);
    state.termRunning = false;
    return;
  }
  if (res.out) {
    state.termOut += res.out;
    if (state.termOut.length > 250000) state.termOut = state.termOut.slice(-160000);
    state.termCursor = res.cursor ?? state.termCursor;
    const pre = document.getElementById("term-out");
    if (pre) {
      pre.textContent = state.termOut;
      pre.scrollTop = pre.scrollHeight;
    }
  }
  if (res.done) {
    clearInterval(termPollTimer);
    state.termRunning = false;
    renderBody();
  }
}

async function killTerminal() {
  if (!state.termSessionId) return;
  await callTool("wb_exec", { action: "kill", id: state.termSessionId });
  toast("已发送停止信号");
}

/* ==================== Renderers ==================== */
function renderDevprocBar() {
  const bar = document.getElementById("dp-bar");
  if (!bar) return;
  const procs = state.devproc.procs || [];
  const ag = state.devproc.agent || { state: "idle", files: [] };
  let html = "";

  if (ag.state === "editing" || ag.state === "done") {
    const firstFile = ag.files?.[0] || "";
    const title = [ag.note, ...(ag.files || [])].filter(Boolean).join(" · ");
    html += `
      <span class="dp-capsule ${firstFile ? "clickable" : ""}" data-ag-file="${esc(firstFile)}" title="${esc(title || "点击查看最近改动")}">
        <span class="dp-dot ${ag.state}"></span>
        <span class="dp-label">${ag.state === "editing" ? "正在修改" : "已改好 ✓"}</span>
        ${ag.note ? `<span class="dp-sub">${esc(ag.note)}</span>` : firstFile ? `<span class="dp-sub">${esc(firstFile.split("/").pop())}</span>` : ""}
      </span>`;
  }

  if (procs.length === 0) {
    html += `<span class="dp-empty"><span class="dp-dot idle"></span>无运行中开发服务</span>`;
  } else {
    for (const p of procs) {
      const sub = p.url ? p.url.replace(/^https?:\/\/127\.0\.0\.1/, "") : (p.distPath || `PID ${p.pid}`);
      const isMp = p.platform === "mp-weixin" || p.kind === "uni";
      html += `
        <span class="dp-capsule" title="${esc(p.cmdline || p.label)}">
          <span class="dp-dot"></span>
          <span class="dp-label">${esc(p.label)}</span>
          <span class="dp-sub">${esc(sub)}</span>
          ${p.url || p.distPath ? `<button class="dp-act" data-dp-copy="${esc(p.url || p.distPath)}" title="复制地址/路径">⧉</button>` : ""}
          ${p.url ? `<button class="dp-act" data-dp-url="${esc(p.url)}" title="在浏览器打开">↗</button>` : ""}
          ${p.distPath ? `<button class="dp-act" data-dp-dir="${esc(p.distPath)}" data-dp-proj="${esc(p.projectRoot)}" title="打开产物目录">▤</button>` : ""}
          ${isMp ? `<button class="dp-act wx" data-dp-wx="${esc(p.distPath || "")}" data-dp-proj="${esc(p.projectRoot)}" title="用微信开发者工具打开">微</button>` : ""}
          <button class="dp-act kill" data-dp-kill="${p.pid}" title="关闭进程 PID ${p.pid}">✕</button>
        </span>`;
    }
  }

  html += `<span class="dp-spacer"></span>`;
  html += `<button class="dp-act" id="dp-refresh" title="刷新开发进程">↻</button>`;
  bar.innerHTML = html;

  bar.querySelector("[data-ag-file]")?.addEventListener("click", (e) => {
    const rel = e.currentTarget.dataset.agFile;
    if (rel) openFile(rel);
  });
  bar.querySelectorAll("[data-dp-copy]").forEach((b) =>
    b.addEventListener("click", () => copyText(b.dataset.dpCopy, "已复制: " + b.dataset.dpCopy))
  );
  bar.querySelectorAll("[data-dp-url]").forEach((b) =>
    b.addEventListener("click", async () => {
      const url = b.dataset.dpUrl;
      if (state.caps.openLinks) {
        try {
          await app.openLink({ url });
          return;
        } catch {}
      }
      const res = await callTool("dp_open", { target: url });
      toast(res.ok ? "已在浏览器打开" : "打开失败: " + (res.error || ""));
    })
  );
  bar.querySelectorAll("[data-dp-dir]").forEach((b) =>
    b.addEventListener("click", async () => {
      const res = await callTool("dp_open", { target: b.dataset.dpDir, project: b.dataset.dpProj || undefined });
      toast(res.ok ? "已打开产物目录" : "打开失败: " + (res.error || ""));
    })
  );
  bar.querySelectorAll("[data-dp-wx]").forEach((b) =>
    b.addEventListener("click", async () => {
      toast("正在拉起微信开发者工具…");
      const res = await callTool("dp_wechat", { target: b.dataset.dpWx || undefined, project: b.dataset.dpProj || undefined });
      if (res.ok) toast(`微信开发者工具已打开 (${res.method})`);
      else toast(res.hint || res.error || "微信开发者工具打开失败", 4500);
    })
  );
  bar.querySelectorAll("[data-dp-kill]").forEach((b) =>
    b.addEventListener("click", async () => {
      const pid = Number(b.dataset.dpKill);
      const res = await callTool("dp_stop", { pid });
      if (res.status) state.devproc = res.status;
      renderDevprocBar();
      toast(res.ok ? `已关闭进程 ${pid}` : res.error || `关闭进程 ${pid} 失败`, 3500);
    })
  );
  bar.querySelector("#dp-refresh")?.addEventListener("click", () => refreshDevproc(true));
}

function renderWorkspaceBar() {
  const sel = document.getElementById("ws-select");
  if (!sel) return;
  const list = [...new Set([state.config.activeWorkspace, ...(state.config.recentWorkspaces || [])].filter(Boolean))];
  if (list.length === 0) {
    sel.innerHTML = `<option value="">未选择工作区目录…</option>`;
  } else {
    sel.innerHTML = list
      .map((p) => `<option value="${esc(p)}" ${p === state.config.activeWorkspace ? "selected" : ""}>${esc(p)}</option>`)
      .join("");
  }
}

function renderTreeRows(rel = "", depth = 0) {
  const entries = state.treeCache.get(rel) || [];
  let html = "";
  for (const e of entries) {
    const isDir = e.type === "directory";
    const isOpen = isDir && state.expanded.has(e.rel);
    const isActive = !isDir && state.activeRel === e.rel;
    const pad = 6 + depth * 13;
    html += `
      <div class="tree-row ${isDir ? "dir" : "file"} ${isActive ? "active" : ""}" style="padding-left:${pad}px" data-rel="${esc(e.rel)}" data-dir="${isDir ? "1" : "0"}">
        <span class="tree-chev">${isDir ? (isOpen ? "▾" : "▸") : ""}</span>
        <span class="tree-ico">${fileIcon(e.name, isDir)}</span>
        <span class="tree-name" title="${esc(e.rel)}">${esc(e.name)}</span>
        ${!isDir && state.config.showSize ? `<span class="tree-size">${fmtSize(e.size)}</span>` : ""}
        <span class="tree-acts">
          <button class="dp-act" data-act="ref" data-rel="${esc(e.rel)}" title="附加引用到对话">📎</button>
          <button class="dp-act" data-act="reveal" data-rel="${esc(e.rel)}" title="在资源管理器显示">📂</button>
        </span>
      </div>`;
    if (isOpen) html += renderTreeRows(e.rel, depth + 1);
  }
  return html;
}

function renderTreeOnly() {
  const scrollEl = document.getElementById("tree-scroll");
  if (!scrollEl) {
    if (state.tab === "files") renderBody();
    return;
  }
  const savedTop = scrollEl.scrollTop;
  let treeContent = "";
  if (state.searchQuery.trim()) {
    if (state.searching) {
      treeContent = `<div style="padding:12px;color:var(--fg-2)">正在搜索…</div>`;
    } else if (state.searchHits.length === 0) {
      treeContent = `<div style="padding:12px;color:var(--fg-2)">没有匹配「${esc(state.searchQuery)}」的内容</div>`;
    } else {
      treeContent = state.searchHits
        .map(
          (h) => `
          <div class="search-hit" data-hit-rel="${esc(h.rel)}" data-hit-line="${h.line}">
            <div class="search-hit-head">
              <span>${esc(h.name)}</span>
              <span class="search-hit-line">L${h.line}</span>
            </div>
            <div class="search-hit-snip">${esc(h.text)}</div>
          </div>`
        )
        .join("");
    }
  } else {
    treeContent = renderTreeRows("", 0) || `<div style="padding:12px;color:var(--fg-2)">目录为空或正在加载…</div>`;
  }
  scrollEl.innerHTML = treeContent;
  scrollEl.scrollTop = savedTop;
}

function renderFileTabsOnly() {
  const el = document.getElementById("file-tabs");
  if (!el) return;
  el.innerHTML = state.openTabs
    .map((rel) => {
      const doc = state.docs.get(rel);
      const name = rel.split("/").pop();
      const dirty = doc?.editing && doc.draft !== doc.content;
      return `
        <div class="ftab ${rel === state.activeRel ? "active" : ""}" data-ftab="${esc(rel)}" title="${esc(rel)}">
          <span>${fileIcon(name, false)}</span>
          <span class="ftab-name">${esc(name)}</span>
          ${dirty ? `<span class="ftab-dirty">●</span>` : ""}
          <button class="ftab-close" data-ftab-close="${esc(rel)}" title="关闭标签">×</button>
        </div>`;
    })
    .join("");
}

function renderPreviewOnly(restoreScroll = false) {
  const pane = document.getElementById("preview-pane");
  if (!pane) return;
  destroyActiveEditor();
  const f = getActiveDoc();

  if (!f) {
    pane.innerHTML = `
      <div class="empty-state">
        <div>点击左侧文件或按 <strong>Ctrl+P</strong> 快速打开</div>
        <div style="font-size:11.5px;color:var(--fg-2)">内置 CodeMirror 6：直接编辑 · Ctrl+S 保存 · Ctrl+F 查找替换 · 拖选代码弹出聊天引用</div>
      </div>`;
    return;
  }

  const g = f.gitInfo;
  const isDirty = f.draft !== f.content;
  const gitChip = g?.git
    ? `<span class="git-chip ${g.dirty ? "dirty" : ""}" id="git-chip-btn" title="点击查看此文件 Git Diff">⎇ ${esc(g.branch)}${g.commit ? ` · ${esc(g.commit.hash)}` : ""}${g.dirty ? " ●" : ""}</span>`
    : "";

  pane.innerHTML = `
    <div class="preview-head">
      <span class="preview-path" title="${esc(f.rel)}">${esc(f.rel)}</span>
      ${gitChip}
      <span style="color:var(--fg-2);font-size:11px">${f.lineCount ?? f.content.split("\n").length} 行${f.hasMore ? " (只读·已截断)" : ""}</span>
      <span style="flex:1"></span>
      <div style="display:inline-flex;gap:4px">
        <button class="btn sm primary" id="btn-save" style="display:${isDirty ? "" : "none"}" ${state.saving ? "disabled" : ""}>${state.saving ? "保存中…" : "保存 (Ctrl+S)"}</button>
        <button class="btn sm" id="btn-revert" style="display:${isDirty ? "" : "none"}">还原</button>
        <button class="btn sm" id="btn-ref-file" title="附加文件引用到聊天框">📎 引用</button>
        <button class="btn sm" id="btn-native" title="在 Antigravity 原生标签打开">⬗</button>
      </div>
    </div>
    ${
      f.binary
        ? `<div class="empty-state">二进制文件（${fmtSize(f.size)}），不支持文本预览</div>`
        : `<div class="cm-host" id="cm-host"></div>`
    }`;

  pane.querySelector("#git-chip-btn")?.addEventListener("click", () => openDiffFor(f.rel));
  pane.querySelector("#btn-save")?.addEventListener("click", saveCurrentFile);
  pane.querySelector("#btn-revert")?.addEventListener("click", () => {
    f.draft = f.content;
    f.editing = false;
    activeEditor?.setContent(f.content);
    renderFileTabsOnly();
    updatePreviewSaveButtons();
    toast("已还原更改");
  });
  pane.querySelector("#btn-ref-file")?.addEventListener("click", () => {
    const refPath = state.config.refStyle === "absolute" ? f.absPath : f.rel;
    attachContext(`@${refPath}`, `@${f.rel}`);
  });
  pane.querySelector("#btn-native")?.addEventListener("click", () => openInNativePane(f.absPath));

  if (!f.binary) {
    const host = pane.querySelector("#cm-host");
    activeEditor = createCodeEditor({
      parent: host,
      docText: f.draft ?? f.content,
      filename: f.name,
      readOnly: f.hasMore,
      isDark: isDarkTheme,
      onDocChange: (nextText) => {
        f.draft = nextText;
        f.editing = nextText !== f.content;
        renderFileTabsOnly();
        updatePreviewSaveButtons();
      },
      onSave: () => {
        if (f.draft !== f.content) saveCurrentFile();
      },
      onSelectionChange: (selInfo) => {
        if (!selInfo) {
          hideSelectionPopover();
          return;
        }
        state.selection = { startLine: selInfo.startLine, endLine: selInfo.endLine, text: selInfo.text };
        showSelectionPopover(selInfo.rect);
      },
      onScroll: (top) => {
        f.scrollTop = top;
      }
    });
    if (restoreScroll && f.scrollTop > 0) {
      activeEditor.setScrollTop(f.scrollTop);
    }
  }
}

function renderFilesTab(container) {
  if (!state.config.activeWorkspace) {
    container.innerHTML = `
      <div class="empty-state">
        <div style="font-size:14px;font-weight:600">欢迎使用 Anti-IDE</div>
        <div>点击上方「选择目录」打开项目文件夹，或敲 <strong>/wb</strong> 自动定位当前项目。</div>
        <button class="btn primary" id="empty-pick">📁 选择工作区目录</button>
      </div>`;
    container.querySelector("#empty-pick")?.addEventListener("click", pickWorkspace);
    return;
  }

  container.innerHTML = `
    <div class="files-wrap">
      <div class="tree-pane ${state.treeVisible ? "" : "hidden"}" id="tree-pane">
        <div class="search-box">
          <input class="input" id="ws-search" placeholder="搜索内容，回车确认…" value="${esc(state.searchQuery)}" />
          <button class="dp-act" id="ws-new-file" title="根目录新建文件">+📄</button>
          <button class="dp-act" id="ws-new-dir" title="根目录新建文件夹">+📁</button>
          <button class="dp-act" id="ws-search-btn" title="刷新目录 / 清空搜索">${state.searchQuery ? "✕" : "↻"}</button>
        </div>
        <div class="tree-scroll" id="tree-scroll"></div>
      </div>
      <div class="editor-col">
        <div class="file-tabs" id="file-tabs"></div>
        <div class="preview-pane" id="preview-pane"></div>
      </div>
    </div>`;

  container.querySelector("#ws-new-file")?.addEventListener("click", () => promptCreateEntry("", "file"));
  container.querySelector("#ws-new-dir")?.addEventListener("click", () => promptCreateEntry("", "directory"));

  // File tabs delegation
  const ftabs = container.querySelector("#file-tabs");
  ftabs.addEventListener("click", (e) => {
    const closeBtn = e.target.closest("[data-ftab-close]");
    if (closeBtn) {
      e.stopPropagation();
      closeFileTab(closeBtn.dataset.ftabClose);
      return;
    }
    const tab = e.target.closest("[data-ftab]");
    if (tab) openFile(tab.dataset.ftab);
  });
  ftabs.addEventListener("auxclick", (e) => {
    if (e.button === 1) {
      const tab = e.target.closest("[data-ftab]");
      if (tab) closeFileTab(tab.dataset.ftab);
    }
  });

  // Tree delegation
  const treeScroll = container.querySelector("#tree-scroll");
  treeScroll.addEventListener("click", async (e) => {
    const hit = e.target.closest("[data-hit-rel]");
    if (hit) {
      openFile(hit.dataset.hitRel, Number(hit.dataset.hitLine));
      return;
    }
    const actBtn = e.target.closest("[data-act]");
    if (actBtn) {
      e.stopPropagation();
      const rel = actBtn.dataset.rel;
      if (actBtn.dataset.act === "reveal") {
        await callTool("wb_native_reveal", { root: state.config.activeWorkspace, rel });
      } else if (actBtn.dataset.act === "ref") {
        const refPath = state.config.refStyle === "absolute" ? `${state.config.activeWorkspace}\\${rel}` : rel;
        await attachContext(`@${refPath}`, `@${rel}`);
      }
      return;
    }
    const row = e.target.closest(".tree-row");
    if (!row) return;
    const rel = row.dataset.rel;
    if (row.dataset.dir === "1") {
      if (state.expanded.has(rel)) {
        state.expanded.delete(rel);
        renderTreeOnly();
      } else {
        state.expanded.add(rel);
        if (!state.treeCache.has(rel)) await loadDir(rel);
        else renderTreeOnly();
      }
    } else {
      openFile(rel);
    }
  });

  // Tree right-click context menu
  treeScroll.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const row = e.target.closest(".tree-row");
    showCtxMenu(e.clientX, e.clientY, {
      rel: row ? row.dataset.rel : "",
      isDir: row ? row.dataset.dir === "1" : true
    });
  });

  const searchEl = container.querySelector("#ws-search");
  const searchBtn = container.querySelector("#ws-search-btn");
  searchEl?.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") {
      state.searchQuery = searchEl.value;
      searchBtn.textContent = state.searchQuery ? "✕" : "↻";
      if (!state.searchQuery.trim()) {
        state.searchHits = [];
        renderTreeOnly();
        return;
      }
      state.searching = true;
      renderTreeOnly();
      const epoch = state.wsEpoch;
      const res = await callTool("wb_search", { root: state.config.activeWorkspace, query: state.searchQuery });
      if (epoch !== state.wsEpoch) return;
      state.searching = false;
      state.searchHits = res.ok ? res.hits || [] : [];
      renderTreeOnly();
    } else if (e.key === "Escape") {
      state.searchQuery = "";
      searchEl.value = "";
      searchBtn.textContent = "↻";
      state.searchHits = [];
      renderTreeOnly();
    }
  });
  searchBtn?.addEventListener("click", () => {
    if (state.searchQuery) {
      state.searchQuery = "";
      searchEl.value = "";
      searchBtn.textContent = "↻";
      state.searchHits = [];
      renderTreeOnly();
    } else {
      state.treeCache.clear();
      state.flatFiles = null;
      loadDir("");
    }
  });

  renderTreeOnly();
  renderFileTabsOnly();
  renderPreviewOnly(true);
}

function renderChangesTab(container) {
  hideSelectionPopover();
  const gc = state.gitChanges;
  if (!state.config.activeWorkspace) {
    container.innerHTML = `<div class="empty-state">请先选择工作区目录</div>`;
    return;
  }
  const files = gc.files || [];
  const listHtml = !gc.git
    ? `<div style="padding:12px;color:var(--fg-2)">当前目录不是 Git 仓库</div>`
    : files.length === 0
      ? `<div style="padding:12px;color:var(--fg-2)">工作区干净，暂无未提交改动</div>`
      : files
          .map(
            (f) => `
            <div class="diff-item ${f.rel === state.activeDiffRel ? "active" : ""}" data-diff-rel="${esc(f.rel)}" title="${esc(f.rel)}">
              <span class="diff-badge ${f.status}">${esc(f.xy)}</span>
              <span class="diff-rel">${esc(f.rel)}</span>
            </div>`
          )
          .join("");

  const diffLinesHtml = state.activeDiffText
    ? state.activeDiffText
        .split("\n")
        .map((l) => {
          const cls = l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("diff ") || l.startsWith("index ") || l.startsWith("---") || l.startsWith("+++") ? "meta" : "";
          return `<div class="diff-line ${cls}">${esc(l)}</div>`;
        })
        .join("")
    : `<div class="empty-state">点击左侧变更文件查看 Diff</div>`;

  container.innerHTML = `
    <div class="diff-wrap">
      <div class="diff-list">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:4px 6px 8px;font-size:11.5px;color:var(--fg-1)">
          <span>⎇ ${esc(gc.branch || "Git")} (${files.length})</span>
          <button class="dp-act" id="diff-refresh" title="刷新变更列表">↻</button>
        </div>
        ${listHtml}
      </div>
      <div class="diff-view">
        ${
          state.activeDiffRel
            ? `<div class="preview-head">
                 <span class="preview-path">${esc(state.activeDiffRel)}</span>
                 <span style="flex:1"></span>
                 <button class="btn sm primary" id="diff-quote">📎 引用 Diff 到聊天框</button>
                 <button class="btn sm" id="diff-open-file">打开文件</button>
               </div>`
            : ""
        }
        <div class="diff-code">${diffLinesHtml}</div>
      </div>
    </div>`;

  container.querySelector("#diff-refresh")?.addEventListener("click", refreshGitChanges);
  container.querySelectorAll("[data-diff-rel]").forEach((el) =>
    el.addEventListener("click", () => openDiffFor(el.dataset.diffRel))
  );
  container.querySelector("#diff-open-file")?.addEventListener("click", () => {
    if (state.activeDiffRel) openFile(state.activeDiffRel);
  });
  container.querySelector("#diff-quote")?.addEventListener("click", () => {
    if (!state.activeDiffRel || !state.activeDiffText) return;
    const snippet = state.activeDiffText.slice(0, 6000);
    attachContext(`@${state.activeDiffRel} Git Diff:\n\`\`\`diff\n${snippet}\n\`\`\``, `${state.activeDiffRel} Diff`);
  });
}

function renderTerminalTab(container) {
  hideSelectionPopover();
  container.innerHTML = `
    <div class="term-wrap">
      <div class="term-controls">
        <select class="ws-select" id="term-shell" style="flex:0 0 110px">
          <option value="powershell" ${state.termShell === "powershell" ? "selected" : ""}>PowerShell</option>
          <option value="cmd" ${state.termShell === "cmd" ? "selected" : ""}>CMD</option>
        </select>
        <input class="input" id="term-input" placeholder="输入命令并回车，如 npm run dev / git status…" value="${esc(state.termCmd)}" />
        <button class="btn primary" id="term-run" ${state.termRunning ? "disabled" : ""}>运行</button>
        ${state.termRunning ? `<button class="btn danger" id="term-kill">停止</button>` : ""}
        <button class="btn" id="term-clear">清空</button>
        ${state.termOut && state.caps.message ? `<button class="btn" id="term-send" title="发送最后输出给 Agent 排查">💬 发给 Agent</button>` : ""}
      </div>
      <div class="term-chips">
        <button class="chip" data-cmd="git status">git status</button>
        <button class="chip" data-cmd="git diff --stat">git diff --stat</button>
        <button class="chip" data-cmd="npm run dev">npm run dev</button>
        <button class="chip" data-cmd="npm run dev:mp-weixin">dev:mp-weixin</button>
        <button class="chip" data-cmd="npm run dev:h5">dev:h5</button>
      </div>
      <pre class="term-out" id="term-out">${esc(state.termOut || "在当前工作区执行命令，输出会实时显示在这里。")}</pre>
    </div>`;

  const input = container.querySelector("#term-input");
  container.querySelector("#term-shell")?.addEventListener("change", (e) => (state.termShell = e.target.value));
  input?.addEventListener("input", () => (state.termCmd = input.value));
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      startTerminal();
    } else if (e.key === "ArrowUp" && state.termHistory.length) {
      e.preventDefault();
      state.termHistIdx = Math.min(state.termHistory.length - 1, state.termHistIdx + 1);
      input.value = state.termCmd = state.termHistory[state.termHistIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      state.termHistIdx = Math.max(-1, state.termHistIdx - 1);
      input.value = state.termCmd = state.termHistIdx >= 0 ? state.termHistory[state.termHistIdx] : "";
    }
  });
  container.querySelector("#term-run")?.addEventListener("click", () => startTerminal());
  container.querySelector("#term-kill")?.addEventListener("click", killTerminal);
  container.querySelector("#term-clear")?.addEventListener("click", () => {
    state.termOut = "";
    renderBody();
  });
  container.querySelector("#term-send")?.addEventListener("click", () => {
    const tail = state.termOut.slice(-3000);
    sendToChat(`这是 Anti-IDE 终端的输出，请帮我分析一下：\n\`\`\`\n${tail}\n\`\`\``);
  });
  container.querySelectorAll("[data-cmd]").forEach((b) =>
    b.addEventListener("click", () => startTerminal(b.dataset.cmd))
  );
  const pre = container.querySelector("#term-out");
  if (pre) pre.scrollTop = pre.scrollHeight;
}

function renderSettingsTab(container) {
  hideSelectionPopover();
  const c = state.config;
  const safePollMs = Number.isFinite(Number(c.pollMs)) ? Number(c.pollMs) : 3000;
  container.innerHTML = `
    <div class="set-wrap">
      <div class="set-sec">工作区与预览</div>
      <div class="set-row">
        <div class="set-info">
          <div class="set-label">隐藏噪声目录</div>
          <div class="set-desc">.git · node_modules · dist · __pycache__ 等</div>
        </div>
        <input type="checkbox" id="set-hideNoise" ${c.hideNoise ? "checked" : ""} />
      </div>
      <div class="set-row">
        <div class="set-info"><div class="set-label">显示文件大小</div></div>
        <input type="checkbox" id="set-showSize" ${c.showSize ? "checked" : ""} />
      </div>
      <div class="set-row">
        <div class="set-info"><div class="set-label">引用路径格式</div></div>
        <select class="ws-select" id="set-refStyle" style="flex:0 0 120px">
          <option value="relative" ${c.refStyle === "relative" ? "selected" : ""}>相对路径</option>
          <option value="absolute" ${c.refStyle === "absolute" ? "selected" : ""}>绝对路径</option>
        </select>
      </div>

      <div class="set-sec">开发进程监控 (devproc)</div>
      <div class="set-row">
        <div class="set-info">
          <div class="set-label">URL 真实 HTTP 探测</div>
          <div class="set-desc">自动检查 / 与 /index.html 哪个可打开</div>
        </div>
        <input type="checkbox" id="set-probeUrls" ${c.probeUrls !== false ? "checked" : ""} />
      </div>
      <div class="set-row">
        <div class="set-info">
          <div class="set-label">微信开发者工具 cli.bat 路径</div>
          <div class="set-desc">留空则自动从 Windows 注册表查找</div>
        </div>
        <input class="input" id="set-wechatCli" style="flex:0 0 230px" placeholder="留空自动识别" />
      </div>
      <div class="set-row">
        <div class="set-info"><div class="set-label">开发进程刷新间隔 (ms)</div></div>
        <input class="input" id="set-pollMs" type="number" min="1500" max="60000" style="flex:0 0 100px" />
      </div>
      <div style="margin-top:12px;display:flex;justify-content:flex-end">
        <button class="btn primary" id="set-save">保存设置</button>
      </div>
    </div>`;

  // Safe DOM property assignment (no innerHTML injection!)
  container.querySelector("#set-wechatCli").value = c.wechatCli || "";
  container.querySelector("#set-pollMs").value = String(safePollMs);

  container.querySelector("#set-save")?.addEventListener("click", async () => {
    const patch = {
      hideNoise: container.querySelector("#set-hideNoise").checked,
      showSize: container.querySelector("#set-showSize").checked,
      refStyle: container.querySelector("#set-refStyle").value,
      probeUrls: container.querySelector("#set-probeUrls").checked,
      wechatCli: container.querySelector("#set-wechatCli").value.trim(),
      pollMs: Math.max(1500, Math.min(60000, Number(container.querySelector("#set-pollMs").value) || 3000))
    };
    const res = await callTool("wb_config", { patch });
    if (res.ok) {
      state.config = res.config;
      state.treeCache.clear();
      state.flatFiles = null;
      if (state.config.activeWorkspace) loadDir("");
      toast("设置已保存 ✓");
    }
  });
}

function renderBody() {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
  const body = document.getElementById("body");
  if (!body) return;
  if (state.tab === "files") renderFilesTab(body);
  else if (state.tab === "changes") renderChangesTab(body);
  else if (state.tab === "terminal") renderTerminalTab(body);
  else renderSettingsTab(body);
}

async function pickWorkspace() {
  toast("正在打开系统目录选择框…");
  const res = await callTool("wb_set_workspace", { action: "pick" });
  if (res.ok && !res.cancelled && res.path) {
    state.config = res.config;
    resetWorkspaceState();
    renderWorkspaceBar();
    renderBody();
    await loadDir("");
    refreshDevproc(true);
    refreshGitChanges();
    toast("已切换工作区 ✓");
  }
}

/* ==================== Bootstrap ==================== */
function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
    isDarkTheme = ctx.theme === "dark";
    activeEditor?.setTheme(isDarkTheme);
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function mountShell() {
  document.getElementById("app").innerHTML = `
    <div class="dp-bar" id="dp-bar"></div>
    <div class="ws-bar">
      <button class="btn sm" id="btn-toggle-tree" title="折叠/展开文件树">◧</button>
      <select class="ws-select" id="ws-select"></select>
      <button class="btn sm" id="btn-qp" title="快速打开文件 (Ctrl+P)">⌘P</button>
      <button class="btn sm" id="btn-pick">📁 选择目录</button>
    </div>
    <div class="tabs">
      <button class="tab active" data-tab="files">文件</button>
      <button class="tab" data-tab="changes">变更 <span class="tab-badge" id="git-tab-badge" style="display:none"></span></button>
      <button class="tab" data-tab="terminal">终端</button>
      <button class="tab" data-tab="settings">设置</button>
    </div>
    <div class="body" id="body"></div>
    <div class="sel-popover" id="sel-popover">
      <span class="sel-badge" id="pop-badge"></span>
      <button class="btn sm primary" id="pop-add" title="只插入文件路径与行号引用（轻量）">+ 引用行号</button>
      <button class="btn sm" id="pop-add-code" title="插入文件路径、行号以及选中代码原文">+ 附带代码</button>
      <button class="btn sm" id="pop-send">💬 发送</button>
      <button class="btn sm" id="pop-copy" title="复制 @路径 行号">📋</button>
    </div>
    <div class="qp-overlay" id="qp-overlay">
      <div class="qp-box">
        <input class="qp-input" id="qp-input" placeholder="输入文件名快速跳转… (↑↓ 选择，Enter 打开，Esc 关闭)" />
        <div class="qp-list" id="qp-list"></div>
      </div>
    </div>
    <div class="ctx-menu" id="ctx-menu">
      <button class="ctx-item" data-ctx="new-file">📄 新建文件</button>
      <button class="ctx-item" data-ctx="new-dir">📁 新建文件夹</button>
      <div class="ctx-sep" data-ctx-need-target></div>
      <button class="ctx-item" data-ctx="rename" data-ctx-need-target>✏️ 重命名</button>
      <button class="ctx-item danger" data-ctx="delete" data-ctx-need-target>🗑️ 删除</button>
      <div class="ctx-sep" data-ctx-need-target></div>
      <button class="ctx-item" data-ctx="copy-rel" data-ctx-need-target>📋 复制相对路径</button>
      <button class="ctx-item" data-ctx="attach-ref" data-ctx-need-target>📎 附加引用到聊天框</button>
      <button class="ctx-item" data-ctx="open-term">💻 在此目录运行命令</button>
      <button class="ctx-item" data-ctx="reveal" data-ctx-need-target>📂 在资源管理器显示</button>
    </div>
    <div class="toast" id="toast"></div>`;

  // File tree context menu handlers
  document.getElementById("ctx-menu").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-ctx]");
    if (!btn || !ctxTarget) return;
    const { rel, isDir } = ctxTarget;
    const act = btn.dataset.ctx;
    hideCtxMenu();
    if (act === "new-file") await promptCreateEntry(parentDirOf(rel, isDir), "file");
    else if (act === "new-dir") await promptCreateEntry(parentDirOf(rel, isDir), "directory");
    else if (act === "rename") await promptRenameEntry(rel);
    else if (act === "delete") await promptDeleteEntry(rel);
    else if (act === "copy-rel") await copyText(rel, "已复制 " + rel);
    else if (act === "attach-ref") {
      const refPath = state.config.refStyle === "absolute" ? `${state.config.activeWorkspace}\\${rel}` : rel;
      await attachContext(`@${refPath}`, `@${rel}`);
    } else if (act === "open-term") {
      const sub = parentDirOf(rel, isDir);
      state.tab = "terminal";
      state.termCmd = sub ? `cd "${sub}"; ` : "";
      renderBody();
      document.getElementById("term-input")?.focus();
    } else if (act === "reveal") {
      await callTool("wb_native_reveal", { root: state.config.activeWorkspace, rel });
    }
  });

  // Floating selection popover
  const pop = document.getElementById("sel-popover");
  pop.addEventListener("mousedown", (e) => e.preventDefault());

  document.getElementById("pop-add").addEventListener("click", async () => {
    const doc = getActiveDoc();
    if (!state.selection || !doc) return;
    const s = state.selection;
    const refPath = state.config.refStyle === "absolute" ? doc.absPath : doc.rel;
    const rangeTag = `@${refPath} L${s.startLine}${s.endLine !== s.startLine ? "-" + s.endLine : ""}`;
    await attachContext(rangeTag, rangeTag);
  });
  document.getElementById("pop-add-code").addEventListener("click", async () => {
    const doc = getActiveDoc();
    if (!state.selection || !doc) return;
    const s = state.selection;
    const refPath = state.config.refStyle === "absolute" ? doc.absPath : doc.rel;
    const rangeTag = `@${refPath} L${s.startLine}${s.endLine !== s.startLine ? "-" + s.endLine : ""}`;
    await attachContext(`${rangeTag}\n\`\`\`\n${s.text}\n\`\`\``, `${rangeTag} (含代码)`);
  });
  document.getElementById("pop-send").addEventListener("click", async () => {
    const doc = getActiveDoc();
    if (!state.selection || !doc) return;
    const s = state.selection;
    await sendToChat(`请看 \`${doc.rel}\` 的 L${s.startLine}${s.endLine !== s.startLine ? "-L" + s.endLine : ""}：\n\`\`\`\n${s.text}\n\`\`\``);
    hideSelectionPopover();
  });
  document.getElementById("pop-copy").addEventListener("click", async () => {
    const doc = getActiveDoc();
    if (!state.selection || !doc) return;
    const s = state.selection;
    const refPath = state.config.refStyle === "absolute" ? doc.absPath : doc.rel;
    const rangeTag = `@${refPath} L${s.startLine}${s.endLine !== s.startLine ? "-" + s.endLine : ""}`;
    await copyText(rangeTag, "已复制 " + rangeTag);
  });

  // Quick Open modal events
  const qpOv = document.getElementById("qp-overlay");
  const qpInp = document.getElementById("qp-input");
  const qpList = document.getElementById("qp-list");
  qpOv.addEventListener("click", (e) => {
    if (e.target === qpOv) closeQuickOpen();
  });
  qpInp.addEventListener("input", () => {
    state.qpQuery = qpInp.value;
    state.qpIdx = 0;
    renderQuickOpenList();
  });
  qpInp.addEventListener("keydown", (e) => {
    const items = getFilteredQuickOpen();
    if (e.key === "Escape") {
      e.preventDefault();
      closeQuickOpen();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      state.qpIdx = Math.min(items.length - 1, state.qpIdx + 1);
      renderQuickOpenList();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      state.qpIdx = Math.max(0, state.qpIdx - 1);
      renderQuickOpenList();
    } else if (e.key === "Enter" && items[state.qpIdx]) {
      e.preventDefault();
      const target = items[state.qpIdx].rel;
      closeQuickOpen();
      openFile(target);
    }
  });
  qpList.addEventListener("click", (e) => {
    const item = e.target.closest("[data-qp-rel]");
    if (!item) return;
    closeQuickOpen();
    openFile(item.dataset.qpRel);
  });

  // Global keyboard shortcuts (Ctrl+P)
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
      e.preventDefault();
      if (state.qpOpen) closeQuickOpen();
      else openQuickOpen();
    }
  });
  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest("#sel-popover") && !e.target.closest("#cm-host")) hideSelectionPopover();
    if (!e.target.closest("#ctx-menu")) hideCtxMenu();
  });

  document.getElementById("btn-toggle-tree").addEventListener("click", () => {
    state.treeVisible = !state.treeVisible;
    document.getElementById("tree-pane")?.classList.toggle("hidden", !state.treeVisible);
  });
  document.getElementById("btn-qp").addEventListener("click", openQuickOpen);
  document.getElementById("btn-pick").addEventListener("click", pickWorkspace);

  document.getElementById("ws-select").addEventListener("change", async (e) => {
    const next = e.target.value;
    if (!next) return;
    const res = await callTool("wb_set_workspace", { action: "set", path: next });
    if (res.ok) {
      state.config = res.config;
      resetWorkspaceState();
      renderBody();
      await loadDir("");
      refreshDevproc(true);
      refreshGitChanges();
    }
  });
  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => {
      state.tab = t.dataset.tab;
      renderBody();
      if (state.tab === "changes") refreshGitChanges();
    })
  );
}

async function hydrate(payload) {
  const prevWs = state.config.activeWorkspace;
  if (payload?.config) state.config = { ...state.config, ...payload.config };
  if (payload?.devproc) state.devproc = payload.devproc;
  if (payload?.initialTab) state.tab = payload.initialTab;
  if (state.config.activeWorkspace !== prevWs) resetWorkspaceState();
  renderDevprocBar();
  renderWorkspaceBar();
  renderBody();
  if (state.config.activeWorkspace) {
    await loadDir("");
    refreshGitChanges();
    if (payload?.initialFile) await openFile(payload.initialFile);
  }
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) hydrate(result.structuredContent);
};
app.onhostcontextchanged = (ctx) => applyTheme(ctx);

function dismissSplash() {
  const sp = document.getElementById("anti-splash");
  if (!sp) return;
  sp.classList.add("fade-out");
  setTimeout(() => sp.remove(), 240);
}

mountShell();
await app.connect();
state.caps = app.getHostCapabilities() || {};
applyTheme(app.getHostContext());

const init = await callTool("wb_get_state");
if (init?.ok) await hydrate(init);
dismissSplash();
refreshDevproc(true).catch(() => {});

// Dynamic devproc poll honoring config.pollMs (no overlapping in-flight calls)
function scheduleDevprocPoll() {
  const ms = Math.max(1500, Number(state.config.pollMs) || 3000);
  setTimeout(async () => {
    if (!document.hidden) await refreshDevproc(false).catch(() => {});
    scheduleDevprocPoll();
  }, ms);
}
scheduleDevprocPoll();

// Lightweight stat-based auto-reload (only calls wb_peek when version actually changes & tab didn't switch!)
let statInFlight = false;
setInterval(async () => {
  const doc = getActiveDoc();
  if (document.hidden || statInFlight || !doc || doc.editing || state.tab !== "files") return;
  statInFlight = true;
  const epoch = state.wsEpoch;
  const targetRel = doc.rel;
  try {
    const st = await callTool("wb_stat", { root: state.config.activeWorkspace, rel: targetRel });
    const cur = state.docs.get(targetRel);
    if (epoch !== state.wsEpoch || state.activeRel !== targetRel || !cur || cur.editing || !st?.ok || st.version === cur.version) return;
    await openFile(targetRel, 0, true);
    toast("文件已更新 · 已重载");
  } catch {
  } finally {
    statInFlight = false;
  }
}, 4000);
