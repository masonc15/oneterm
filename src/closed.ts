/**
 * Tabs that went away with Ghostty. When Ghostty quits, crashes, or goes down with a
 * reboot, it can bring back its windows and their folders, but not the programs that
 * were running in them. The agent keeps a record of what is running in every open
 * tab, and once the Ghostty that held them is gone, it saves those tabs to the stash.
 * Closing a tab or a window yourself doesn't count; only Ghostty itself going away does.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { instance, listTabs } from "./ghostty.ts";
import { livePis, snapshot } from "./procs.ts";
import { classifyTab, reconcilePending } from "./stash.ts";
import { pruneTails } from "./scrollback.ts";
import { protectSession } from "./phrixus.ts";
import { captureGroup, type Group, HOME, type Item, logHistory, newId, readJson, type Stash, update, writeAtomic } from "./store.ts";

const OPEN_FILE = join(HOME, "open.json");
/** Agents rarely change behind an SSH tab, and each look is an ssh round trip. */
const PROBE_AGE_MS = 60_000;
const SNIPPET_CHARS = 280;
export const CLOSED_NOTE = "Ghostty closed with these still open.";

export interface OpenTabs {
	/** The Ghostty these tabs are in, from instance(). */
	ghostty: string;
	seenAt: string;
	/** Every terminal in the latest look at Ghostty. */
	items: Item[];
	/**
	 * Every terminal in the look before it. Ghostty closes its windows a moment before it
	 * exits, so the latest look can catch it empty; a terminal only drops out of what
	 * gets saved once two looks in a row miss it.
	 */
	previous: Item[];
}

function recover(last: OpenTabs, ghostty: string | null) {
	const saved = saveClosed(last, ghostty);
	rmSync(OPEN_FILE, { force: true });
	return saved;
}

/** Fold an unprocessed snapshot into the first upload without querying live tabs.
 * A clean shutdown already removed open.json, so it needs no process scan. */
export function recoverAtLogin() {
	const last = readJson<OpenTabs>(OPEN_FILE);
	if (!last) return null;
	const ghostty = instance();
	return last.ghostty !== ghostty ? recover(last, ghostty) : null;
}

/**
 * Save the tabs of a Ghostty that is gone, then record what's open in the running
 * one. Returns the number of open tabs, or null if Ghostty couldn't be read, plus the
 * group it saved, if any.
 */
export function checkTabs(): { open: number | null; saved: Group | null } {
	const ghostty = instance();
	const last = readJson<OpenTabs>(OPEN_FILE);
	let saved: Group | null = null;
	if (last && last.ghostty !== ghostty) {
		saved = recover(last, ghostty);
	} else reconcilePending(ghostty);
	if (!ghostty) {
		pruneTails([]);
		return { open: 0, saved };
	}

	let tabs: ReturnType<typeof listTabs>;
	try {
		tabs = listTabs();
	} catch {
		return { open: null, saved };
	}
	const procs = snapshot();
	const live = livePis();
	// Ghostty quit while we looked: these tabs may be half gone. The next check saves the last full record.
	if (instance() !== ghostty) return { open: null, saved };
	const previous = last?.ghostty === ghostty ? last.items : [];
	const items = tabs.flatMap((tab) => classifyTab(tab, procs, live, { record: true, probeAgeMs: PROBE_AGE_MS, previous }).tabItems);
	const open: OpenTabs = { ghostty, seenAt: new Date().toISOString(), items, previous };
	writeAtomic(OPEN_FILE, `${JSON.stringify(open)}\n`);
	pruneTails([...open.items, ...open.previous]);
	return { open: tabs.length, saved };
}

function sessionKey(item: Item) {
	if (item.phrixus) return `phrixus:${item.phrixus.name}:${item.phrixus.identity}`;
	return item.sessionId && `${item.kind}:${item.remote?.host ?? ""}:${item.sessionId}`;
}

