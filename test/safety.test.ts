import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { Item } from "../src/store.ts";

const home = mkdtempSync(join(tmpdir(), "oneterm-safety-"));
process.env.ONETERM_HOME = home;
process.env.ONETERM_FR = join(home, "no-fr");
const { ACK_DIR, REQUEST_DIR, captureGroup, load, update } = await import("../src/store.ts");
const { reap, reconcilePending, classifyTab } = await import("../src/stash.ts");
const { restore, move, rename, remove, spec } = await import("../src/restore.ts");
const { saveClosed } = await import("../src/closed.ts");
const { probeResult, checkSession } = await import("../src/agents.ts");
const { pageGroups, processBatch } = await import("../src/agent.ts");
const originalPath = process.env.PATH;
const file = join(home, "session.jsonl");
const item: Item = { id: "i", title: "work", status: "pending", kind: "pi", cwd: home, sessionId: "s", sessionFile: file,
	pid: 99999991, identity: "start", tabKey: "t", terminalId: "T" };
const remote = { host: "box", argv: ["box"], localCwd: home };
const ack = { pid: item.pid, groupId: "g", itemId: item.id, identity: item.identity, sessionId: item.sessionId,
	sessionFile: file, cwd: home, name: "verified", interrupted: true, lastUser: "go", lastAssistant: "" };
const ackPath = join(ACK_DIR, `${item.pid}.json`);
const requestPath = join(REQUEST_DIR, `${item.pid}.json`);
const seed = (i = item) => update((s) => { s.groups = [{ id: "g", createdAt: new Date().toISOString(), items: [i] }]; });
const saved = () => load().groups[0]?.items[0];
const script = (name: string, body: string) => writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });

beforeEach(() => {
	rmSync(home, { recursive: true, force: true });
	mkdirSync(home);
	writeFileSync(file, "{}\n");
	process.env.PATH = `${home}:${originalPath}`;
});
after(() => { process.env.PATH = originalPath; rmSync(home, { recursive: true, force: true }); });

test("a missing or mismatched Pi ack cannot authorize a close or replace the saved session", async () => {
	for (const wrong of [null, { itemId: "other" }, { groupId: "other" }, { pid: 10 }, { identity: "other" }, { sessionId: "other" }, { sessionFile: "/other" }]) {
		seed();
		if (wrong) writeFileSync(ackPath, JSON.stringify({ ...ack, ...wrong }));
		await reap("g", 100, () => assert.fail("unverified close"));
		assert.equal(saved().sessionId, item.sessionId);
		assert.equal(saved().title, "work");
		assert.equal(saved().interrupted, undefined);
		assert.equal(saved().status, "stashed");
	}
	seed();
	writeFileSync(ackPath, JSON.stringify(ack));
	const closed: string[] = [];
	await reap("g", 100, (ids) => { closed.push(...ids); return []; });
	assert.deepEqual(closed, ["T"]);
	assert.equal(saved().title, "verified");
	assert.equal(saved().interrupted, true);
	assert.equal(existsSync(ackPath), false);
});

test("a reboot recovers pending work once, even before the original timeout", () => {
	seed();
	writeFileSync(requestPath, JSON.stringify(ack));
	const open = { ghostty: "old", seenAt: new Date().toISOString(), items: [item], previous: [] };
	saveClosed(open, "new");
	assert.equal(load().groups.flatMap((g) => g.items).length, 1);
	assert.equal(saved().status, "stashed");
	assert.equal(saved().pid, undefined);
	assert.equal(existsSync(requestPath), false);
	assert.equal(remove([item.id]), 1);
});

test("watchdog respects live requests, reconciles expired acks, leaves newer requests alone", () => {
	seed();
	writeFileSync(ackPath, JSON.stringify(ack));
	writeFileSync(requestPath, JSON.stringify({ itemId: "other" }));
	reconcilePending("same");
	assert.equal(saved().status, "pending");
	update((s) => { s.groups[0].pendingUntil = 1; });
	reconcilePending("same");
	assert.equal(saved().title, "verified");
	assert.equal(saved().status, "stashed");
	assert.equal(existsSync(requestPath), true);
	seed({ ...item, pid: process.pid });
	update((s) => { s.groups[0].pendingUntil = 1; });
	reconcilePending("same");
	assert.equal(load().groups.length, 0);
});

