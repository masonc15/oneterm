import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.ONETERM_HOME || join(homedir(), ".oneterm");
export const LIVE_DIR = join(HOME, "live");
export const REQUEST_DIR = join(HOME, "requests");
export const ACK_DIR = join(HOME, "acks");
const STASH_FILE = join(HOME, "stash.json");
const MARKDOWN_FILE = join(HOME, "stash.md");
const HISTORY_FILE = join(HOME, "history.jsonl");
const LOCK_DIR = join(HOME, "stash.lock");
const SNAPSHOTS = join(HOME, "backups", "stash");
const KEEP_SNAPSHOTS = 30;

export type ItemKind = "pi" | "claude" | "codex" | "shell" | "ssh" | "command";
export type ItemStatus = "pending" | "stashed";

export interface PhrixusSession { name: string; identity: string; link: string }

export function validPhrixusName(name: string) {
	return typeof name === "string" && /^[a-z\d_][a-z\d_.-]{0,39}$/i.test(name) && !["ls", "kill"].includes(name);
}

export interface Item {
	id: string;
	kind: ItemKind;
	title: string;
	cwd: string;
	status: ItemStatus;
	/** Ghostty tab this terminal shared with others; restore reopens them as splits. */
	tabKey: string;
	/** Stable across moves, unlike the current group or a reused Ghostty tab id. */
	splitId?: string;
	command?: string;
	sessionId?: string;
	sessionFile?: string;
	name?: string;
	lastUser?: string;
	lastAssistant?: string;
	/** fr's one line on where the session stands; filled in for display, never saved. */
	summary?: string;
	/** The agent was mid-task when it stopped; a restore tells it to carry on. */
	interrupted?: boolean;
	pid?: number;
	/** Process birth token, checked before any native or remote stop. */
	identity?: string;
	remote?: { host: string; argv: string[]; localCwd: string };
	terminalId?: string;
	/** Identifies the private local output file for this SSH login, never the text. */
	scrollbackId?: string;
	/** Reattach this existing zmx server, never recreate its contents or resume its agent. */
	phrixus?: PhrixusSession;
}

export interface Group {
	id: string;
	createdAt: string;
	/** A name given on the page or with `oneterm name`. */
	name?: string;
	note?: string;
	/** The watchdog can recover an abandoned stash without racing its reaper. */
	pendingUntil?: number;
	ghostty?: string;
	items: Item[];
}

export interface Stash {
	version: 1;
	groups: Group[];
}

export interface Config {
	/** Nudge when more than this many Ghostty tabs are open; 0 turns the nudge off. */
	tabCap: number;
	/** While still over the cap, nudge again after this many minutes. */
	nudgeRepeatMinutes: number;
	/** SSH aliases on which the oneterm helper is installed. */
	remoteHosts: string[];
}

const DEFAULT_CONFIG: Config = { tabCap: 6, nudgeRepeatMinutes: 30, remoteHosts: [] };

/** Settings from ~/.oneterm/config.json, with defaults for anything missing. */
export function config(): Config {
	const raw = readJson<Partial<Config>>(join(HOME, "config.json")) ?? {};
	const num = (v: unknown, fallback: number) => (typeof v === "number" && v >= 0 ? v : fallback);
	return {
		tabCap: num(raw.tabCap, DEFAULT_CONFIG.tabCap),
		nudgeRepeatMinutes: num(raw.nudgeRepeatMinutes, DEFAULT_CONFIG.nudgeRepeatMinutes),
		remoteHosts: Array.isArray(raw.remoteHosts) ? raw.remoteHosts.filter((h): h is string => typeof h === "string" && /^[\w@.-]+$/.test(h)) : [],
	};
}

export function ensureDirs() {
	for (const dir of [HOME, LIVE_DIR, REQUEST_DIR, ACK_DIR]) mkdirSync(dir, { recursive: true });
}

