/**
 * FDE Workbench MCP Server (v1.2)
 * 融合 dsh-workbench-panel + dsh-devproc + Cursor IDE 体验
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

import {
	listDir,
	listFilesFlat,
	statFile,
	peekFile,
	writeWorkspaceFile,
	createWorkspaceEntry,
	renameWorkspaceEntry,
	deleteWorkspaceEntry,
	buildTree,
	searchContent,
	getGitInfo,
	getGitChanges,
	getGitDiff,
	revealPath,
	pickFolderDialog,
	execTerminal,
	killAllTerminals
} from "./workbench-core.mjs";
import { createDevprocManager } from "./devproc-core.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(HERE);
const APP_URI = "ui://fde-workbench/app.html";
const APP_HTML_PATH = process.env.FDE_WORKBENCH_HTML || join(PLUGIN_ROOT, "ui", "dist", "app.html");

let cachedHtml = null;
function getAppHtml() {
	if (cachedHtml && !process.env.FDE_WORKBENCH_HTML) return cachedHtml;
	try {
		cachedHtml = readFileSync(APP_HTML_PATH, "utf8");
		return cachedHtml;
	} catch {
		return "<!doctype html><html><body><h3>Anti-IDE UI not built yet. Run npm run build.</h3></body></html>";
	}
}

const dataDirArg = process.argv.find((a) => a.startsWith("--data-dir="));
const DATA_DIR = dataDirArg
	? dataDirArg.slice("--data-dir=".length)
	: join(homedir(), ".gemini", "config", "plugin-data", "fde-workbench");
const CONFIG_PATH = join(DATA_DIR, "config.json");

const ConfigPatchSchema = z.object({
	activeWorkspace: z.string().max(1000).optional(),
	recentWorkspaces: z.array(z.string().max(1000)).max(20).optional(),
	hideNoise: z.boolean().optional(),
	showSize: z.boolean().optional(),
	refStyle: z.enum(["relative", "absolute"]).optional(),
	peekLines: z.number().int().min(100).max(20000).optional(),
	devprocProject: z.string().max(1000).optional(),
	pollMs: z.number().int().min(1500).max(60000).optional(),
	probeUrls: z.boolean().optional(),
	wechatCli: z.string().max(1000).optional()
});

const DEFAULT_CONFIG = {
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
};

let config = loadConfig();
let userManuallySwitched = false;

function loadConfig() {
	try {
		if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
		const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
		const parsed = ConfigPatchSchema.safeParse(raw);
		return { ...DEFAULT_CONFIG, ...(parsed.success ? parsed.data : {}) };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(patch) {
	const parsed = ConfigPatchSchema.safeParse(patch || {});
	if (parsed.success) {
		config = { ...config, ...parsed.data };
	}
	if (config.activeWorkspace && !config.recentWorkspaces.includes(config.activeWorkspace)) {
		config.recentWorkspaces = [config.activeWorkspace, ...config.recentWorkspaces].slice(0, 12);
	}
	try {
		mkdirSync(dirname(CONFIG_PATH), { recursive: true });
		writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
	} catch {}
	return config;
}

function fileUriToPath(uri) {
	if (!uri || typeof uri !== "string") return "";
	if (!uri.startsWith("file://")) return existsSync(uri) ? uri : "";
	try {
		return fileURLToPath(uri);
	} catch {
		let p = decodeURIComponent(uri.replace(/^file:\/\//i, ""));
		if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
		return p.replace(/\//g, "\\");
	}
}

function isHostInternalDir(p) {
	if (!p) return true;
	const lower = p.toLowerCase().replace(/\\/g, "/");
	return (
		lower.includes("easyantigravity") ||
		lower.includes("/.gemini/") ||
		lower.endsWith("/system32") ||
		lower.endsWith("/windows")
	);
}

const devproc = createDevprocManager(() => config);

function jsonResult(data, summaryText) {
	return {
		content: [{ type: "text", text: summaryText ?? "ok" }],
		structuredContent: data
	};
}

function normalizeWsKey(p) {
	return String(p || "").trim().replace(/[\\/]+$/, "").toLowerCase().replace(/\//g, "\\");
}

function resolveAuthorizedRoot(requestedRoot) {
	const allowed = [config.activeWorkspace, ...(config.recentWorkspaces || [])].filter(Boolean);
	const req = String(requestedRoot || config.activeWorkspace || "").trim();
	if (!req) return { error: "no-active-workspace" };
	const reqKey = normalizeWsKey(req);
	const matched = allowed.find((p) => normalizeWsKey(p) === reqKey);
	if (!matched) return { error: "unauthorized-workspace" };
	return { root: matched };
}

const server = new McpServer({
	name: "fde-workbench",
	version: "1.3.0"
});

async function detectConversationWorkspace() {
	try {
		const caps = server.server.getClientCapabilities?.();
		if (caps?.roots) {
			const res = await Promise.race([
				server.server.listRoots(),
				new Promise((_, rej) => setTimeout(() => rej(new Error("roots-timeout")), 150))
			]);
			const roots = Array.isArray(res?.roots) ? res.roots : [];
			for (const r of roots) {
				const p = fileUriToPath(r?.uri);
				if (p && existsSync(p) && !isHostInternalDir(p)) return p;
			}
		}
	} catch {}

	for (const envKey of ["ANTIGRAVITY_WORKSPACE", "ANTIGRAVITY_WORKSPACE_PATH", "WORKSPACE_FOLDER"]) {
		const p = process.env[envKey];
		if (p && existsSync(p) && !isHostInternalDir(p)) return p;
	}

	const cwd = process.cwd();
	if (cwd && existsSync(cwd) && !isHostInternalDir(cwd)) return cwd;
	return "";
}

async function syncWorkspaceFromHost(explicitProject) {
	if (explicitProject && existsSync(explicitProject)) {
		userManuallySwitched = false;
		saveConfig({ activeWorkspace: explicitProject });
		devproc.startAgentWatcher(explicitProject);
		return explicitProject;
	}
	if (!userManuallySwitched) {
		const detected = await detectConversationWorkspace();
		if (detected && detected !== config.activeWorkspace) {
			saveConfig({ activeWorkspace: detected });
			devproc.startAgentWatcher(detected);
			return detected;
		}
	}
	return config.activeWorkspace;
}

/* ==================== UI Resource ==================== */
server.registerResource(
	"fde-workbench-ui",
	APP_URI,
	{
		title: "Anti-IDE",
		description: "Anti-IDE（CodeMirror 6 代码编辑器、多文件标签、Ctrl+P、Git Diff 审查、内置终端、开发进程监控）",
		mimeType: "text/html;profile=mcp-app",
		_meta: { ui: { prefersBorder: false } }
	},
	async () => ({
		contents: [{ uri: APP_URI, mimeType: "text/html;profile=mcp-app", text: getAppHtml() }]
	})
);