test("a stopped SSH session survives a verification outage and restores on retry", async () => {
	seed({ ...item, remote });
	script("ssh", `case "$(cat)" in
		*poll*) echo '${JSON.stringify({ done: true, ack })}' ;;
		*exists*) exit 1 ;;
		*) echo '{}' ;;
	esac`);
	assert.equal(checkSession(saved()), "unavailable");
	await reap("g", 100, () => assert.fail("unverified close"));
	assert.equal(saved().title, "verified");
	assert.equal(saved().status, "stashed");
	assert.deepEqual(restore(["i"], () => assert.fail()).unavailable, ["verified"]);
	script("ssh", `echo '{"exists":false}'`);
	assert.deepEqual(restore(["i"], () => assert.fail()).missing, ["verified"]);
	script("ssh", `echo '{"exists":true,"directory":false}'`);
	assert.deepEqual(restore(["i"], () => assert.fail()).missingDirs, [`box:${home}`]);
	script("ssh", `echo '{"exists":true}'`);
	assert.deepEqual(restore(["i"], () => {}).restored, ["verified"]);
});

test("only the local descriptor is used, including across repeated probe outages", () => {
	const data = { cwd: "/project", remote: { host: "other", argv: ["other"], localCwd: "/" } };
	assert.deepEqual(probeResult(remote, data), { remote, cwd: "/project" });
	writeFileSync(join(home, "config.json"), JSON.stringify({ remoteHosts: ["box"] }));
	script("lsof", "echo 'n127.0.0.1:2345->127.0.0.1:22'");
	script("ssh", `echo '${JSON.stringify(data)}'`);
	const tab = { windowId: "w", windowIndex: 0, id: "t", name: "box", selected: true, terminals: [{ id: "T", tty: "ttys901", cwd: home }] };
	const key = "B8888888-FFFF-4000-8000-000000000001";
	const record = (previous: Item[], login = key, manual = false) => {
		const leader = { pid: 41, ppid: 1, pgid: 41, tpgid: 41, tty: "ttys901", args: `node --no-warnings ${process.cwd()}/src/cli.ts _ssh ${login} box` };
		const ssh = { ...leader, pid: 99999991, ppid: 41, args: "ssh box" };
		return classifyTab(tab, [leader, ssh], new Map(), { previous, record: !manual, probeAgeMs: 0 });
	};
	let previous = record([]).tabItems;
	assert.deepEqual(previous[0].remote, remote);
	script("ssh", "exit 1");
	for (let n = 0; n < 3; n++) previous = record(previous).tabItems;
	assert.equal(previous[0].scrollbackId, key);
	assert.equal(previous[0].cwd, "/project");
	assert.equal(previous[0].kind, "shell");
	assert.ok(record(previous, key, true).skip);
	assert.ok(classifyTab(tab, [], new Map(), { force: true }).skip);
	assert.equal(classifyTab(tab, [], new Map(), { record: true, previous }).tabItems[0].scrollbackId, key);
	assert.equal(record(previous, key.replace(/1$/, "2")).tabItems[0].kind, "command");
	script("ssh", `echo '{"skip":"remote program is busy"}'`);
	assert.equal(record(previous).tabItems[0].kind, "command");
});

test("damaged, unsupported and unreadable stashes fail closed without rewriting either copy", () => {
	const path = join(home, "stash.json");
	const md = join(home, "stash.md");
	assert.deepEqual(load().groups, []);
	writeFileSync(md, "last good");
	for (const bad of ["{", "null", '{"version":2,"groups":[]}', '{"version":1,"groups":[{}]}']) {
		writeFileSync(path, bad);
		assert.throws(() => rename("g", "x"), /cannot read/);
		assert.equal(readFileSync(path, "utf8"), bad);
	}
	rmSync(path); mkdirSync(path);
	assert.throws(() => rename("g", "x"), /cannot read/);
	assert.equal(readFileSync(md, "utf8"), "last good");
});

test("invalid stash arguments never inspect Ghostty or create a stash", () => {
	script("ps", `touch '${home}/inspected'`);
	for (const args of [["--tabs"], ["--dryrun"], ["--note", "--dry-run"], ["--tabs", ""], ["--tabs", "t,"],
		["--tabs", "t", "--all"], ["--this", "--others"], ["--all", "--all"], ["--from-pid", "0"], ["--timeout", "NaN"], ["--timeout", "-1"], ["all"]]) {
		const r = spawnSync(process.execPath, ["src/cli.ts", "stash", ...args], { encoding: "utf8" });
		assert.equal(r.status, 1, args.join(" "));
		assert.match(r.stderr, /oneterm stash:/);
	}
	assert.ok(!existsSync(join(home, "inspected")) && !existsSync(join(home, "stash.json")));
});

