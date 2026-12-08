/**
 * workbench-core.mjs (v1.2) — Hardened workspace file/git/terminal core
 * Fixes Codex P0 findings:
 *  - Realpath symlink/junction jail + Windows UNC/device/ADS guards
 *  - No truncated overwrite (returns hasMore, eol, trailingNewline, version)
 *  - Atomic write + strict version (mtimeMs:size) conflict check
 *  - Large-file short-read fix (uses fh.stat() + Buffer.alloc + bytesRead)
 *  - Lightweight statFile() for auto-reload without re-reading file body
 *  - Flat file index for Ctrl+P Quick Open + Git changes/diff for Cursor review
 *  - Monotonic terminal log cursor + active session cap & cleanup
 */
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const DEFAULT_IGNORED = [
	".git",
	"node_modules",
	"__pycache__",
	".venv",
	"venv",
	".pytest_cache",
	".ruff_cache",
	".mypy_cache",
	"dist",
	"build",
	".next",
	".nuxt",
	"coverage",
	".idea",
	"target"
];

const SMALL_FILE_MAX = 4194304; // 4 MB
const PAGE_SCAN_CHUNK = 262144;
const MAX_PAGE_BYTES = 524288; // 512 KB cap per preview page
const TREE_MAX_DEPTH = 10;
const TREE_MAX_ENTRIES = 5000;
const FLAT_MAX_FILES = 3000;
const SEARCH_MAX_HITS = 100;
const SEARCH_MAX_FILES = 4000;
const SEARCH_MAX_FILE_BYTES = 1048576;
const SEARCH_MAX_PER_FILE = 3;
const SEARCH_SNIPPET_BEFORE = 40;
const SEARCH_SNIPPET_AFTER = 80;
const SEARCH_SNIPPET_MAX = 400;
const SEARCH_ALWAYS_IGNORED = new Set(DEFAULT_IGNORED);

function isUnsafeWinPath(p) {
	if (!p || typeof p !== "string") return true;
	if (/^\\\\[?.]\\/.test(p)) return true; // Windows device path
	if (p.includes("\0")) return true;
	return false;
}

/** Validate relative path segments and verify resolved realpath stays inside realRoot */
export async function resolveRelSafe(root, rel = "", opts = {}) {
	const cleanRoot = String(root ?? "").trim();
	if (!cleanRoot || isUnsafeWinPath(cleanRoot) || !isAbsolute(cleanRoot)) {
		return { error: "invalid-root" };
	}
	const cleanRel = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
	if (cleanRel !== "") {
		const segs = cleanRel.split("/");
		if (segs.some((s) => s === "" || s === "." || s === ".." || s.includes(":") || s.includes("\0"))) {
			return { error: "bad-rel" };
		}
	}

	let realRoot;
	try {
		realRoot = await realpath(cleanRoot);
	} catch {
		return { error: "root-not-found" };
	}

	const candidate = cleanRel === "" ? realRoot : resolve(realRoot, ...cleanRel.split("/"));
	const normRoot = realRoot.toLowerCase();
	const checkInside = (targetPath) => {
		const normTarget = targetPath.toLowerCase();
		return normTarget === normRoot || normTarget.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep);
	};

	if (!checkInside(candidate)) return { error: "path-escape" };

	if (cleanRel !== "") {
		try {
			const realTarget = await realpath(candidate);
			if (!checkInside(realTarget)) return { error: "symlink-escape" };
			return { abs: realTarget, rel: cleanRel, realRoot };
		} catch (err) {
			if (opts.allowNonExistent) {
				// Walk up to the nearest existing ancestor and ensure it stays inside realRoot
				let probe = dirname(candidate);
				const tail = [basename(candidate)];
				while (probe && probe !== dirname(probe) && !existsSync(probe)) {
					tail.unshift(basename(probe));
					probe = dirname(probe);
				}
				try {
					const realAncestor = await realpath(probe);
					if (!checkInside(realAncestor)) return { error: "symlink-escape" };
					return { abs: join(realAncestor, ...tail), rel: cleanRel, realRoot };
				} catch {
					return { error: "parent-not-found" };
				}
			}
			return { error: err?.code === "ENOENT" ? "not-found" : String(err?.message || err) };
		}
	}

	return { abs: realRoot, rel: "", realRoot };
}