export function newId(prefix: string) {
	return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Scope Ghostty's reusable tab ids to this capture, even after items move. */
export function captureGroup(items: Item[], createdAt = new Date().toISOString()): Group {
	const id = newId("g");
	for (const item of items) item.splitId = `${id}/${item.tabKey}`;
	return { id, createdAt, items };
}

export function readJson<T>(path: string): T | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return null;
	}
}

export function writeAtomic(path: string, data: string) {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, data);
	renameSync(tmp, path);
}

function readStash(): { stash: Stash; raw?: string } {
	try {
		const raw = readFileSync(STASH_FILE, "utf8");
		const s: Stash = JSON.parse(raw);
		if (s?.version !== 1 || !Array.isArray(s.groups) || !s.groups.every((g) =>
			typeof g?.id === "string" && typeof g.createdAt === "string" && Array.isArray(g.items) && g.items.every((i) =>
				typeof i?.id === "string" && typeof i.title === "string" && typeof i.cwd === "string" && typeof i.tabKey === "string" &&
				["pi", "claude", "codex", "shell", "ssh", "command"].includes(i.kind) && ["stashed", "pending"].includes(i.status))))
			throw new Error("invalid or unsupported stash format");
		// Older entries have only a tab id, unique within the original capture.
		for (const g of s.groups) for (const i of g.items) i.splitId ??= `${g.id}/${i.tabKey}`;
		return { stash: s, raw };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { stash: { version: 1, groups: [] } };
		throw new Error(`oneterm: cannot read ${STASH_FILE}: ${(err as Error).message}`);
	}
}

export function load(): Stash {
	return readStash().stash;
}

// Snapshot the validated bytes, not the mutated object. Only rotate our own files.
function backup(raw: string) {
	mkdirSync(SNAPSHOTS, { recursive: true, mode: 0o700 });
	const files = readdirSync(SNAPSHOTS).filter((name) => /^stash-\d{13}\.json$/.test(name)).sort();
	const latest = files.at(-1);
	if (latest && readFileSync(join(SNAPSHOTS, latest), "utf8") === raw) return;
	const stamp = Math.max(Date.now(), latest ? Number(latest.slice(6, -5)) + 1 : 0);
	const tmp = join(SNAPSHOTS, `.${randomUUID()}.tmp`);
	try {
		writeFileSync(tmp, raw, { flag: "wx", mode: 0o600, flush: true });
		renameSync(tmp, join(SNAPSHOTS, `stash-${stamp}.json`));
	} finally { rmSync(tmp, { force: true }); }
	for (const name of files.slice(0, Math.max(0, files.length + 1 - KEEP_SNAPSHOTS))) rmSync(join(SNAPSHOTS, name));
}

function sleepSync(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function locked<T>(fn: () => T): T {
	ensureDirs();
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			mkdirSync(LOCK_DIR);
			break;
		} catch {
			// A crashed writer can leave the lock behind; nothing holds it for more than a moment.
			try {
				if (Date.now() - statSync(LOCK_DIR).mtimeMs > 10_000) rmSync(LOCK_DIR, { recursive: true, force: true });
			} catch {}
			if (Date.now() > deadline) throw new Error("oneterm: stash is locked");
			sleepSync(25);
		}
	}
	try {
		return fn();
	} finally {
		rmSync(LOCK_DIR, { recursive: true, force: true });
	}
}

/** Protect an existing stash at agent startup, even before the first edit. */
export function backupStash() {
	locked(() => {
		const { raw } = readStash();
		if (raw) backup(raw);
	});
}

/** Read-modify-write under the lock shared by the CLI, reaper and agent. */
export function update<T>(fn: (stash: Stash) => T): T {
	return locked(() => {
		const { stash, raw } = readStash();
		const before = JSON.stringify(stash);
		const result = fn(stash);
		stash.groups = stash.groups.filter((g) => g.items.length > 0);
		if (before === JSON.stringify(stash)) return result;
		const next = `${JSON.stringify(stash, null, 2)}\n`;
		const markdown = toMarkdown(stash);
		backup(raw ?? next);
		writeAtomic(STASH_FILE, next);
		writeAtomic(MARKDOWN_FILE, markdown);
		return result;
	});
}