test("a real CLI stash closes only the selected idle terminal, never the running script", () => {
	const tabs = ["build", "idle", "other"].map((id, n) => ({ windowId: "w", windowIndex: 0, id, name: id, selected: !n,
		terminals: [{ id: `term-${id}`, tty: `/dev/ttys90${n}`, cwd: home }] }));
	script("ps", `case "$*" in
		*comm=*) echo '99999990 /Applications/Ghostty.app/Contents/MacOS/ghostty' ;;
		*lstart=*) echo 'start' ;;
		*) echo '99999991 1 99999991 99999991 ttys900 bash build.sh
99999992 1 99999992 99999992 ttys901 -zsh
99999993 1 99999993 99999993 ttys902 -zsh' ;;
	esac`);
	const log = join(home, "closed");
	script("osascript", `if [ "$5" = null ]; then echo '${JSON.stringify(tabs)}'; else echo "$5" >> '${log}'; echo '[]'; fi`);
	const run = (...args: string[]) => {
		const r = spawnSync(process.execPath, ["src/cli.ts", "stash", "--tabs", "build,idle", "--json", ...args], { encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
		const result = JSON.parse(r.stdout);
		assert.equal(result.tabs, 1);
		assert.equal(result.skipped[0].reason, "running bash");
	};
	run("--dry-run");
	assert.equal(existsSync(log), false);
	assert.equal(load().groups.length, 0);
	run();
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), ["term-idle"]);
	assert.equal(saved().terminalId, "term-idle");
	assert.ok(saved().splitId);
});

test("no agent is started in a fallback directory; an unavailable project remains saved", () => {
	for (const cwd of [join(home, "missing"), file]) {
		const busy = { ...item, cwd, interrupted: true, status: "stashed" as const };
		seed(busy);
		assert.throws(() => spec(busy), /directory unavailable/);
		assert.deepEqual(restore([item.id], () => assert.fail()).missingDirs, [cwd]);
		assert.equal(saved().id, item.id);
	}
});

test("a new capture never inherits an earlier split id", () => {
	const first = captureGroup([{ ...item }, { ...item, id: "j" }]);
	const second = captureGroup([{ ...first.items[0], id: "k" }]);
	assert.ok(first.items[0].splitId);
	assert.equal(first.items[0].splitId, first.items[1].splitId);
	assert.notEqual(second.items[0].splitId, first.items[0].splitId);
});

test("split identity survives moves and reused tab ids in legacy stashes", () => {
	const shell = { ...item, kind: "shell" as const, status: "stashed" as const };
	update((s) => { s.groups = [
		{ id: "g1", createdAt: "2026-01-01", items: [shell, { ...shell, id: "j" }] },
		{ id: "g2", createdAt: "2026-01-02", items: [{ ...shell, id: "k" }] },
	]; });
	move(["j"], "g2");
	let sizes: number[] = [];
	restore(["i", "j", "k"], (tabs) => { sizes = tabs.map((t) => t.length); });
	assert.deepEqual(sizes, [2, 1]);
});

test("command arguments stay local even when the terminal title repeats them", () => {
	seed({ ...item, kind: "command", status: "stashed", title: "curl SECRET", command: "curl SECRET", scrollbackId: "PRIVATE" });
	assert.doesNotMatch(JSON.stringify(pageGroups()), /SECRET|PRIVATE|restoreCommand/);
	assert.equal(spec(saved()).input, "curl SECRET");
	assert.doesNotMatch(JSON.stringify(restore([item.id], () => {})), /SECRET/);
});

test("a failed early reply doesn't skip a later stash or duplicate work on resend", async () => {
	const actions = [{ id: "1", type: "restore" as const }, { id: "2", type: "stash" as const }];
	const handled = new Map();
	const ran: string[] = [], replies: string[] = [];
	const run = (a: { id: string }) => ran.push(a.id);
	await assert.rejects(processBatch(actions, handled, run, async (id) => {
		if (id === "1") throw Error("offline");
		replies.push(id);
	}), /offline/);
	assert.deepEqual(ran, ["1", "2"]);
	assert.deepEqual(replies, ["2"]);
	await processBatch(actions, handled, run, async (id) => replies.push(id));
	assert.deepEqual(ran, ["1", "2"]);
	assert.deepEqual(replies, ["2", "1", "2"]);
});
