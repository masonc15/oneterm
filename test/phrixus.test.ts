import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "oneterm-phrixus-"));
const dir = join(home, "phrixus");
process.env.ONETERM_HOME = home;
process.env.PATH = `${home}:${process.env.PATH}`;
mkdirSync(dir);
writeFileSync(join(home, "config.json"), JSON.stringify({ remoteHosts: ["phrixus"] }));
after(() => rmSync(home, { recursive: true, force: true }));
const { classifyTab } = await import("../src/stash.ts");
const { saveClosed } = await import("../src/closed.ts");
const { spec, restore } = await import("../src/restore.ts");
const { load } = await import("../src/store.ts");
const { pageGroups } = await import("../src/agent.ts");
const { confirmed, disarm, protectSession, SessionMonitor } = await import("../src/phrixus.ts");

const session = { name: "1", identity: "101-300", link: "B8888888-FFFF-4000-8000-000000000001" };
const reg = { ...session, shell: 41, cwd: "/work" };
const register = (link: string) => writeFileSync(join(dir, link), JSON.stringify({ ...reg, link }));
const tab = { id: "t", name: "test", selected: true, windowId: "w", windowIndex: 0, terminals: [{ id: "T", tty: "ttys900", cwd: home }] };
function classify(link: string, ppid = 41) {
	const args = `autossh -M 0 -q -t phrixus : oneterm-phrixus:${link}; if sudo -n -l /usr/local/sbin/phx-shell`;
	return classifyTab(tab, [{ pid: 99999990, pgid: 99999990, tpgid: 99999990, tty: "ttys900", ppid, args }], new Map(), { force: true });
}
function reply(identity: string, clients: number, keep = true) {
	writeFileSync(join(home, "ssh"), `#!/bin/sh\necho '${JSON.stringify({ identity, clients, cwd: "/work", keep, detached: session.link })}'\n`, { mode: 0o700 });
}

test("one read-only listing checks every saved server without exposing its labels", async () => {
	const { readFileSync } = await import("node:fs");
	const calls = join(home, "calls");
	const two = { ...session, name: "two", identity: "202-400", link: session.link.replace(/1$/, "2") };
	const both = [session, two];
	writeFileSync(join(home, "ssh"), `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
echo '  name=1\tpid=101\tcreated=300\tclients=0\tcwd=private\tclients=1'
echo '  name=two\tpid=202\tcreated=400\tclients=2'
`, { mode: 0o700 });
	const monitor = new SessionMonitor();
	await monitor.refresh([]);
	assert.equal(monitor.status(session).state, "unknown");
	await Promise.all([monitor.refresh(both), monitor.refresh(both)]);
	await monitor.refresh([two, session]);
	assert.equal(monitor.status(session).state, "detached");
	assert.equal(monitor.status(two).state, "attached");
	assert.equal(monitor.status({ ...session, identity: "101-301" }).state, "gone");
	assert.equal(monitor.status({ ...two, name: "missing" }).state, "gone");
	assert.match(readFileSync(calls, "utf8"), /^[^\n]+ phrixus zmx list\n$/);
	assert.doesNotMatch(JSON.stringify(monitor.status(session)), /private|101-300|B8888888/);
	for (const [script, state] of [["exit 1", "unknown"], ["echo nonsense", "unknown"], ["exit 0", "gone"]]) {
		writeFileSync(join(home, "ssh"), `#!/bin/sh\n${script}\n`);
		const check = new SessionMonitor();
		await check.refresh(both);
		assert.equal(check.status(session).state, state);
	}
});

test("shortcut registrations belong to one shell and login, even under --force", () => {
	assert.ok(classify(session.link).skip);
	register(session.link);
	assert.ok(classify(session.link, 55).skip);
	assert.ok(classify("old-shortcut").skip);
	const item = classify(session.link).tabItems[0];
	assert.deepEqual(item.phrixus, session);
	assert.equal(item.status, "stashed");
	assert.equal(item.command, undefined);
	assert.equal(spec({ ...item, interrupted: true }).input, "ONETERM_PHX_ID=101-300 phrixus 1\n");
	for (const name of ["ls", "kill", "a; touch file", "-x", "../other"]) {
		assert.throws(() => spec({ ...item, phrixus: { ...session, name } }), /invalid phrixus/);
	}
	disarm(session);
	assert.ok(classify(session.link).skip);
});

test("crash snapshots retain one live session, not its contents; restores require an exact detached server", () => {
	register(session.link);
	const item = classify(session.link).tabItems[0];
	reply(session.identity, 0);
	const open = { ghostty: "old", seenAt: new Date().toISOString(), items: [item], previous: [{ ...item, terminalId: "other" }] };
	const saved = saveClosed(open)!;
	assert.equal(saved.items.length, 1);
	assert.equal(saveClosed(open), null);
	assert.doesNotMatch(JSON.stringify(pageGroups()), /101-300|B8888888|PHX_SESSION|autossh/);
	const ids = [saved.items[0].id];
	for (const [identity, clients] of [["202-400", 0], [session.identity, 1]] as const) {
		reply(identity, clients);
		assert.deepEqual(restore(ids, () => assert.fail("must not attach")).unavailable, [item.title]);
		assert.equal(load().groups.length, 1);
	}
	reply("202-400", 0);
	assert.equal(protectSession(session), false);
	reply(session.identity, 1, false);
	assert.equal(protectSession(session), false);
	reply(session.identity, 1);
	assert.equal(protectSession(session), true);
	assert.equal(confirmed(session, session.link.replace(/1$/, "2"), Date.now()), false);
	reply(session.identity, 0);
	const result = restore(ids, (tabs) => {
		const input = tabs[0][0].input!;
		const link = input.match(/^ONETERM_PHX_LINK=([a-f0-9-]{36}) ONETERM_PHX_ID=101-300 phrixus 1\n$/)?.[1];
		assert.ok(link && link !== session.link);
		register(link);
	});
	assert.deepEqual(result.restored, [item.title]);
	assert.equal(load().groups.length, 0);
});