export function versionOf(info) {
	return `${Math.floor(info.mtimeMs)}:${info.size}`;
}

export async function listDir(root, rel = "", opts = {}) {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	const ignore = opts.hideNoise === false ? [] : (opts.ignore ?? DEFAULT_IGNORED);
	const max = Math.min(2000, Math.max(1, opts.max ?? 400));
	const needSize = opts.showSize !== false;
	try {
		const dirents = await readdir(resolved.abs, { withFileTypes: true });
		const filtered = [];
		for (const d of dirents) {
			if (d.name === ".DS_Store") continue;
			if (d.isDirectory() && ignore.includes(d.name)) continue;
			filtered.push({
				name: d.name,
				type: d.isDirectory() ? "directory" : "file",
				path: join(resolved.abs, d.name),
				rel: resolved.rel === "" ? d.name : `${resolved.rel}/${d.name}`,
				size: null
			});
		}
		filtered.sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name)));
		const truncated = filtered.length > max;
		const entries = truncated ? filtered.slice(0, max) : filtered;
		if (needSize) {
			await Promise.all(
				entries.map(async (e) => {
					if (e.type !== "file") return;
					try {
						e.size = (await stat(e.path)).size;
					} catch {}
				})
			);
		}
		return { ok: true, path: resolved.abs, rel: resolved.rel, entries, truncated };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Fast flat file list for Ctrl+P Quick Open */
