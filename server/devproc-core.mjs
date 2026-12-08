/**
 * devproc-core.mjs (v1.2) — Hardened dev server monitor & WeChat DevTools launcher
 * Fixes Codex P0 findings:
 *  - No cmd /c start or shell:true command interpretation risk
 *  - Verifies PID membership in current snapshot + reports real taskkill status
 *  - Per-project snapshot keying & safe watcher switching
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, existsSync, watch, readdirSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import net from "node:net";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLED_DEVCTL = join(HERE, "devctl.mjs");
const PROBE_TTL = 60 * 1000;
const AGENT_QUIET_MS = 2500;
const AGENT_HOLD_MS = 3 * 60 * 1000;
const AGENT_MANUAL_MS = 5 * 60 * 1000;
const IGNORE_PATH = /(^|\/)(node_modules|\.git|dist|\.cache|unpackage|tmp)(\/|$)/i;

const WECHAT_CLI_CANDIDATES = [
	"C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat",
	"C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat",
	"C:\\Program Files (x86)\\Tencent\\微信开发者工具\\cli.bat",
	"C:\\Program Files\\Tencent\\微信开发者工具\\cli.bat"
];

export function createDevprocManager(getConfig) {
	const probeCache = new Map();
	const state = {
		snapshot: null,
		snapshotAt: 0,
		snapshotProject: "",
		inFlight: null,
		detectedProject: "",
		wechatCliCache: ""
	};

	const agent = {
		state: "idle",
		note: "",
		files: [],
		changed: 0,
		at: 0,
		burst: false,
		watcher: null,
		watchedRoot: "",
		quietTimer: null,
		holdTimer: null
	};

	const projectOf = () => {
		const cfg = getConfig();
		return cfg.devprocProject || cfg.activeWorkspace || state.detectedProject || "";
	};

	const agentPublic = () => ({
		state: agent.state,
		note: agent.note,
		files: agent.files.slice(0, 6),
		changed: agent.changed,
		at: agent.at
	});

	const clearAgentTimer = (key) => {
		if (!agent[key]) return;
		clearTimeout(agent[key]);
		agent[key] = null;
	};

	const scheduleAgentHold = () => {
		clearAgentTimer("holdTimer");
		agent.holdTimer = setTimeout(() => {
			agent.holdTimer = null;
			agent.state = "idle";
			agent.note = "";
			agent.files = [];
			agent.changed = 0;
			agent.at = Date.now();
		}, AGENT_HOLD_MS);
		if (agent.holdTimer.unref) agent.holdTimer.unref();
	};

	const markEditing = (rel) => {
		if (!agent.burst) {
			agent.burst = true;
			agent.changed = 0;
			agent.files = [];
		}
		agent.changed += 1;
		if (rel && !agent.files.includes(rel)) agent.files = [rel, ...agent.files].slice(0, 6);
		agent.state = "editing";
		agent.note = "";
		agent.at = Date.now();
		clearAgentTimer("holdTimer");
		clearAgentTimer("quietTimer");
		agent.quietTimer = setTimeout(() => {
			agent.quietTimer = null;
			agent.state = "done";
			agent.burst = false;
			agent.at = Date.now();
			scheduleAgentHold();
		}, AGENT_QUIET_MS);
		if (agent.quietTimer.unref) agent.quietTimer.unref();
	};

	const stopAgentWatcher = () => {
		if (agent.watcher) {
			try {
				agent.watcher.close();
			} catch {}
			agent.watcher = null;
		}
		agent.watchedRoot = "";
	};

	const startAgentWatcher = (overrideRoot) => {
		const project = overrideRoot || projectOf();
		if (!project || !existsSync(project)) return;
		const root = existsSync(join(project, "src")) ? join(project, "src") : project;
		if (agent.watcher && agent.watchedRoot === root) return;
		stopAgentWatcher();
		try {
			const watcher = watch(root, { recursive: true }, (_event, filename) => {
				const rel = String(filename || "").replace(/\\/g, "/");
				if (!rel || IGNORE_PATH.test(rel)) return;
				const fullRel = root.endsWith("src") || root.endsWith("src\\") || root.endsWith("src/") ? `src/${rel}` : rel;
				markEditing(fullRel);
			});
			watcher.on("error", () => stopAgentWatcher());
			if (watcher.unref) watcher.unref();
			agent.watcher = watcher;
			agent.watchedRoot = root;
		} catch {
			agent.watcher = null;
		}
	};

	const setAgent = (patch) => {
		const next = String((patch && patch.state) || "").toLowerCase();
		const note = patch && typeof patch.note === "string" ? patch.note : null;
		const files = Array.isArray(patch && patch.files) ? patch.files.filter((f) => typeof f === "string").slice(0, 6) : null;
		const autoDone = () => {
			agent.quietTimer = null;
			agent.state = "done";
			agent.burst = false;
			agent.at = Date.now();
			scheduleAgentHold();
		};
		if (next === "editing") {
			clearAgentTimer("quietTimer");
			clearAgentTimer("holdTimer");
			agent.state = "editing";
			agent.burst = true;
			if (note !== null) agent.note = note;
			if (files) agent.files = files;
			agent.at = Date.now();
			agent.quietTimer = setTimeout(autoDone, AGENT_MANUAL_MS);
			if (agent.quietTimer.unref) agent.quietTimer.unref();
			return agentPublic();
		}
		if (next === "done") {
			clearAgentTimer("quietTimer");
			agent.state = "done";
			agent.burst = false;
			if (note !== null) agent.note = note;
			if (files) agent.files = files;
			agent.at = Date.now();
			scheduleAgentHold();
			return agentPublic();
		}
		clearAgentTimer("quietTimer");
		clearAgentTimer("holdTimer");
		agent.state = "idle";
		agent.burst = false;
		agent.note = "";
		agent.files = [];
		agent.changed = 0;
		agent.at = Date.now();
		return agentPublic();
	};

	const httpOk = (url) =>
		new Promise((resolve) => {
			let settled = false;
			const done = (ok) => {
				if (settled) return;
				settled = true;
				resolve(ok);
			};
			const req = http.get(url, { timeout: 1200 }, (res) => {
				res.resume();
				done(Boolean(res.statusCode) && res.statusCode < 400);
			});
			req.on("timeout", () => {
				req.destroy();
				done(false);
			});
			req.on("error", () => done(false));
		});

	const probePort = async (port, fallback) => {
		const cached = probeCache.get(port);
		if (cached && Date.now() - cached.at < PROBE_TTL) return cached.url;
		const base = "http://127.0.0.1:" + port;
		for (const url of [base + "/", base + "/index.html"]) {
			if (await httpOk(url)) {
				probeCache.set(port, { url, at: Date.now() });
				return url;
			}
		}
		const url = fallback || base + "/";
		probeCache.set(port, { url, at: Date.now() });
		return url;
	};

	const parseJsonTail = (out) => {
		const start = out.indexOf("{");
		if (start < 0) return null;
		try {
			return JSON.parse(out.slice(start));
		} catch {
			return null;
		}
	};

	const runDevctl = async (project, args) => {
		const argv = [BUNDLED_DEVCTL, ...args];
		if (project && existsSync(project)) argv.push("--project", project);
		const { stdout } = await execFileAsync(process.execPath, argv, {
			cwd: project && existsSync(project) ? project : HERE,
			windowsHide: true,
			timeout: 25000,
			maxBuffer: 4 * 1024 * 1024
		});
		return stdout || "";
	};

	const sampleOnce = async (forceFresh = false) => {
		const requestedProject = projectOf();
		if (
			!forceFresh &&
			state.snapshot &&
			state.snapshotProject === requestedProject &&
			Date.now() - state.snapshotAt < 1800
		) {
			return { ...state.snapshot, agent: agentPublic() };
		}
		if (state.inFlight && state.snapshotProject === requestedProject) return state.inFlight;

		state.inFlight = (async () => {
			const cfg = getConfig();
			let snap;
			try {
				const out = await runDevctl(requestedProject, ["status", "--json"]);
				snap = parseJsonTail(out) || { project: requestedProject, running: false, procs: [] };
			} catch (err) {
				snap = { project: requestedProject, running: false, procs: [], error: String((err && err.message) || err) };
			}
			// Only update watcher if project hasn't switched mid-flight
			if (projectOf() === requestedProject) {
				const detected = snap && typeof snap.project === "string" ? snap.project : "";
				if (detected && state.detectedProject !== detected) state.detectedProject = detected;
				startAgentWatcher(requestedProject || detected);
				snap.project = detected || requestedProject;
			}

			let procs = Array.isArray(snap.procs) ? snap.procs : [];
			// Concurrent HTTP probes instead of serial
			if (cfg.probeUrls !== false && procs.length > 0) {
				await Promise.all(
					procs.map(async (proc) => {
						if (!proc.port) return;
						proc.url = await probePort(proc.port, proc.url);
					})
				);
			}
			snap.procs = procs;
			snap.running = procs.length > 0;
			snap.agent = agentPublic();
			snap.checkedAt = new Date().toISOString();
			state.snapshot = snap;
			state.snapshotAt = Date.now();
			state.snapshotProject = requestedProject;
			return snap;
		})();
		try {
			return await state.inFlight;
		} finally {
			state.inFlight = null;
		}
	};

	const killTree = async (pid) => {
		const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
		try {
			await execFileAsync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 8000 });
			return { ok: true };
		} catch (err) {
			return { ok: false, error: String(err?.stderr || err?.message || err).trim() };
		}
	};

	const stopProc = async (pid) => {
		const snap = await sampleOnce(true);
		const knownPids = new Set((snap.procs || []).map((p) => p.pid));
		if (pid) {
			if (!knownPids.has(pid)) {
				return { ok: false, error: `PID ${pid} 不在当前受管开发进程列表中，已拒绝终止`, status: snap };
			}
			const res = await killTree(pid);
			state.snapshotAt = 0;
			return { ok: res.ok, error: res.error, stopped: res.ok ? [pid] : [], status: await sampleOnce(true) };
		}
		const stopped = [];
		const errors = [];
		for (const p of snap.procs || []) {
			// Only batch-stop processes tied to the current project
			if (!p.project) continue;
			const res = await killTree(p.pid);
			if (res.ok) stopped.push(p.pid);
			else errors.push(`${p.pid}: ${res.error}`);
		}
		state.snapshotAt = 0;
		return { ok: errors.length === 0, error: errors.join("; "), stopped, status: await sampleOnce(true) };
	};

	const launch = (cmd, args, options) =>
		new Promise((resolve) => {
			let child;
			try {
				child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false, ...(options || {}) });
			} catch {
				resolve(false);
				return;
			}
			let done = false;
			const finish = (ok) => {
				if (done) return;
				done = true;
				resolve(ok);
			};
			child.on("error", () => finish(false));
			child.unref();
			setTimeout(() => finish(true), 400);
		});

	const openTarget = async (target, projectOverride) => {
		const t = String(target || "").trim();
		if (!t) return { ok: false, error: "empty target" };
		if (/^https?:\/\//i.test(t)) {
			// Safe URL parsing — no cmd /c shell interpretation!
			let parsed;
			try {
				parsed = new URL(t);
			} catch {
				return { ok: false, error: "invalid-url" };
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return { ok: false, error: "unsupported-protocol" };
			}
			const rundll = join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe");
			const ok = await launch(rundll, ["url.dll,FileProtocolHandler", parsed.href]);
			return ok ? { ok: true, kind: "url", opened: parsed.href } : { ok: false, error: "无法打开浏览器" };
		}
		const base = projectOverride || projectOf();
		const abs = isAbsolute(t) ? t : base ? join(base, t) : t;
		if (!existsSync(abs)) return { ok: false, error: `目录不存在: ${abs}` };
		const explorer = join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
		const ok = await launch(explorer, [abs.replace(/\//g, "\\")]);
		return ok ? { ok: true, kind: "dir", opened: abs } : { ok: false, error: "无法打开目录" };
	};

	/* ---------------- 微信开发者工具联动 (No shell:true!) ---------------- */
	const registryWechatDirs = async () => {
		const roots = [
			"HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
			"HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
			"HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
		];
		const script = [
			`$roots=@(${roots.map((r) => `'${r}'`).join(",")});`,
			"$out=@();",
			"foreach($r in $roots){ Get-ChildItem $r -ErrorAction SilentlyContinue | ForEach-Object {",
			"$i=Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue;",
			"if($i.DisplayName -match '微信开发者工具|WeChat DevTools|wechatdevtools'){",
			"$out += [pscustomobject]@{ loc=$i.InstallLocation; icon=$i.DisplayIcon; uninstall=$i.UninstallString } } } };",
			"$json = if($out.Count -eq 0){ '[]' } else { $out | ConvertTo-Json -Compress };",
			"[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))"
		].join(" ");
		const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		let text = "";
		try {
			const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
				windowsHide: true,
				timeout: 20000,
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8"
			});
			text = String(stdout || "");
		} catch (err) {
			text = String((err && err.stdout) || "");
		}
		let entries = [];
		try {
			const base64 = String(text || "").trim().replace(/\s+/g, "");
			const json = base64 ? Buffer.from(base64, "base64").toString("utf8") : "[]";
			const parsed = JSON.parse(json || "[]");
			entries = Array.isArray(parsed) ? parsed : [parsed];
		} catch {
			return [];
		}
		const dirs = [];
		for (const entry of entries) {
			for (const value of [entry && entry.loc, entry && entry.icon, entry && entry.uninstall]) {
				const raw = String(value || "").replace(/,\s*-?\d+$/, "").trim().replace(/^"(.*)"$/, "$1");
				if (!/^[A-Za-z]:[\\/]/.test(raw)) continue;
				dirs.push(/\.exe$/i.test(raw) ? dirname(raw) : raw);
			}
		}
		return [...new Set(dirs)];
	};

	const findWechatCli = async () => {
		const cfg = getConfig();
		if (cfg.wechatCli && existsSync(cfg.wechatCli)) return cfg.wechatCli;
		if (state.wechatCliCache && existsSync(state.wechatCliCache)) return state.wechatCliCache;
		for (const dir of await registryWechatDirs()) {
			const candidate = join(dir, "cli.bat");
			if (existsSync(candidate)) {
				state.wechatCliCache = candidate;
				return candidate;
			}
		}
		for (const candidate of WECHAT_CLI_CANDIDATES) {
			if (existsSync(candidate)) {
				state.wechatCliCache = candidate;
				return candidate;
			}
		}
		return null;
	};

	const readSmall = (file) => {
		try {
			return readFileSync(file, "utf8").trim();
		} catch {
			return "";
		}
	};

	const wechatStateDir = () => {
		const root = join(process.env.LOCALAPPDATA || "", "微信开发者工具", "User Data");
		let fallback = null;
		try {
			for (const entry of readdirSync(root)) {
				const dir = join(root, entry, "Default");
				if (!existsSync(dir)) continue;
				if (readSmall(join(dir, ".ide-status")) === "On" && Number(readSmall(join(dir, ".ide"))) > 0) return dir;
				if (!fallback) fallback = dir;
			}
		} catch {}
		return fallback;
	};

	const wechatIdePort = () => {
		const dir = wechatStateDir();
		if (!dir) return 0;
		if (readSmall(join(dir, ".ide-status")) !== "On") return 0;
		const port = Number(readSmall(join(dir, ".ide")));
		return Number.isFinite(port) && port > 0 ? port : 0;
	};

	const tcpAlive = (port) =>
		new Promise((resolve) => {
			if (!port) return resolve(false);
			const socket = net.connect({ host: "127.0.0.1", port, timeout: 400 });
			const done = (ok) => {
				socket.destroy();
				resolve(ok);
			};
			socket.on("connect", () => done(true));
			socket.on("timeout", () => done(false));
			socket.on("error", () => done(false));
		});

	const isWechatRunning = async () => {
		try {
			const tasklist = join(process.env.SystemRoot || "C:\\Windows", "System32", "tasklist.exe");
			const { stdout } = await execFileAsync(tasklist, ["/fi", "imagename eq wechatdevtools.exe", "/nh"], { windowsHide: true });
			return /wechatdevtools/i.test(String(stdout || ""));
		} catch {
			return false;
		}
	};

	const wechatRestOpen = (port, projectPath, timeoutMs = 1500) =>
		new Promise((resolve) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port,
					path: `/open?projectpath=${encodeURIComponent(projectPath)}`,
					method: "GET",
					timeout: timeoutMs
				},
				(res) => {
					res.resume();
					resolve(res.statusCode === 200);
				}
			);
			req.on("timeout", () => {
				req.destroy();
				resolve(false);
			});
			req.on("error", () => resolve(false));
			req.end();
		});

	const runWechatCli = (cli, args, cwd, timeoutMs = 25000) =>
		new Promise((resolve) => {
			const dir = dirname(cli);
			const nodeExe = join(dir, "node.exe");
			const cliJs = join(dir, "cli.js");
			if (!existsSync(nodeExe) || !existsSync(cliJs)) {
				return resolve({ ok: false, output: "微信开发者工具目录缺少 node.exe / cli.js，请检查安装路径" });
			}
			let child;
			try {
				child = spawn(nodeExe, [cliJs, ...args], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
			} catch (err) {
				return resolve({ ok: false, output: String((err && err.message) || err) });
			}
			let output = "";
			let done = false;
			const push = (chunk) => {
				output = (output + String(chunk)).slice(-8000);
			};
			child.stdout?.on("data", push);
			child.stderr?.on("data", push);
			try {
				child.stdin.write("y\n");
			} catch {}
			const finish = (payload) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve({ ...payload, output });
			};
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {}
				finish({ ok: false, timedOut: true });
			}, timeoutMs);
			child.on("error", () => finish({ ok: false, error: "spawn failed" }));
			child.on("close", (code) => finish({ ok: code === 0, code }));
		});

	const openWechatDevtools = async (target, projectOverride) => {
		const cli = await findWechatCli();
		if (!cli) return { ok: false, error: "没找到微信开发者工具 cli.bat，可在设置里填写路径" };
		let projectDir = projectOverride || projectOf();
		if (!projectDir) {
			await sampleOnce(true).catch(() => null);
			projectDir = projectOf();
		}
		if (!projectDir) {
			return { ok: false, error: "还没定位到项目：请先选择工作区或启动 dev 进程" };
		}
		const cliCwd = existsSync(projectDir) ? projectDir : HERE;
		const abs = target ? (isAbsolute(target) ? target : join(projectDir, target)) : "";
		let used = abs;
		let fallback = false;
		if (!used || !existsSync(used)) {
			const guess = join(projectDir, "dist", "dev", "mp-weixin");
			used = existsSync(guess) ? guess : projectDir;
			fallback = Boolean(abs);
		}
		const running = (await isWechatRunning()) || (await tcpAlive(wechatIdePort()));
		let started = false;
		if (!running) {
			const exe = cli.replace(/cli\.bat$/i, "微信开发者工具.exe");
			if (existsSync(exe)) started = await launch(exe, [], { cwd: cliCwd });
			if (started) {
				for (let i = 0; i < 40 && !(await tcpAlive(wechatIdePort())); i += 1) {
					await new Promise((r) => setTimeout(r, 500));
				}
			}
		}
		const port = wechatIdePort();
		if (port && (await wechatRestOpen(port, used))) {
			return { ok: true, cli, project: used, fallback, started, method: "rest" };
		}
		const result = await runWechatCli(cli, ["open", "--project", used], cliCwd);
		if (result.ok) return { ok: true, cli, project: used, fallback, started, method: "cli" };
		const disabled = /service port disabled|wait IDE port timeout|服务端口已关闭/i.test(result.output || "");
		return {
			ok: false,
			cli,
			project: used,
			fallback,
			started,
			needsServicePort: disabled,
			hint: disabled
				? "服务端口没开：微信开发者工具 → 设置 → 安全设置 → 服务端口 → 开启（只需开一次）"
				: "命令行没能切到当前项目，先把「服务端口」打开再试",
			output: result.output
		};
	};

	const getCachedSnapshot = () => {
		if (state.snapshot) return { ...state.snapshot, agent: agentPublic() };
		return { project: projectOf(), running: false, procs: [], agent: agentPublic() };
	};

	return {
		sampleOnce,
		getCachedSnapshot,
		stopProc,
		openTarget,
		openWechatDevtools,
		setAgent,
		getAgent: agentPublic,
		startAgentWatcher,
		stopAgentWatcher
	};
}
