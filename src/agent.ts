/**
 * The always-on Mac side of oneterm, run by launchd. It watches Ghostty, saving tabs
 * that close with it and nudging when too many are open. With a hub configured, it
 * also pushes the stash whenever it changes and carries out restores, deletes, moves,
 * renames, and stashes clicked on the hub page.
 */

import { join } from "node:path";
import { checkTabs, recoverAtLogin } from "./closed.ts";
import { withFrInfo } from "./fr.ts";
import { move, remove, rename, restore } from "./restore.ts";
import { notify, startNudge } from "./nudge.ts";
import { countTabs, stash } from "./stash.ts";
import { backupStash, displayCwd, type Group, HOME, load, readJson, restoreCommand } from "./store.ts";
import { SessionMonitor } from "./phrixus.ts";

interface HubConfig {
	url: string;
	token: string;
}

interface Action {
	id: string;
	type: "restore" | "delete" | "stash" | "count" | "move" | "rename";
	itemIds?: string[];
	scope?: "all" | "others";
	picked?: string[];
	groupId?: string;
	beforeId?: string;
	name?: string;
}

const HEARTBEAT_MS = 5 * 60_000;
/** How long to remember an action's result, so one sent again after a lost reply isn't run twice. */
const HANDLED_MS = 25 * 3600_000;
/** How often to look at Ghostty's tabs. Tabs closed this close to Ghostty quitting get saved too. */
const WATCH_MS = 15_000;

export function hubConfig(): HubConfig | null {
	const config = readJson<HubConfig>(join(HOME, "hub.json"));
	return config?.url && config.token ? { url: config.url.replace(/\/$/, ""), token: config.token } : null;
}

