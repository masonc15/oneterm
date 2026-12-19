import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { closeTerminals, instance, listTabs, type Tab } from "./ghostty.ts";
import { alive, foreground, type LivePi, livePis, snapshot } from "./procs.ts";
import { type Ack, cancelAgent, checkSession, pollAgent, remoteAgent, requestAgent } from "./agents.ts";
import { withFrInfo } from "./fr.ts";
import { disarm, phrixusItem, protectSession } from "./phrixus.ts";
import {
	ACK_DIR,
	captureGroup,
	config,
	displayCwd,
	ensureDirs,
	load,
	type Item,
	logHistory,
	newId,
	REQUEST_DIR,
	readJson,
	update,
	writeAtomic,
} from "./store.ts";

export type Scope = "all" | "others" | "this";

export interface StashOptions {
	scope: Scope;
	/** pid of a process inside "this" tab (the pi that ran /oneterm); defaults to the selected tab. */
	fromPid?: number;
	/** Also stash tabs running other programs, saving the command line to retype on restore. */
	force?: boolean;
	note?: string;
	/** Only these tab ids, overriding scope (testing). */
	tabIds?: string[];
	/**
	 * Tabs picked on the page, as "tabId/terminalId", overriding scope. Ghostty reuses
	 * tab ids, so a tab only counts if it still holds the terminal it had when picked.
	 */
	picked?: string[];
	timeoutMs?: number;
	/** Report what would happen without saving or closing anything. */
	dryRun?: boolean;
}