/* ==================== Entrypoint & Agent Tools ==================== */
const PANE_META = {
	ui: { resourceUri: APP_URI },
	"com.google.antigravity/ui": {
		entrypoints: [{ type: "aux_pane", title: "Anti-IDE" }]
	}
};

const APP_ONLY_META = {
	ui: { visibility: ["app"] }
};

server.registerTool(
	"open_fde_workbench",
	{
		title: "Anti-IDE",
		description: "在侧边栏打开 Anti-IDE（与当前对话并排）：默认自动定位当前对话的项目目录，提供 CodeMirror 6 代码编辑器、多标签页、Ctrl+P、文件树右键增删改、Git Diff 审查、内置终端与开发进程监控。",
		inputSchema: {
			project: z.string().optional().describe("可选：当前对话打开的项目根目录绝对路径"),
			file: z.string().optional().describe("可选：自动预览的相对文件路径"),
			tab: z.enum(["files", "terminal", "settings"]).optional().describe("可选：初始打开的标签页")
		},
		_meta: PANE_META
	},
	async (args, extra) => {
		userManuallySwitched = false;
		const metaRoot =
			extra?._meta?.workspacePath ||
			extra?._meta?.workspace ||
			fileUriToPath(extra?._meta?.workspaceUri || "");
		await syncWorkspaceFromHost(args?.project || metaRoot);
		// Return cached devproc snapshot immediately (<10ms) so Antigravity renders the UI without waiting on PowerShell!
		const dp = devproc.getCachedSnapshot();
		if (!config.activeWorkspace && dp.project && existsSync(dp.project)) {
			saveConfig({ activeWorkspace: dp.project });
		}
		devproc.sampleOnce(false).catch(() => {});
		const payload = {
			config,
			devproc: dp,
			initialFile: args?.file || "",
			initialTab: args?.tab || "files"
		};
		const procSummary = dp.procs?.length
			? `当前运行 ${dp.procs.length} 个开发进程：${dp.procs.map((p) => `${p.label}(${p.url || p.distPath || "PID " + p.pid})`).join("、")}`
			: "当前无运行中的开发进程";
		return jsonResult(
			payload,
			`已在侧边栏打开 Anti-IDE（工作区：${config.activeWorkspace || "未选择"}）。${procSummary}。`
		);
	}
);