export function saveClosed(open: OpenTabs, current: string | null = null): Group | null {
	reconcilePending(current, open.ghostty);
	const group = update((s) => {
		const items = closedItems(open, s);
		if (!items.length) return null;
		// Resuming outside oneterm leaves the old entry behind. Move its ID to the
		// fresh snapshot only once we know the new terminal can be restored.
		const resumed = new Map<string, Item>();
		for (const item of items) {
			const key = sessionKey(item);
			if (key) resumed.set(key, item);
		}
		for (const group of s.groups) {
			group.items = group.items.filter((old) => {
				const key = sessionKey(old);
				const fresh = key && resumed.get(key);
				if (!fresh) return true;
				fresh.id = old.id;
				return false;
			});
		}
		const g = captureGroup(items, open.seenAt);
		g.note = CLOSED_NOTE;
		s.groups.push(g);
		return g;
	});
	if (group) {
		logHistory("closed", group);
		// After a Mac reboot there may not have been a surviving local watcher.
		for (const item of group.items) if (item.phrixus) protectSession(item.phrixus, true);
	}
	return group;
}

/**
 * What to save from a closed Ghostty's tabs: anything oneterm can bring back that
 * Ghostty can't. Local shells come back with Ghostty's own window restore; agents
 * that never wrote a session file have nothing to resume. Skip the exact terminals
 * just stashed and any sessions still being stashed, but keep resumed sessions.
 */
export function closedItems(open: OpenTabs, stash: Stash, exists: (path: string) => boolean = existsSync): Item[] {
	// The latest look wins; the one before only adds terminals it missed.
	const byTerminal = new Map<string, Item>();
	for (const item of [...open.items, ...open.previous]) {
		const key = item.terminalId ?? item.id;
		if (!byTerminal.has(key)) byTerminal.set(key, item);
	}
	const stashed = stash.groups.flatMap((g) => g.items);
	const terminals = new Set(stashed.map((i) => i.terminalId).filter(Boolean));
	// A second sighting in the previous snapshot mustn't displace a just-saved tab.
	const sessions = new Set(stashed
		.filter((i) => i.status === "pending" || (i.terminalId && byTerminal.has(i.terminalId)))
		.map(sessionKey));
	const agent = (i: Item) => i.kind === "pi" || i.kind === "claude" || i.kind === "codex";

	const out: Item[] = [];
	for (const item of byTerminal.values()) {
		const key = sessionKey(item);
		if (terminals.has(item.terminalId) || (key && sessions.has(key))) continue;
		if (item.kind === "shell" && !item.remote) continue;
		if (agent(item) && !item.remote && !(item.sessionFile && exists(item.sessionFile))) continue;
		if (key) sessions.add(key);
		const { pid: _pid, identity: _identity, ...rest } = item;
		const saved: Item = { ...rest, id: newId("i"), status: "stashed" };
		if (item.kind === "pi" && !item.remote && item.sessionFile) Object.assign(saved, piTail(item.sessionFile));
		out.push(saved);
	}
	return out;
}

function clip(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS - 1)}…` : flat;
}

interface PiMessage {
	role?: string;
	stopReason?: string;
	content?: unknown;
}

/**
 * The last thing said on each side of a pi session, read from the end of its file,
 * and whether it stopped mid-turn. pi has no hooks to report this as it goes.
 */
export function piTail(file: string): Pick<Item, "lastUser" | "lastAssistant" | "interrupted"> {
	let text = "";
	try {
		const fd = openSync(file, "r");
		try {
			const size = fstatSync(fd).size;
			const length = Math.min(size, 512 << 10);
			const buf = Buffer.alloc(length);
			readSync(fd, buf, 0, length, size - length);
			text = buf.toString("utf8");
			// Starting partway into the file cuts its first line.
			if (length < size) text = text.slice(text.indexOf("\n") + 1);
		} finally {
			closeSync(fd);
		}
	} catch {
		return {};
	}
	let lastUser = "";
	let lastAssistant = "";
	let last: PiMessage | null = null;
	for (const line of text.split("\n")) {
		let entry: { type?: string; message?: PiMessage };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message;
		last = message;
		const said = Array.isArray(message.content)
			? message.content.filter((b) => b?.type === "text").map((b) => b.text).join("\n")
			: typeof message.content === "string" ? message.content : "";
		if (!said.trim()) continue;
		if (message.role === "user") lastUser = clip(said);
		else if (message.role === "assistant") lastAssistant = clip(said);
	}
	const finished = last?.role === "assistant" && last.stopReason !== "toolUse";
	return { lastUser: lastUser || undefined, lastAssistant: lastAssistant || undefined, interrupted: (last !== null && !finished) || undefined };
}