export interface StashResult {
	groupId: string | null;
	stashed: string[];
	pending: string[];
	skipped: { title: string; reason: string }[];
	/** Tabs that were (or, in a dry run, would be) closed. */
	tabs: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function stripGlyph(title: string) {
	// Drop status glyphs and pi's "π " prefix in front, and the shell's "·<tty>" suffix.
	const clean = title.replace(/^[^\p{L}\p{N}~/.]+/u, "").replace(/^π\s+(-\s+)?/u, "").replace(/·\d+$/, "").trim();
	return clean || title;
}

export interface TabCounts {
	/** Tabs a stash would close. */
	tabs: number;
	/** Their titles, and what is in them (a tab with any pi counts as pi). */
	stash: { title: string; kind: Item["kind"]; summary?: string }[];
	/** Tabs it would leave open, and why. */
	kept: { title: string; reason: string }[];
}

/** One open tab, for the page's tab picker. */
export interface TabRow {
	/** "tabId/terminalId", what the page sends back as StashOptions.picked. */
	key: string;
	title: string;
	kind: Item["kind"];
	/** Why a stash would leave it open, if it would. */
	kept: string | null;
	/** The selected tab of the front Ghostty window. */
	front: boolean;
	/** fr's one line on where the session stands, if it has one. */
	summary?: string;
	/** Where it runs, as the page shows it: "~/workspace/x", or "host:/path" over SSH. */
	cwd: string;
	/** An agent in it is in the middle of a step; stashing waits for the step to end. */
	working: boolean;
}

/** What "stash all" would do right now, and every open tab, from one look at Ghostty. */
export function countTabs(): { all: TabCounts; list: TabRow[]; open: number; cap: number } {
	const tabs = listTabs();
	const procs = snapshot();
	const live = livePis();
	const counted = tabs.map((tab) => ({ tab, c: classifyTab(tab, procs, live) }));
	// One fr lookup for every tab's sessions, so each shows fr's title.
	const titled = withFrInfo(counted.flatMap((x) => x.c.tabItems));
	let at = 0;
	for (const { c } of counted) c.tabItems = titled.slice(at, (at += c.tabItems.length));
	// A tab with any pi counts as pi, and is named after it.
	const label = (c: Classified): TabCounts["stash"][number] => {
		const kinds = c.tabItems.map((i) => i.kind);
		const kind = (["pi", "claude", "codex", "ssh", "command"] as const).find((k) => kinds.includes(k)) ?? "shell";
		const item = c.tabItems.find((i) => i.kind === kind);
		return { title: item?.title ?? c.title, kind, ...(item?.summary ? { summary: item.summary } : {}) };
	};
	const all: TabCounts = {
		tabs: counted.filter((x) => !x.c.skip).length,
		stash: counted.filter((x) => !x.c.skip).map((x) => label(x.c)),
		kept: counted.filter((x) => x.c.skip).map((x) => ({ title: x.c.title, reason: x.c.skip! })),
	};
	const where = (tab: Tab, c: Classified) => {
		const item = c.tabItems.find((i) => i.kind !== "shell") ?? c.tabItems[0];
		if (item?.remote) return `${item.remote.host}:${item.cwd}`;
		return displayCwd(item?.cwd ?? tab.terminals[0]?.cwd ?? "");
	};
	const list = counted.map(({ tab, c }): TabRow => ({
		key: `${tab.id}/${tab.terminals[0]?.id}`,
		...(c.skip ? { title: c.title, kind: "command" as const } : label(c)),
		kept: c.skip,
		front: tab.windowIndex === 0 && tab.selected,
		cwd: where(tab, c),
		working: c.working,
	}));
	return { all, list, open: tabs.length, cap: config().tabCap };
}

/** The tab holding the tty of `pid` (or its nearest ancestor with a tty). */
function tabOfPid(tabs: Tab[], pid: number, procs: ReturnType<typeof snapshot>): Tab | undefined {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	let p = byPid.get(pid);
	while (p && (p.tty === "??" || !p.tty)) p = byPid.get(p.ppid);
	if (!p) return undefined;
	return tabs.find((t) => t.terminals.some((x) => x.tty.replace(/^\/dev\//, "") === p!.tty));
}

function pickTabs(tabs: Tab[], opts: StashOptions, procs: ReturnType<typeof snapshot>): Tab[] {
	if (opts.picked) {
		const picked = new Set(opts.picked);
		return tabs.filter((t) => t.terminals.some((x) => picked.has(`${t.id}/${x.id}`)));
	}
	if (opts.tabIds) return tabs.filter((t) => opts.tabIds!.includes(t.id));
	if (opts.scope === "all") return tabs;
	const current = opts.fromPid ? tabOfPid(tabs, opts.fromPid, procs) : tabs.find((t) => t.windowIndex === 0 && t.selected);
	if (!current) throw new Error("oneterm: could not tell which tab is the current one");
	return opts.scope === "this" ? [current] : tabs.filter((t) => t.id !== current.id);
}

interface Classified {
	title: string;
	tabItems: Item[];
	/** Why the tab stays open, if it does. */
	skip: string | null;
	/** An agent in it is in the middle of a step. */
	working: boolean;
}

export interface ClassifyOptions {
	/** Save programs other than agents as their command line. */
	force?: boolean;
	/**
	 * Describe every terminal and never skip one, for the record of open tabs. Anything
	 * oneterm can't resume becomes its command line, to type back in.
	 */
	record?: boolean;
	/** How old an answer from an SSH host can be (default 2 s). */
	probeAgeMs?: number;
	/** Last successful snapshot, restricted to the same Ghostty instance. */
	previous?: Item[];
}

/** Turn one tab's terminals into stash items, or say why the tab has to stay open. */
export function classifyTab(tab: Tab, procs: ReturnType<typeof snapshot>, live: ReturnType<typeof livePis>, opts: ClassifyOptions = {}): Classified {
	const title = stripGlyph(tab.name);
	if (!opts.record) {
		const waiting = new Set(load().groups.flatMap((g) => g.items.filter((i) => i.status === "pending").map((i) => i.terminalId)));
		if (tab.terminals.some((t) => waiting.has(t.id))) return { title: "Stashing", tabItems: [], skip: "already stashing", working: false };
	}
	const tabItems: Item[] = [];
	let skip: string | null = null;
	let working = false;
	for (const term of tab.terminals) {
		const fg = foreground(term.tty, procs, live);
		const base = { id: newId("i"), title, cwd: term.cwd, tabKey: tab.id, terminalId: term.id };
		const cantStash = (reason: string, command: string) => {
			if (opts.record) tabItems.push({ ...base, kind: "command", status: "stashed", command });
			else skip = reason;
		};
		// Only the record keeps what a hook last saw; a stash gets it from the agent as it stops.
		const seen = (a: LivePi) => opts.record ? { lastUser: a.lastUser || undefined, lastAssistant: a.lastAssistant || undefined,
			interrupted: (a.phase !== undefined && !IDLE_PHASES.has(a.phase)) || undefined } : {};
		if (fg.kind === "phrixus") {
			const session = phrixusItem(fg.link, fg.shell, base);
			if (session) tabItems.push(session);
			else skip = fg.link ? "waiting for phrixus to connect" : "phrixus needs a new shortcut login";
		} else if (fg.kind === "unknown") {
			// Never close or invent a command for an unreadable foreground job.
			const prior = opts.previous?.find((i) => i.terminalId === term.id);
			if (opts.record && prior) tabItems.push(prior);
			else skip = "unknown foreground process";
		} else if (fg.kind === "shell") tabItems.push({ ...base, kind: "shell", status: "stashed", title: displayCwd(term.cwd) });
		else if (fg.kind === "ssh") {
			const r = remoteAgent(fg.pid, fg.args, term.cwd, opts.probeAgeMs);
			if (r.skip) {
				// A failed probe says nothing about a previously verified shell. Match
				// the recorder's login UUID, not just the reusable tab or terminal.
				const prior = opts.record && r.unavailable && fg.scrollbackId && opts.previous?.find((i) =>
					i.terminalId === term.id && i.scrollbackId === fg.scrollbackId && i.kind === "shell" && i.remote?.host === r.remote.host);
				if (prior) tabItems.push({ ...prior, tabKey: tab.id, remote: r.remote });
				else cantStash(r.skip, fg.command);
			} else if (r.live) {
				const a = r.live;
				working ||= a.phase === "busy";
				tabItems.push({ ...base, kind: a.kind, status: "pending", cwd: a.cwd,
					title: a.name ?? `${a.kind} on ${r.remote.host}: ${a.cwd}`, name: a.name ?? undefined,
					sessionId: a.sessionId, sessionFile: a.sessionFile ?? undefined, pid: a.pid, identity: a.identity, remote: r.remote, ...seen(a) });
			} else if (r.cwd) tabItems.push({ ...base, kind: "shell", status: "stashed", cwd: r.cwd,
				title: `${r.remote.host}: ${r.cwd}`, remote: r.remote, scrollbackId: fg.scrollbackId });
			else cantStash("SSH helper returned no terminal", fg.command);
		}
		else if (fg.kind === "pi" || fg.kind === "claude" || fg.kind === "codex") {
			working ||= fg.live.phase === "busy";
			tabItems.push({
				...base,
				kind: fg.kind,
				status: "pending",
				cwd: fg.live.cwd,
				// An unnamed pi's tab title is just its folder name; say what it is.
				title: fg.live.name ? stripGlyph(fg.live.name) : `${fg.kind} in ${displayCwd(fg.live.cwd)}`,
				name: fg.live.name ?? undefined,
				sessionId: fg.live.sessionId,
				sessionFile: fg.live.sessionFile ?? undefined,
				pid: fg.pid,
				identity: fg.live.identity,
				...seen(fg.live),
			});
		} else if (fg.kind === "pi-unregistered") {
			cantStash("pi needs /reload-all", fg.command);
		} else if (fg.kind === "agent-unregistered") {
			cantStash(fg.agent === "codex" ? "Codex needs trusted /hooks and --no-daemon" : "Claude Code needs oneterm hooks", fg.command);
		} else {
			if (opts.force || opts.record) tabItems.push({ ...base, title: "Command", kind: "command", status: "stashed", command: fg.command });
			else skip = `running ${fg.command.split(/\s+/)[0].split("/").pop()}`;
		}
	}
	// A skipped terminal's title can be its entire argv. Keep it off the tab picker.
	return { title: skip ? "Command" : title, tabItems, skip, working };
}

/** Phases in which a session is waiting on the user: Claude Code's and Codex's hook phases, and pi's "prompt". */
const IDLE_PHASES = new Set(["idle", "resumed", "ended", "prompt"]);

export function stash(opts: StashOptions): StashResult {
	ensureDirs();
	const tabs = listTabs();
	const procs = snapshot();
	const live = livePis();
	const chosen = pickTabs(tabs, opts, procs);
	const result: StashResult = { groupId: null, stashed: [], pending: [], skipped: [], tabs: 0 };

	const items: Item[] = [];
	const closeNow: string[] = [];
	const requests: { pid: number; item: Item }[] = [];

	for (const tab of chosen) {
		const { title, tabItems, skip } = classifyTab(tab, procs, live, { force: opts.force, probeAgeMs: 0 });
		if (skip) {
			result.skipped.push({ title, reason: skip });
			continue;
		}
		// Never change remote labels for the picker, a dry run, or an ineligible split tab.
		if (!opts.dryRun && tabItems.some((i) => i.phrixus && !protectSession(i.phrixus))) {
			result.skipped.push({ title, reason: "phrixus session unavailable, changed, or shared; left open" });
			continue;
		}
		result.tabs++;
		for (const item of tabItems) {
			items.push(item);
			if (item.status === "pending") {
				requests.push({ pid: item.pid!, item });
				result.pending.push(item.title);
			} else {
				closeNow.push(item.terminalId!);
				result.stashed.push(item.title);
			}
		}
	}

	if (!items.length || opts.dryRun) return result;

	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const group = captureGroup(items);
	if (requests.length) {
		group.ghostty = instance() ?? undefined;
		group.pendingUntil = Date.now() + timeoutMs + 20_000;
	}
	if (opts.note) group.note = opts.note;
	result.groupId = group.id;
	update((s) => {
		s.groups.push(group);
	});
	logHistory("stash", group);

	for (const { pid, item } of requests) {
		if (item.remote || item.kind !== "pi") {
			try { requestAgent(item, group.id, timeoutMs); }
			catch {
				update((s) => { const g = s.groups.find((g) => g.id === group.id); if (g) g.items = g.items.filter((i) => i.id !== item.id); });
				result.pending = result.pending.filter((t) => t !== item.title);
				result.skipped.push({ title: item.title, reason: "agent changed or helper unavailable; left open" });
			}
		} else {
			rmSync(join(ACK_DIR, `${pid}.json`), { force: true });
			writeAtomic(join(REQUEST_DIR, `${pid}.json`), JSON.stringify({ groupId: group.id, itemId: item.id, timeoutMs, sessionId: item.sessionId, identity: item.identity, expiresAt: Date.now() / 1000 + timeoutMs / 1000 }));
		}
	}
	if (requests.length) spawnReaper(group.id, timeoutMs);
	for (const item of items) if (item.phrixus) disarm(item.phrixus);
	closeTerminals(closeNow);
	return result;
}

function spawnReaper(groupId: string, timeoutMs: number) {
	const child = spawn(process.execPath, [new URL("./cli.ts", import.meta.url).pathname, "_reap", groupId, String(timeoutMs)], {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
}

function matches(ack: Ack | null | undefined, item: Item, groupId: string): ack is Ack {
	return !!ack && ack.itemId === item.id && ack.sessionId === item.sessionId && ack.pid === item.pid &&
		(ack.groupId === groupId || (ack.groupId === undefined && item.kind !== "pi")) &&
		(ack.identity === undefined || ack.identity === item.identity) && typeof ack.cwd === "string" && ack.cwd.startsWith("/") &&
		(ack.name == null || typeof ack.name === "string") && typeof ack.interrupted === "boolean" &&
		(ack.sessionFile === null || typeof ack.sessionFile === "string" && ack.sessionFile.startsWith("/")) &&
		(item.kind !== "pi" || !item.sessionFile || item.sessionFile === ack.sessionFile);
}

interface Resolution {
	item: Item;
	ack?: Ack;
	/** Only the active reaper can close, and only after a verified stop. */
	close?: boolean;
	/** Confirmed still running, or no transcript to recover. */
	drop?: boolean;
}

function localAck(item: Item, groupId: string) {
	const ack = readJson<Ack>(join(ACK_DIR, `${item.pid}.json`));
	return matches(ack, item, groupId) ? ack : undefined;
}

function cleanup(item: Item) {
	if (item.remote) {
		try { cancelAgent(item); } catch {}
		return;
	}
	for (const dir of [REQUEST_DIR, ACK_DIR]) {
		const path = join(dir, `${item.pid}.json`);
		if (readJson<{ itemId: string }>(path)?.itemId === item.id) rmSync(path, { force: true });
	}
}

// Commit before closing. A watchdog and a reaper can race: only the winner
// of the pending -> stashed transition may act on the terminal.
function settle(groupId: string, results: Resolution[]) {
	if (!results.length) return;
	const applied: Resolution[] = [];
	update((s) => {
		const g = s.groups.find((x) => x.id === groupId);
		if (!g) return;
		for (const result of results) {
			const { item, ack, drop } = result;
			const target = g.items.find((i) => i.id === item.id && i.status === "pending");
			if (!target) continue;
			applied.push(result);
			const file = ack?.sessionFile ?? target.sessionFile;
			if (drop || !file) {
				g.items = g.items.filter((i) => i !== target);
				continue;
			}
			target.status = "stashed";
			target.sessionFile = file;
			delete target.pid;
			delete target.identity;
			// An unconfirmed recovery must never auto-submit a prompt.
			target.interrupted = ack?.interrupted || undefined;
			if (ack) {
				target.cwd = ack.cwd;
				if (ack.name) target.title = target.name = ack.name;
				target.lastUser = ack.lastUser || undefined;
				target.lastAssistant = ack.lastAssistant || undefined;
			}
		}
		if (!g.items.some((i) => i.status === "pending")) {
			delete g.pendingUntil;
			delete g.ghostty;
		}
	});
	for (const { item } of applied) cleanup(item);
	return applied;
}

/** Recover abandoned entries on startup and each watch tick. Never signal an
 * agent or close a terminal on the strength of an old pid or a new Ghostty. */
export function reconcilePending(ghostty: string | null, previous?: string) {
	for (const g of load().groups) {
		const pending = g.items.filter((i) => i.status === "pending");
		if (!pending.length) continue;
		const owner = g.ghostty ?? previous;
		const gone = !ghostty || (owner && owner !== ghostty);
		const until = g.pendingUntil ?? Date.parse(g.createdAt) + DEFAULT_TIMEOUT_MS + 20_000;
		if (!gone && Date.now() <= until) continue;
		const results = pending.map((item) => {
			const ack = item.remote ? undefined : localAck(item, g.id);
			const running = !gone && !item.remote && item.pid && alive(item.pid);
			return { item, ack, drop: !!running && !ack };
		});
		settle(g.id, results);
		logHistory("reap-recovered", { groupId: g.id, items: pending.map((i) => i.id) });
	}
}

/** Wait for a matching acknowledgement and an exit or verified native thread end. */
export async function reap(groupId: string, timeoutMs: number, close = closeTerminals) {
	const deadline = Date.now() + timeoutMs + 20_000;
	for (;;) {
		const group = load().groups.find((g) => g.id === groupId);
		const pending = group?.items.filter((i) => i.status === "pending") ?? [];
		if (!pending.length) return;
		const expired = Date.now() >= deadline;
		const results: Resolution[] = [];
		for (const item of pending) {
			if (!item.remote && item.kind === "pi") {
				if (alive(item.pid!)) {
					if (expired) results.push({ item, drop: true });
					continue;
				}
				const ack = localAck(item, groupId);
				const recorded = !!ack?.sessionFile && existsSync(ack.sessionFile);
				const blank = !!ack && !recorded && ack.lastUser === "" && ack.lastAssistant === "";
				results.push({ item, ack, close: recorded || blank, drop: blank });
				continue;
			}
			try {
				const p = pollAgent(item);
				if (p.done && matches(p.ack, item, groupId)) {
					const ack = p.ack;
					// A transport failure after a confirmed stop must not erase the session.
					const verified = !ack.sessionFile || checkSession({ ...item, sessionFile: ack.sessionFile, cwd: ack.cwd }) === "ready";
					results.push({ item, ack, close: verified, drop: !ack.sessionFile });
				} else if (p.failed || p.done || expired) results.push({ item, drop: !!p.pending });
			} catch {
				if (expired) results.push({ item }); // Unknown is not proof of exit or an empty session.
			}
		}
		const applied = settle(groupId, results) ?? [];
		const ids = applied.flatMap(({ item, close }) => close && item.terminalId ? [item.terminalId] : []);
		if (ids.length) close(ids);
		const kept = applied.filter((r) => !r.close).map((r) => r.item.id);
		if (kept.length) logHistory(expired ? "reap-timeout" : "reap-unconfirmed", { groupId, items: kept });
		if (expired || results.length === pending.length) return;
		await new Promise((r) => setTimeout(r, 500));
	}
}