server.registerTool(
	"fde_report_status",
	{
		title: "上报 Anti-IDE 改动状态",
		description: "向 Anti-IDE 顶部状态胶囊上报当前代码修改状态（editing 正在修改 / done 已改好 / idle 空闲）。",
		inputSchema: {
			state: z.enum(["editing", "done", "idle"]).describe("当前状态"),
			note: z.string().optional().describe("可选：一句话说明正在改什么或改好了什么"),
			files: z.array(z.string()).optional().describe("可选：涉及的文件列表")
		}
	},
	async (args) => {
		const agentState = devproc.setAgent(args);
		return jsonResult({ ok: true, agent: agentState }, `已更新 Anti-IDE 状态胶囊为 ${agentState.state}${agentState.note ? "：" + agentState.note : ""}`);
	}
);

/* ==================== App-Only Tools (Hidden from Model) ==================== */
server.registerTool(
	"wb_get_state",
	{ title: "获取工作台状态", inputSchema: {}, _meta: APP_ONLY_META },
	async () => {
		await syncWorkspaceFromHost();
		const dp = devproc.getCachedSnapshot();
		if (!config.activeWorkspace && dp.project && existsSync(dp.project)) {
			saveConfig({ activeWorkspace: dp.project });
		}
		return jsonResult({ ok: true, config, devproc: dp });
	}
);

server.registerTool(
	"wb_set_workspace",
	{
		title: "切换或选择工作区目录",
		inputSchema: {
			action: z.enum(["set", "pick", "remove"]).default("set"),
			path: z.string().optional()
		},
		_meta: APP_ONLY_META
	},
	async ({ action, path }) => {
		if (action === "pick") {
			const picked = await pickFolderDialog();
			if (!picked.ok || picked.cancelled || !picked.path) {
				return jsonResult({ ok: picked.ok, cancelled: picked.cancelled, error: picked.error, config });
			}
			userManuallySwitched = true;
			saveConfig({ activeWorkspace: picked.path });
			devproc.startAgentWatcher(picked.path);
			return jsonResult({ ok: true, path: picked.path, config });
		}
		if (action === "remove" && path) {
			const nextRecent = config.recentWorkspaces.filter((p) => p !== path);
			const nextActive = config.activeWorkspace === path ? (nextRecent[0] || "") : config.activeWorkspace;
			saveConfig({ recentWorkspaces: nextRecent, activeWorkspace: nextActive });
			return jsonResult({ ok: true, config });
		}
		const target = String(path || "").trim();
		if (!target || !existsSync(target)) {
			return jsonResult({ ok: false, error: `目录不存在: ${target}`, config });
		}
		userManuallySwitched = true;
		saveConfig({ activeWorkspace: target });
		devproc.startAgentWatcher(target);
		return jsonResult({ ok: true, path: target, config });
	}
);