export async function listFilesFlat(root, opts = {}) {
	const resolved = await resolveRelSafe(root, "");
	if ("error" in resolved) return { ok: false, error: resolved.error, files: [] };
	const ignore = new Set(opts.hideNoise === false ? [] : DEFAULT_IGNORED);
	const maxFiles = Math.min(FLAT_MAX_FILES, Math.max(100, opts.maxFiles ?? FLAT_MAX_FILES));
	const files = [];
	let truncated = false;

	const walk = async (curAbs, curRel, depth) => {
		if (truncated || depth > 12) return;
		let dirents;
		try {
			dirents = await readdir(curAbs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const d of dirents) {
			if (files.length >= maxFiles) {
				truncated = true;
				return;
			}
			if (d.name === ".DS_Store") continue;
			const childRel = curRel ? `${curRel}/${d.name}` : d.name;
			if (d.isDirectory()) {
				if (ignore.has(d.name)) continue;
				await walk(join(curAbs, d.name), childRel, depth + 1);
			} else if (d.isFile()) {
				files.push({ name: d.name, rel: childRel });
			}
		}
	};

	await walk(resolved.abs, "", 0);
	return { ok: true, files, truncated };
}

async function sniffBinaryHandle(fh, size) {
	const len = Math.min(8192, size);
	if (len <= 0) return false;
	const probe = Buffer.alloc(len);
	const { bytesRead } = await fh.read(probe, 0, len, 0);
	return probe.subarray(0, bytesRead).includes(0);
}

/** Lightweight metadata check for auto-reload (no file body read!) */
export async function statFile(root, rel) {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	try {
		const info = await stat(resolved.abs);
		return { ok: true, size: info.size, mtimeMs: info.mtimeMs, version: versionOf(info) };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function peekFile(root, rel, opts = {}) {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	const fh = await open(resolved.abs, "r").catch((e) => ({ err: e }));
	if (fh.err) return { ok: false, error: String(fh.err.message || fh.err) };

	try {
		const info = await fh.stat();
		const size = info.size;
		const version = versionOf(info);
		if (await sniffBinaryHandle(fh, size)) {
			return {
				ok: true,
				binary: true,
				size,
				mtimeMs: info.mtimeMs,
				version,
				absPath: resolved.abs,
				lineCount: null,
				startLine: 0,
				content: "",
				hasMore: false,
				eol: "\n",
				trailingNewline: false
			};
		}

		const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
		const limit = Math.min(20000, Math.max(1, Math.floor(Number(opts.limit) || 4000)));

		if (size <= SMALL_FILE_MAX) {
			const buf = Buffer.alloc(size);
			const { bytesRead } = await fh.read(buf, 0, size, 0);
			const raw = buf.subarray(0, bytesRead).toString("utf-8");
			const hasCrlf = raw.includes("\r\n");
			const eol = hasCrlf ? "\r\n" : "\n";
			const normalized = raw.replace(/\r\n/g, "\n");
			const trailingNewline = normalized.endsWith("\n");
			const lines = normalized.split("\n");
			if (trailingNewline) lines.pop();
			const page = lines.slice(offset, offset + limit);
			let content = page.join("\n");
			let hasMore = offset + page.length < lines.length;
			if (Buffer.byteLength(content, "utf-8") > MAX_PAGE_BYTES && !opts.forEdit) {
				content = content.slice(0, MAX_PAGE_BYTES);
				hasMore = true;
			}
			return {
				ok: true,
				binary: false,
				absPath: resolved.abs,
				size,
				mtimeMs: info.mtimeMs,
				version,
				content,
				startLine: offset,
				lineCount: lines.length,
				hasMore,
				eol,
				trailingNewline
			};
		}

		// Large file chunked scan — safe against short reads!
		const target = offset + limit;
		let pos = 0;
		let newlines = 0;
		let startByte = offset === 0 ? 0 : -1;
		let endByte = -1;
		while (pos < size && endByte === -1) {
			const want = Math.min(PAGE_SCAN_CHUNK, size - pos);
			const chunk = Buffer.alloc(want);
			const { bytesRead } = await fh.read(chunk, 0, want, pos);
			if (bytesRead <= 0) break;
			const slice = chunk.subarray(0, bytesRead);
			let idx = slice.indexOf(10);
			while (idx !== -1) {
				newlines++;
				if (newlines === offset) startByte = pos + idx + 1;
				if (newlines === target) {
					endByte = pos + idx + 1;
					break;
				}
				idx = slice.indexOf(10, idx + 1);
			}
			pos += bytesRead;
		}
		if (startByte === -1) startByte = pos;
		if (endByte === -1) endByte = pos;
		const len = Math.min(MAX_PAGE_BYTES, Math.max(0, endByte - startByte));
		const buf = Buffer.alloc(len);
		const { bytesRead } = len > 0 ? await fh.read(buf, 0, len, startByte) : { bytesRead: 0 };
		const raw = buf.subarray(0, bytesRead).toString("utf-8");
		return {
			ok: true,
			binary: false,
			absPath: resolved.abs,
			size,
			mtimeMs: info.mtimeMs,
			version,
			content: raw.replace(/\r\n/g, "\n").replace(/\n$/, ""),
			startLine: offset,
			lineCount: null,
			hasMore: startByte + bytesRead < size,
			eol: raw.includes("\r\n") ? "\r\n" : "\n",
			trailingNewline: raw.endsWith("\n")
		};
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		await fh.close();
	}
}

// Per-file write queue to serialize concurrent writes to the same file
const writeQueues = new Map();

export async function writeWorkspaceFile(root, rel, content, opts = {}) {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	if (typeof content !== "string") return { ok: false, error: "missing-content" };

	const key = resolved.abs.toLowerCase();
	const prev = writeQueues.get(key) || Promise.resolve();
	const task = prev.then(async () => {
		try {
			const info = await stat(resolved.abs);
			const currentVersion = versionOf(info);
			if (opts.expectedVersion && currentVersion !== opts.expectedVersion) {
				return { ok: false, error: "file-changed", currentVersion, currentSize: info.size };
			}
			const eol = opts.eol === "\r\n" ? "\r\n" : "\n";
			let out = content.replace(/\r\n/g, "\n");
			if (eol === "\r\n") out = out.replace(/\n/g, "\r\n");
			if (opts.trailingNewline && !out.endsWith(eol)) out += eol;

			// Atomic temp-file write + rename
			const tmpPath = `${resolved.abs}.fde-tmp-${process.pid}-${Date.now()}`;
			await writeFile(tmpPath, out, "utf-8");
			try {
				await rename(tmpPath, resolved.abs);
			} catch (renErr) {
				// Fallback on Windows if rename hits transient lock
				try {
					await writeFile(resolved.abs, out, "utf-8");
				} finally {
					await unlink(tmpPath).catch(() => {});
				}
			}
			const after = await stat(resolved.abs);
			return { ok: true, size: after.size, mtimeMs: after.mtimeMs, version: versionOf(after) };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	writeQueues.set(key, task.catch(() => {}));
	return task;
}

export async function createWorkspaceEntry(root, rel, kind = "file") {
	const cleanRel = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
	if (!cleanRel) return { ok: false, error: "empty-path" };
	const resolved = await resolveRelSafe(root, cleanRel, { allowNonExistent: true });
	if ("error" in resolved) return { ok: false, error: resolved.error };
	if (existsSync(resolved.abs)) return { ok: false, error: "already-exists" };
	try {
		if (kind === "directory") {
			await mkdir(resolved.abs, { recursive: true });
		} else {
			await mkdir(dirname(resolved.abs), { recursive: true });
			await writeFile(resolved.abs, "", { encoding: "utf-8", flag: "wx" });
		}
		return { ok: true, rel: resolved.rel, abs: resolved.abs, type: kind };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function renameWorkspaceEntry(root, oldRel, newRel) {
	const a = String(oldRel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
	const b = String(newRel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
	if (!a || !b) return { ok: false, error: "empty-path" };
	if (a === b) return { ok: true, oldRel: a, newRel: b };
	const src = await resolveRelSafe(root, a);
	if ("error" in src) return { ok: false, error: src.error };
	const dst = await resolveRelSafe(root, b, { allowNonExistent: true });
	if ("error" in dst) return { ok: false, error: dst.error };
	if (existsSync(dst.abs)) return { ok: false, error: "target-already-exists" };
	try {
		await mkdir(dirname(dst.abs), { recursive: true });
		await rename(src.abs, dst.abs);
		return { ok: true, oldRel: src.rel, newRel: dst.rel, abs: dst.abs };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function deleteWorkspaceEntry(root, rel) {
	const cleanRel = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
	if (!cleanRel) return { ok: false, error: "cannot-delete-root" };
	const resolved = await resolveRelSafe(root, cleanRel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	if (resolved.abs.toLowerCase() === resolved.realRoot.toLowerCase()) {
		return { ok: false, error: "cannot-delete-root" };
	}
	try {
		await rm(resolved.abs, { recursive: true, force: false });
		return { ok: true, rel: resolved.rel };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function buildTree(root, rel = "", opts = {}) {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	const depth = Math.min(TREE_MAX_DEPTH, Math.max(1, Math.floor(Number(opts.depth) || 3)));
	const maxEntries = Math.min(TREE_MAX_ENTRIES, Math.max(1, Math.floor(Number(opts.maxEntries) || 200)));
	const entries = [];
	const budget = { remaining: maxEntries };

	const walk = async (curAbs, curRel, remDepth) => {
		if (remDepth < 0 || budget.remaining <= 0) return;
		const res = await listDir(curAbs, "", { hideNoise: opts.hideNoise !== false, showSize: false });
		if (!res.ok) return;
		for (const e of res.entries) {
			if (budget.remaining <= 0) break;
			const childRel = curRel === "" ? e.name : `${curRel}/${e.name}`;
			entries.push({ name: e.name, type: e.type, rel: childRel });
			budget.remaining--;
			if (e.type === "directory") await walk(e.path, childRel, remDepth - 1);
		}
	};

	try {
		await walk(resolved.abs, "", depth);
		const name = basename(resolved.abs.replace(/[\\/]+$/, "")) || basename(resolved.abs);
		return { ok: true, name, entries, entryCount: entries.length, truncated: budget.remaining <= 0 };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function searchContent(root, query, opts = {}) {
	const needle = String(query ?? "").trim().toLowerCase();
	if (needle === "") return { ok: true, hits: [], scanned: 0, truncated: false };
	const resolved = await resolveRelSafe(root, "");
	if ("error" in resolved) return { ok: false, error: resolved.error, hits: [], scanned: 0, truncated: false };

	const maxHits = Math.max(1, opts.maxHits ?? SEARCH_MAX_HITS);
	const maxFiles = Math.max(1, opts.maxFiles ?? SEARCH_MAX_FILES);
	const maxFileBytes = Math.max(1, opts.maxFileBytes ?? SEARCH_MAX_FILE_BYTES);
	const maxPerFile = Math.max(1, opts.maxPerFile ?? SEARCH_MAX_PER_FILE);
	const hits = [];
	let scanned = 0;
	let truncated = false;

	const scanFile = async (abs, rel, name) => {
		if (truncated || hits.length >= maxHits) return;
		try {
			const info = await stat(abs);
			if (!info.isFile() || info.size === 0 || info.size > maxFileBytes) return;
			const buf = await readFile(abs);
			if (buf.subarray(0, Math.min(8192, buf.length)).includes(0)) return;
			const lines = buf.toString("utf-8").replace(/\r\n/g, "\n").split("\n");
			let perFile = 0;
			for (let i = 0; i < lines.length && perFile < maxPerFile; i++) {
				if (hits.length >= maxHits) {
					truncated = true;
					break;
				}
				const start = lines[i].toLowerCase().indexOf(needle);
				if (start === -1) continue;
				const end = start + needle.length;
				const winStart = Math.max(0, start - SEARCH_SNIPPET_BEFORE);
				const rawWin = lines[i].slice(winStart, end + SEARCH_SNIPPET_AFTER);
				const snippet = rawWin.length > SEARCH_SNIPPET_MAX ? rawWin.slice(0, SEARCH_SNIPPET_MAX) : rawWin;
				hits.push({
					rel,
					name,
					line: i + 1,
					text: snippet,
					start: start - winStart,
					end: Math.min(snippet.length, end - winStart)
				});
				perFile++;
			}
		} catch {}
	};

	const walk = async (abs, rel) => {
		if (truncated || scanned >= maxFiles) return;
		let dirents;
		try {
			dirents = await readdir(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const d of dirents) {
			if (truncated || scanned >= maxFiles) {
				truncated = true;
				return;
			}
			const childAbs = join(abs, d.name);
			const childRel = rel === "" ? d.name : `${rel}/${d.name}`;
			if (d.isDirectory()) {
				if (SEARCH_ALWAYS_IGNORED.has(d.name)) continue;
				await walk(childAbs, childRel);
			} else if (d.isFile()) {
				scanned++;
				await scanFile(childAbs, childRel, d.name);
			}
		}
	};

	await walk(resolved.abs, "");
	if (scanned >= maxFiles || hits.length >= maxHits) truncated = true;
	return { ok: true, hits, scanned, truncated };
}

/* ---------------- Git Info, Changes List & Unified Diff ---------------- */
function runGitCmd(root, args, timeout = 5000) {
	return new Promise((resolve) => {
		try {
			execFile("git", ["-C", root, ...args], { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
				resolve(err ? null : String(stdout))
			);
		} catch {
			resolve(null);
		}
	});
}

export async function getGitInfo(root, rel = "") {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	try {
		const inside = (await runGitCmd(resolved.realRoot, ["rev-parse", "--is-inside-work-tree"]))?.trim();
		if (inside !== "true") return { ok: true, git: false };
		const branch = (await runGitCmd(resolved.realRoot, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() ?? "";
		const logArgs = ["log", "-1", "--format=%h%x1f%an%x1f%ar%x1f%s"];
		if (resolved.rel !== "") logArgs.push("--", resolved.rel);
		const logLine = (await runGitCmd(resolved.realRoot, logArgs))?.trim();
		let commit = null;
		if (logLine) {
			const f = logLine.split("\u001f");
			if (f.length >= 4) commit = { hash: f[0], author: f[1], when: f[2], subject: f[3] };
		}
		const stArgs = ["status", "--porcelain"];
		if (resolved.rel !== "") stArgs.push("--", resolved.rel);
		const st = (await runGitCmd(resolved.realRoot, stArgs))?.trim();
		return { ok: true, git: true, branch, commit, dirty: Boolean(st) };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function getGitChanges(root) {
	const resolved = await resolveRelSafe(root, "");
	if ("error" in resolved) return { ok: false, error: resolved.error, files: [] };
	const inside = (await runGitCmd(resolved.realRoot, ["rev-parse", "--is-inside-work-tree"]))?.trim();
	if (inside !== "true") return { ok: true, git: false, branch: "", files: [] };
	const branch = (await runGitCmd(resolved.realRoot, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() ?? "";
	const raw = await runGitCmd(resolved.realRoot, ["status", "--porcelain", "-uall"]);
	const files = [];
	for (const line of String(raw || "").split(/\r?\n/)) {
		if (line.length < 4) continue;
		const xy = line.slice(0, 2);
		let filePath = line.slice(3).trim();
		if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").pop().trim();
		filePath = filePath.replace(/^"(.*)"$/, "$1");
		const status =
			xy === "??" ? "untracked" : xy.includes("D") ? "deleted" : xy.includes("A") ? "added" : "modified";
		files.push({ rel: filePath.replace(/\\/g, "/"), xy: xy.trim() || "M", status });
	}
	return { ok: true, git: true, branch, files: files.slice(0, 200) };
}

export async function getGitDiff(root, rel) {
	const resolved = await resolveRelSafe(root, rel, { allowNonExistent: true });
	if ("error" in resolved) return { ok: false, error: resolved.error, diff: "" };
	let diff = await runGitCmd(resolved.realRoot, ["diff", "HEAD", "--unified=3", "--", resolved.rel]);
	if (!diff || !diff.trim()) {
		diff = await runGitCmd(resolved.realRoot, ["diff", "--unified=3", "--", resolved.rel]);
	}
	if (!diff || !diff.trim()) {
		// Untracked file: synthesize added diff from file content
		const peek = await peekFile(root, rel, { limit: 400 });
		if (peek.ok && !peek.binary) {
			const lines = peek.content.split("\n");
			diff = `--- /dev/null\n+++ b/${resolved.rel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => "+" + l).join("\n");
		}
	}
	const text = String(diff || "").slice(0, 200000);
	return { ok: true, rel: resolved.rel, diff: text, empty: !text.trim() };
}

export async function revealPath(root, rel = "") {
	const resolved = await resolveRelSafe(root, rel);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	return new Promise((resolve) => {
		try {
			if (process.platform === "win32") {
				execFile("explorer.exe", ["/select," + resolved.abs], { windowsHide: false }, () => resolve({ ok: true }));
			} else if (process.platform === "darwin") {
				execFile("open", ["-R", resolved.abs], () => resolve({ ok: true }));
			} else {
				execFile("xdg-open", [dirname(resolved.abs)], () => resolve({ ok: true }));
			}
		} catch (err) {
			resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	});
}

export async function pickFolderDialog() {
	if (process.platform !== "win32") return { ok: false, error: "unsupported-platform" };
	const ps = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const script = [
		"Add-Type -AssemblyName System.Windows.Forms;",
		"$f = New-Object System.Windows.Forms.FolderBrowserDialog;",
		"$f.Description = '选择 Anti-IDE 工作区目录';",
		"$f.ShowNewFolderButton = $true;",
		"$r = $f.ShowDialog();",
		"if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $f.SelectedPath) {",
		"  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($f.SelectedPath))",
		"}"
	].join(" ");
	return new Promise((resolve) => {
		execFile(ps, ["-NoProfile", "-STA", "-Command", script], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
			if (err) return resolve({ ok: false, error: err.message });
			const b64 = String(stdout || "").trim().replace(/\s+/g, "");
			if (!b64) return resolve({ ok: true, cancelled: true, path: "" });
			try {
				const selected = Buffer.from(b64, "base64").toString("utf8").trim();
				resolve({ ok: true, cancelled: false, path: selected });
			} catch (e) {
				resolve({ ok: false, error: String(e) });
			}
		});
	});
}

/* ---------------- Hardened Terminal Session Manager ---------------- */
const termSessions = new Map();
const MAX_ACTIVE_TERMS = 4;
const MAX_BUFFER_CHARS = 300000;
let termSeq = 0;

function trimTerms() {
	if (termSessions.size <= 10) return;
	for (const [k, v] of termSessions) {
		if (v.done) termSessions.delete(k);
		if (termSessions.size <= 10) break;
	}
}

export function killAllTerminals() {
	for (const rec of termSessions.values()) {
		if (!rec.done && rec.child?.pid) {
			try {
				if (process.platform === "win32") {
					execFile("taskkill", ["/PID", String(rec.child.pid), "/T", "/F"], { windowsHide: true }, () => {});
				} else {
					rec.child.kill("SIGTERM");
				}
			} catch {}
		}
	}
}

function cleanAnsi(s) {
	return s
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
		.replace(/\u001b\[[0-9;?<=>!]*[ -/]*[@-~]/g, "")
		.replace(/\u001b[@-Z\\-_]/g, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
}

export function execTerminal({ action = "start", id, since = 0, root, cmd, shell = "powershell" }) {
	if (action === "list") {
		const sessions = [...termSessions.values()].map((s) => ({
			id: s.id,
			cmd: s.cmd,
			cwd: s.cwd,
			done: s.done,
			code: s.code
		}));
		return { ok: true, sessions };
	}
	if (action === "kill") {
		const rec = termSessions.get(Number(id));
		if (!rec) return { ok: false, error: "no such session" };
		try {
			if (process.platform === "win32" && rec.child?.pid) {
				execFile("taskkill", ["/PID", String(rec.child.pid), "/T", "/F"], { windowsHide: true }, () => {});
			} else {
				rec.child?.kill();
			}
		} catch {}
		return { ok: true };
	}
	if (action === "poll") {
		const rec = termSessions.get(Number(id));
		if (!rec) return { ok: false, error: "no such session" };
		// Monotonic byte/char offset cursor: rec.baseOffset + rec.out.length == rec.totalChars
		const reqCursor = Math.max(rec.baseOffset, Math.floor(Number(since) || 0));
		const localIdx = Math.min(rec.out.length, Math.max(0, reqCursor - rec.baseOffset));
		return {
			ok: true,
			out: rec.out.slice(localIdx),
			cursor: rec.totalChars,
			dropped: Number(since) < rec.baseOffset,
			done: rec.done,
			code: rec.code,
			cmd: rec.cmd,
			cwd: rec.cwd
		};
	}

	const activeCount = [...termSessions.values()].filter((s) => !s.done).length;
	if (activeCount >= MAX_ACTIVE_TERMS) {
		return { ok: false, error: `已有 ${activeCount} 个终端进程在运行，请先停止旧进程` };
	}

	const cwd = String(root ?? "").trim();
	if (!cwd || !existsSync(cwd)) return { ok: false, error: "invalid-root" };
	const command = String(cmd ?? "").trim();
	if (!command) return { ok: false, error: "empty command" };

	const win = process.platform === "win32";
	const file = win ? (shell === "cmd" ? "cmd.exe" : "powershell.exe") : "/bin/sh";
	const args = win
		? shell === "cmd"
			? ["/d", "/s", "/c", "chcp 65001 >nul & " + command]
			: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + command]
		: ["-lc", command];

	const rec = {
		id: ++termSeq,
		out: "",
		baseOffset: 0,
		totalChars: 0,
		done: false,
		code: null,
		cmd: command,
		cwd,
		pending: ""
	};
	try {
		rec.child = spawn(file, args, {
			cwd,
			windowsHide: true,
			env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", TERM: "dumb" },
			stdio: ["ignore", "pipe", "pipe"]
		});
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}

	const decoder = new StringDecoder("utf8");
	const pushClean = (text) => {
		const cleaned = cleanAnsi(text);
		rec.out += cleaned;
		rec.totalChars += cleaned.length;
		if (rec.out.length > MAX_BUFFER_CHARS) {
			const cut = rec.out.length - Math.floor(MAX_BUFFER_CHARS * 0.65);
			rec.out = rec.out.slice(cut);
			rec.baseOffset += cut;
		}
	};
	const push = (buf) => {
		let text = rec.pending + (typeof buf === "string" ? buf : decoder.write(buf));
		rec.pending = "";
		const tail = /\u001b(?:\[[0-9;?<=>!]*[ -/]*|\][^\u0007\u001b]*)?$/.exec(text);
		if (tail) {
			rec.pending = tail[0];
			text = text.slice(0, text.length - tail[0].length);
		}
		if (text) pushClean(text);
	};

	rec.child.stdout?.on("data", push);
	rec.child.stderr?.on("data", push);
	rec.child.on("error", (err) => {
		push("\n[error] " + (err instanceof Error ? err.message : String(err)) + "\n");
		rec.done = true;
	});
	rec.child.on("close", (code) => {
		rec.done = true;
		rec.code = code;
		const rest = (rec.pending || "") + decoder.end();
		rec.pending = "";
		if (rest) pushClean(rest);
		push(`\n[exit ${code}]\n`);
	});

	termSessions.set(rec.id, rec);
	trimTerms();
	return { ok: true, id: rec.id, cmd: command, cwd };
}