function log(message: string) {
	console.log(`${new Date().toISOString()} ${message}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The stash as the page shows it: newest group first, with fr's titles, display paths, and restore commands. */
export function pageGroups(monitor?: SessionMonitor, cachedOnly = false) {
	const groups = [...load().groups].reverse();
	const items = groups.flatMap((g) => g.items);
	if (monitor && !cachedOnly) void monitor.refresh(items.flatMap((i) => i.phrixus ? [i.phrixus] : []));
	const titled = withFrInfo(items, cachedOnly);
	let at = 0;
	return groups.map((g) => ({
		id: g.id, createdAt: g.createdAt, name: g.name, note: g.note,
		items: titled.slice(at, (at += g.items.length)).map((i) => {
			// A terminal title can itself be the entire command line.
			const generic = i.kind === "command" || i.kind === "ssh";
			return {
				id: i.id, kind: i.kind, status: i.status, tabKey: i.splitId, cwd: i.cwd, cwdShort: displayCwd(i.cwd),
				remote: i.remote && { host: i.remote.host },
				title: generic ? (i.kind === "ssh" ? "SSH" : "Command") : i.phrixus ? `phrixus ${i.phrixus.name}` : i.title,
				...(i.phrixus && { live: monitor?.status(i.phrixus) }),
				...(!generic && { summary: i.summary, lastUser: i.lastUser, lastAssistant: i.lastAssistant,
					interrupted: i.interrupted, restoreCommand: restoreCommand(i) ?? null }),
			};
		}),
	}));
}

function announce(saved: Group, hubUrl: string | null) {
	const n = new Set(saved.items.map((i) => i.tabKey)).size;
	const titles = saved.items.map((i) => i.title).join(", ");
	log(`saved ${saved.items.length} terminal(s) Ghostty closed: ${titles}`);
	notify(`Saved ${n} tab${n === 1 ? "" : "s"} Ghostty closed`, titles, hubUrl && `${hubUrl}/`);
}

/** Look at Ghostty's tabs every WATCH_MS, starting now. */
function watchGhostty(hubUrl: string | null, onSave?: () => void) {
	const nudge = startNudge(hubUrl, log);
	const check = () => {
		try {
			const { open, saved } = checkTabs();
			if (saved) {
				onSave?.();
				announce(saved, hubUrl);
			}
			if (open !== null) nudge(open);
		} catch (err) {
			log(`watch failed: ${(err as Error).message}`);
		}
	};
	check();
	setInterval(check, WATCH_MS);
}

// Finish the batch even if a reply is lost. A short-lived stash behind that
// reply must run now, not after the hub's resend delay. Retry by action id.
export async function processBatch(actions: Action[], handled: Map<string, { result: unknown; at: number }>,
	run: (action: Action) => unknown, report: (id: string, result: unknown) => Promise<unknown>) {
	let failure: unknown;
	for (const action of actions) {
		const before = handled.get(action.id);
		let result = before?.result;
		if (!before) {
			try { result = run(action); }
			catch (err) { result = { error: (err as Error).message }; }
			if (action.type !== "count") handled.set(action.id, { result, at: Date.now() });
		}
		if (action.type !== "count") log(`${action.type} ${action.id}${before ? " (already done)" : ""}`);
		try { await report(action.id, result); }
		catch (err) { failure ??= err; }
	}
	if (failure) throw failure;
}

export async function agent() {
	const started = Date.now();
	log("agent starting");
	try { backupStash(); }
	catch (err) { log(`backup failed: ${(err as Error).message}`); }
	const monitor = new SessionMonitor();
	const config = hubConfig();
	if (!config) {
		watchGhostty(null);
		log(`no hub in ${join(HOME, "hub.json")}; watching Ghostty only`);
		return;
	}

	// The newest hub clock reading we got a reply with. Echoing it lets the hub tell a
	// working connection from one where requests arrive but the replies get lost.
	let heard = 0;
	const call = async (path: string, init: RequestInit = {}, timeoutMs = 15_000) => {
		const res = await fetch(`${config.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", "x-oneterm-heard": String(heard), ...init.headers },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
		const body = await res.json();
		const at = Number(res.headers.get("x-oneterm-at"));
		if (at > heard) heard = at;
		return body;
	};

	// One writer for scheduled and urgent uploads. If Ghostty closes during a
	// POST, read the new stash immediately after it settles, never in parallel.
	let pushed = "";
	let pushedAt = 0;
	let pushing = false;
	let urgent = true;
	let timer: NodeJS.Timeout | undefined;
	const push = async (timeoutMs = 15_000) => {
		if (pushing) return;
		clearTimeout(timer);
		pushing = true;
		const quick = urgent || !pushedAt;
		urgent = false;
		try {
			const groups = pageGroups(monitor, quick);
			const body = JSON.stringify({ groups });
			if (body === pushed && Date.now() - pushedAt < HEARTBEAT_MS) return;
			const sending = Date.now();
			await call("/api/agent/state", { method: "POST", body }, timeoutMs);
			pushed = body;
			pushedAt = Date.now();
			if (quick) log(`synced ${groups.reduce((n, g) => n + g.items.length, 0)} terminal(s) in ${pushedAt - sending}ms (${pushedAt - started}ms since start)`);
		} catch (err) {
			const cause = (err as Error).cause as NodeJS.ErrnoException | undefined;
			log(`push failed: ${(err as Error).message}${cause?.code ? ` (${cause.code})` : ""}`);
		} finally {
			pushing = false;
			timer = setTimeout(push, urgent ? 0 : 1_000);
		}
	};

	// A reboot can leave either a finished stash or just the old tab snapshot.
	// Publish both before blocking Apple Events, remote probes or fr lookups.
	let recovered: Group | null = null;
	try { recovered = recoverAtLogin(); }
	catch (err) { log(`recovery failed: ${(err as Error).message}`); }
	log(`initial recovery finished in ${Date.now() - started}ms`);
	// Allow one fast disconnect to recover before inspection. Never hold up the
	// local watcher for more than the initial two-second network budget.
	const deadline = Date.now() + 2_000;
	await push(2_000);
	const remaining = deadline - Date.now();
	if (!pushedAt && remaining > 250) await push(remaining);
	if (recovered) announce(recovered, config.url);
	watchGhostty(config.url, () => { urgent = true; void push(); });
	log(`initial Ghostty check complete in ${Date.now() - started}ms`);

	const run = (action: Action): unknown => {
		switch (action.type) {
			case "restore":
				return restore(action.itemIds ?? []);
			case "delete":
				return { deleted: remove(action.itemIds ?? []) };
			case "stash":
				if (action.picked) return action.picked.length ? stash({ scope: "all", picked: action.picked }) : { error: "no tabs chosen" };
				return stash({ scope: action.scope === "others" ? "others" : "all" });
			case "count":
				return countTabs();
			case "move":
				return { moved: move(action.itemIds ?? [], action.groupId ?? "", action.beforeId) };
			case "rename":
				return { renamed: rename(action.groupId ?? "", action.name ?? "") };
		}
	};

	// Results of actions already run, by id. The hub sends an action again when it can't
	// tell we got it, and a restore or stash must not happen twice.
	const handled = new Map<string, { result: unknown; at: number }>();

	let failures = 0;
	// The `at` of the last batch we received, so the hub can resend one that got lost.
	let got = 0;
	for (;;) {
		try {
			const batch = (await call(`/api/agent/next?wait=25&got=${got}`, {}, 40_000)) as { actions: Action[]; at?: number };
			for (const [id, h] of handled) if (Date.now() - h.at > HANDLED_MS) handled.delete(id);
			await processBatch(batch.actions, handled, run, (actionId, result) =>
				call("/api/agent/done", { method: "POST", body: JSON.stringify({ actionId, result, groups: pageGroups(monitor) }) }));
			if (typeof batch.at === "number") got = batch.at;
			failures = 0;
		} catch (err) {
			failures++;
			if (failures === 1 || failures % 60 === 0) log(`hub unreachable: ${(err as Error).message}`);
			await sleep(Math.min(5_000 * failures, 30_000));
		}
	}
}