server.registerTool(
	"wb_list",
	{
		title: "列出目录文件",
		inputSchema: { root: z.string().optional(), rel: z.string().optional().default("") },
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await listDir(auth.root, rel, { hideNoise: config.hideNoise, showSize: config.showSize }));
	}
);

server.registerTool(
	"wb_files_flat",
	{
		title: "扁平文件索引 (Ctrl+P)",
		inputSchema: { root: z.string().optional() },
		_meta: APP_ONLY_META
	},
	async ({ root }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error, files: [] });
		return jsonResult(await listFilesFlat(auth.root, { hideNoise: config.hideNoise }));
	}
);

server.registerTool(
	"wb_stat",
	{
		title: "轻量检查文件版本",
		inputSchema: { root: z.string().optional(), rel: z.string() },
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await statFile(auth.root, rel));
	}
);

server.registerTool(
	"wb_peek",
	{
		title: "读取文件预览",
		inputSchema: {
			root: z.string().optional(),
			rel: z.string(),
			offset: z.number().optional(),
			limit: z.number().optional(),
			forEdit: z.boolean().optional()
		},
		_meta: APP_ONLY_META
	},
	async ({ root, rel, offset, limit, forEdit }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await peekFile(auth.root, rel, { offset, limit: limit ?? config.peekLines, forEdit }));
	}
);

server.registerTool(
	"wb_write",
	{
		title: "保存文件修改",
		inputSchema: {
			root: z.string().optional(),
			rel: z.string(),
			content: z.string(),
			expectedVersion: z.string().min(1),
			eol: z.enum(["\n", "\r\n"]).optional(),
			trailingNewline: z.boolean().optional()
		},
		_meta: APP_ONLY_META
	},
	async ({ root, rel, content, expectedVersion, eol, trailingNewline }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await writeWorkspaceFile(auth.root, rel, content, { expectedVersion, eol, trailingNewline }));
	}
);

server.registerTool(
	"wb_create",
	{
		title: "新建文件或文件夹",
		inputSchema: {
			root: z.string().optional(),
			rel: z.string().min(1),
			kind: z.enum(["file", "directory"]).default("file")
		},
		_meta: APP_ONLY_META
	},
	async ({ root, rel, kind }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await createWorkspaceEntry(auth.root, rel, kind));
	}
);

server.registerTool(
	"wb_rename",
	{
		title: "重命名文件或文件夹",
		inputSchema: {
			root: z.string().optional(),
			oldRel: z.string().min(1),
			newRel: z.string().min(1)
		},
		_meta: APP_ONLY_META
	},
	async ({ root, oldRel, newRel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await renameWorkspaceEntry(auth.root, oldRel, newRel));
	}
);

server.registerTool(
	"wb_delete",
	{
		title: "删除文件或文件夹",
		inputSchema: {
			root: z.string().optional(),
			rel: z.string().min(1)
		},
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await deleteWorkspaceEntry(auth.root, rel));
	}
);

server.registerTool(
	"wb_search",
	{
		title: "搜索工作区内容",
		inputSchema: { root: z.string().optional(), query: z.string() },
		_meta: APP_ONLY_META
	},
	async ({ root, query }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error, hits: [] });
		return jsonResult(await searchContent(auth.root, query));
	}
);

server.registerTool(
	"wb_tree",
	{
		title: "生成目录树",
		inputSchema: { root: z.string().optional(), rel: z.string().optional().default(""), depth: z.number().optional().default(3) },
		_meta: APP_ONLY_META
	},
	async ({ root, rel, depth }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await buildTree(auth.root, rel, { depth, hideNoise: config.hideNoise }));
	}
);

