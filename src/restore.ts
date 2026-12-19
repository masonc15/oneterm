import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { type OpenSpec, openTabs } from "./ghostty.ts";
import { type Item, load, logHistory, restoreCommand, update } from "./store.ts";
import { checkSession } from "./agents.ts";
import { canReattach, confirmed } from "./phrixus.ts";
import { forgetTail, keepForRestore, validKey } from "./scrollback.ts";

export interface RestoreResult {
	restored: string[];
	missing: string[];
	missingDirs: string[];
	unavailable: string[];
}

function directory(path: string) {
	try { return statSync(path).isDirectory(); } catch { return false; }
}

function localAgent(item: Item) {
	return !item.remote && ["pi", "claude", "codex"].includes(item.kind);
}

export function spec(item: Item): OpenSpec {
	const localCwd = item.remote?.localCwd ?? item.cwd;
	const available = directory(localCwd);
	if (!available && localAgent(item)) throw new Error(`Project directory unavailable: ${localCwd}`);
	const cwd = available ? localCwd : homedir();
	const cmd = restoreCommand(item, { resume: true });
	if (!cmd) return { cwd };
	// Give the local ssh function only a validated identifier, never terminal text.
	if (item.kind === "shell" && item.remote && validKey(item.scrollbackId)) {
		return { cwd, input: `ONETERM_SCROLLBACK=${item.scrollbackId} ${cmd}\n` };
	}
	// Forced generic commands are typed but not run; agents and SSH resume normally.
	return { cwd, input: item.kind === "command" ? cmd : `${cmd}\n` };
}

/** Reopen items in Ghostty and remove them from the stash. Terminals that shared a tab share one again. */
export function restore(itemIds: string[], open = openTabs): RestoreResult {
	const want = new Set(itemIds);
	const picked: Item[] = [];
	for (const group of load().groups) for (const item of group.items) if (want.has(item.id) && item.status === "stashed") picked.push(item);
	const result: RestoreResult = { restored: [], missing: [], missingDirs: [], unavailable: [] };
	if (!picked.length) return result;

	const byTab = new Map<string, Item[]>();
	for (const item of picked) {
		if (item.phrixus && !canReattach(item.phrixus)) {
			result.unavailable.push(item.title);
			continue;
		}
		if (localAgent(item) && !directory(item.cwd)) {
			result.missingDirs.push(item.cwd);
			continue;
		}
		if (["pi", "claude", "codex"].includes(item.kind)) {
			const status = checkSession(item);
			if (status !== "ready") {
				const path = item.remote ? `${item.remote.host}:${item.cwd}` : item.cwd;
				result[status].push(status === "missingDirs" ? path : item.title);
				continue;
			}
		}
		const key = item.splitId ?? item.id;
		byTab.set(key, [...(byTab.get(key) ?? []), item]);
	}
	const tabs = [...byTab.values()];
	if (!tabs.length) return result;
	for (const item of tabs.flat()) if (item.scrollbackId) keepForRestore(item.scrollbackId);
	const links = new Map<Item, string>();
	open(tabs.map((items) => items.map((item) => {
		const launch = spec(item);
		if (item.phrixus) {
			const link = randomUUID();
			links.set(item, link);
			launch.input = `ONETERM_PHX_LINK=${link} ${launch.input}`;
		}
		return launch;
	})));

	// Several shells starting together can delay the shortcut's first SSH check.
	// Keep one bounded wait for the entire batch, not one per terminal.
	const deadline = Date.now() + 25_000;
	const restored = tabs.flat().filter((item) => {
		if (!item.phrixus || confirmed(item.phrixus, links.get(item)!, deadline)) return true;
		result.unavailable.push(item.title);
		return false;
	});
	if (!restored.length) return result;
	const done = new Set(restored.map((i) => i.id));
	update((s) => {
		for (const g of s.groups) g.items = g.items.filter((i) => !done.has(i.id));
	});
	logHistory("restore", restored);
	result.restored = restored.map((i) => i.kind === "command" ? "Command" : i.kind === "ssh" ? "SSH" : i.title);
	return result;
}

export function remove(itemIds: string[]): number {
	const want = new Set(itemIds);
	const deleted: Item[] = [];
	update((s) => {
		for (const g of s.groups) {
			const removed = g.items.filter((i) => want.has(i.id) && i.status === "stashed");
			if (!removed.length) continue;
			logHistory("delete", removed);
			deleted.push(...removed);
			g.items = g.items.filter((i) => !removed.includes(i));
		}
	});
	for (const item of deleted) forgetTail(item.scrollbackId);
	return deleted.length;
}

/**
 * Move items into another group, before `beforeId` or at the end. Moving within a
 * group reorders it. Groups left empty disappear. Returns how many items moved.
 */
export function move(itemIds: string[], groupId: string, beforeId?: string): number {
	const want = new Set(itemIds);
	return update((s) => {
		const target = s.groups.find((g) => g.id === groupId);
		if (!target) return 0;
		const moving: Item[] = [];
		for (const g of s.groups) {
			for (const item of g.items) if (want.has(item.id) && item.status === "stashed") moving.push(item);
			g.items = g.items.filter((i) => !moving.includes(i));
		}
		if (!moving.length) return 0;
		const at = beforeId ? target.items.findIndex((i) => i.id === beforeId) : -1;
		target.items.splice(at === -1 ? target.items.length : at, 0, ...moving);
		logHistory("move", { groupId, beforeId, items: moving.map((i) => i.id) });
		return moving.length;
	});
}

/** The longest group name kept; anything past it is cut. */
export const NAME_MAX = 80;

/** Name a group, or clear its name with an empty one. Returns whether the group exists. */
export function rename(groupId: string, name: string): boolean {
	const clean = name.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
	return update((s) => {
		const group = s.groups.find((g) => g.id === groupId);
		if (!group) return false;
		if (clean) group.name = clean;
		else delete group.name;
		logHistory("rename", { groupId, name: clean });
		return true;
	});
}

export function groupItemIds(groupId: string): string[] {
	return load().groups.find((g) => g.id === groupId)?.items.map((i) => i.id) ?? [];
}