export function logHistory(event: string, data: unknown) {
	ensureDirs();
	appendFileSync(HISTORY_FILE, `${JSON.stringify({ at: new Date().toISOString(), event, data })}\n`);
}

export function findItem(stash: Stash, itemId: string): { group: Group; item: Item } | null {
	for (const group of stash.groups) {
		const item = group.items.find((i) => i.id === itemId);
		if (item) return { group, item };
	}
	return null;
}

/**
 * What a restored agent that was stopped mid-task is told, so it picks the work back up
 * without being asked. It ends up in the agent's argv, where the hooks look for the
 * flags of a headless run, so it can't contain a word like "exec" or "-p".
 */
export const RESUME_PROMPT = "Continue where you left off. This session was closed mid-task. Check which processes are running and what work completed before retrying anything. Respect skipped restarts and ask before repeating one-off or remote work.";

/** The command that reopens an item. With `resume`, an agent that was stopped mid-task also gets RESUME_PROMPT. */
export function restoreCommand(item: Item, opts: { resume?: boolean } = {}): string | undefined {
	if (item.phrixus) {
		const { name, identity } = item.phrixus;
		if (!validPhrixusName(name) || !/^\d+-\d+$/.test(identity))
			throw new Error("invalid phrixus session");
		return opts.resume ? `ONETERM_PHX_ID=${identity} phrixus ${name}` : `phrixus ${name}`;
	}
	let command: string | undefined;
	if (item.kind === "pi" && item.sessionFile) {
		// Only an actual local restore requests recovery. Previews and SSH stay manual.
		const marker = opts.resume && !item.remote && item.sessionId ? `PI_PROCESSES_RESTORE=${shellQuote(item.sessionId)} ` : "";
		command = `${marker}pi --session ${shellQuote(item.sessionFile)}`;
	}
	else if (item.kind === "claude" && item.sessionId) command = `claude --resume ${shellQuote(item.sessionId)}`;
	else if (item.kind === "codex" && item.sessionId) command = `codex --no-daemon resume ${shellQuote(item.sessionId)}`;
	if (command && opts.resume && item.interrupted) command += ` ${shellQuote(RESUME_PROMPT)}`;
	if (!command && (item.kind === "ssh" || item.kind === "command")) command = item.command;
	if (item.remote) {
		// Login shell supplies the remote agent's PATH, even on hosts with lazy initialization.
		const body = `export PATH="$HOME/.local/bin:$PATH"; cd -- ${shellQuote(item.cwd)} && ${command ? `exec ${command}` : 'exec "$SHELL" -l'}`;
		const argv = item.remote.argv.filter((a) => a !== "-t" && a !== "-tt");
		return `ssh -t ${argv.map(shellQuote).join(" ")} ${shellQuote(`bash -lc ${shellQuote(body)}`)}`;
	}
	return command;
}

export function shellQuote(s: string) {
	return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function displayCwd(cwd: string) {
	const home = homedir();
	return cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
}

export function sessionExists(item: Item) {
	return !item.sessionFile || existsSync(item.sessionFile);
}

function toMarkdown(stash: Stash): string {
	const lines = ["# oneterm stash", "", "Generated from stash.json. Edit through `oneterm`, not by hand.", ""];
	for (const group of [...stash.groups].reverse()) {
		const when = new Date(group.createdAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
		lines.push(`## ${group.name ? `${group.name}: ` : ""}${when} (${group.items.length} terminal${group.items.length === 1 ? "" : "s"})`, "");
		if (group.note) lines.push(`> ${group.note}`, "");
		for (const item of group.items) {
			const cmd = restoreCommand(item);
			lines.push(`- **${item.title}** in \`${displayCwd(item.cwd)}\`${cmd ? `: \`${cmd}\`` : ""}${item.status === "pending" ? " (stashing…)" : ""}`);
			if (item.lastAssistant) lines.push(`  - ${item.lastAssistant}`);
		}
		lines.push("");
	}
	return `${lines.join("\n")}\n`;
}