server.registerTool(
	"wb_git",
	{
		title: "查询 Git 状态",
		inputSchema: { root: z.string().optional(), rel: z.string().optional().default("") },
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await getGitInfo(auth.root, rel));
	}
);

server.registerTool(
	"wb_git_changes",
	{
		title: "列出 Git 变更文件",
		inputSchema: { root: z.string().optional() },
		_meta: APP_ONLY_META
	},
	async ({ root }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error, files: [] });
		return jsonResult(await getGitChanges(auth.root));
	}
);

server.registerTool(
	"wb_git_diff",
	{
		title: "获取文件 Git Diff",
		inputSchema: { root: z.string().optional(), rel: z.string() },
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error, diff: "" });
		return jsonResult(await getGitDiff(auth.root, rel));
	}
);

server.registerTool(
	"wb_native_reveal",
	{
		title: "在资源管理器中显示",
		inputSchema: { root: z.string().optional(), rel: z.string().optional().default("") },
		_meta: APP_ONLY_META
	},
	async ({ root, rel }) => {
		const auth = resolveAuthorizedRoot(root);
		if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
		return jsonResult(await revealPath(auth.root, rel));
	}
);

server.registerTool(
	"wb_exec",
	{
		title: "内置终端执行与轮询",
		inputSchema: {
			action: z.enum(["start", "poll", "kill", "list"]).default("start"),
			id: z.number().optional(),
			since: z.number().optional(),
			root: z.string().optional(),
			cmd: z.string().optional(),
			shell: z.enum(["powershell", "cmd"]).optional().default("powershell")
		},
		_meta: APP_ONLY_META
	},
	async (args) => {
		if (args.action === "start") {
			const auth = resolveAuthorizedRoot(args.root);
			if ("error" in auth) return jsonResult({ ok: false, error: auth.error });
			return jsonResult(execTerminal({ ...args, root: auth.root }));
		}
		return jsonResult(execTerminal(args));
	}
);

server.registerTool(
	"wb_config",
	{
		title: "读写工作台配置",
		inputSchema: { patch: ConfigPatchSchema.optional() },
		_meta: APP_ONLY_META
	},
	async ({ patch }) => {
		if (patch && Object.keys(patch).length > 0) {
			saveConfig(patch);
			if (patch.devprocProject || patch.activeWorkspace) {
				devproc.startAgentWatcher(patch.devprocProject || patch.activeWorkspace);
			}
		}
		return jsonResult({ ok: true, config });
	}
);

server.registerTool(
	"dp_status",
	{
		title: "获取开发进程与改动状态快照",
		inputSchema: { force: z.boolean().optional().default(false) },
		_meta: APP_ONLY_META
	},
	async ({ force }) => jsonResult({ ok: true, ...(await devproc.sampleOnce(Boolean(force))) })
);

server.registerTool(
	"dp_stop",
	{
		title: "停止开发进程",
		inputSchema: { pid: z.number().optional() },
		_meta: APP_ONLY_META
	},
	async ({ pid }) => jsonResult(await devproc.stopProc(pid))
);

server.registerTool(
	"dp_open",
	{
		title: "打开开发服务地址或产物目录",
		inputSchema: { target: z.string(), project: z.string().optional() },
		_meta: APP_ONLY_META
	},
	async ({ target, project }) => jsonResult(await devproc.openTarget(target, project))
);

server.registerTool(
	"dp_wechat",
	{
		title: "用微信开发者工具打开项目",
		inputSchema: { target: z.string().optional(), project: z.string().optional() },
		_meta: APP_ONLY_META
	},
	async ({ target, project }) => jsonResult(await devproc.openWechatDevtools(target, project))
);

/* ==================== Graceful Cleanup & Start ==================== */
const cleanup = () => {
	killAllTerminals();
	devproc.stopAgentWatcher();
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });

const transport = new StdioServerTransport();
await server.connect(transport);
