import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
process.env.ONETERM_HOME = mkdtempSync(join(tmpdir(), "oneterm-unit-"));
const { foreground, commandLine } = await import("../src/procs.ts");
const { restoreCommand, config, RESUME_PROMPT } = await import("../src/store.ts");
const { parseSsh } = await import("../src/agents.ts");
import type { Item } from "../src/store.ts";

const item: Item = { id: "test", title: "test", kind: "claude", cwd: "/work/project with 'quotes'", status: "stashed", tabKey: "test", sessionId: "exact-id" };
test("exact resume commands", () => {
	assert.equal(restoreCommand(item), "claude --resume exact-id");
	assert.equal(restoreCommand({ ...item, kind: "codex" }), "codex --no-daemon resume exact-id");
	assert.equal(restoreCommand({ ...item, kind: "pi", sessionFile: "/work/session.jsonl" }), "pi --session /work/session.jsonl");
});
test("restoring an agent that stopped mid-task tells it to continue", () => {
	const busy = { ...item, interrupted: true };
	assert.equal(restoreCommand(busy, { resume: true }), `claude --resume exact-id '${RESUME_PROMPT}'`);
	assert.equal(restoreCommand({ ...busy, kind: "codex" }, { resume: true }), `codex --no-daemon resume exact-id '${RESUME_PROMPT}'`);
	assert.equal(restoreCommand({ ...busy, kind: "pi", sessionFile: "/work/session.jsonl" }, { resume: true }), `PI_PROCESSES_RESTORE=exact-id pi --session /work/session.jsonl '${RESUME_PROMPT}'`);
	const remote = restoreCommand({ ...busy, remote: { host: "devbox", argv: ["-t", "devbox"], localCwd: "/tmp" } }, { resume: true });
	assert.ok(remote?.includes("exec claude --resume exact-id ") && remote.includes("Continue where you left off."));
	// One that had finished starts idle, and the command shown in lists stays short.
	assert.equal(restoreCommand(item, { resume: true }), "claude --resume exact-id");
	assert.equal(restoreCommand(busy), "claude --resume exact-id");
	assert.equal(restoreCommand({ ...busy, kind: "command", command: "npm run dev" }, { resume: true }), "npm run dev");
});
test("only an actual local pi restore requests process recovery, including idle sessions", () => {
	const pi = { ...item, kind: "pi" as const, sessionFile: "/work/a b.jsonl" };
	const plain = "pi --session '/work/a b.jsonl'";
	assert.equal(restoreCommand(pi), plain);
	assert.equal(restoreCommand(pi, { resume: true }), `PI_PROCESSES_RESTORE=exact-id ${plain}`);
	assert.equal(restoreCommand({ ...pi, sessionId: undefined }, { resume: true }), plain);
	assert.doesNotMatch(restoreCommand({ ...pi, remote: { host: "devbox", argv: ["devbox"], localCwd: "/tmp" } }, { resume: true })!, /PI_PROCESSES_RESTORE/);
});

test("the resume prompt can't be taken for the flags of a headless run", () => {
	const flags = ["-p", "--print", "--output-format", "--headless", "app-server", "exec", "e", "resume"];
	assert.deepEqual(RESUME_PROMPT.split(/\s+/).filter((w) => flags.includes(w)), []);
	assert.ok(!RESUME_PROMPT.includes("'"));
});
test("SSH is opt-in and does not guess a flattened command", () => {
	assert.equal(parseSsh("ssh devbox", "/tmp"), null);
	writeFileSync(join(process.env.ONETERM_HOME!, "config.json"), JSON.stringify({ remoteHosts: ["devbox"] }));
	assert.deepEqual(parseSsh("ssh -t -p 2222 devbox", "/tmp")?.argv, ["-t", "-p", "2222", "devbox"]);
	for (const s of ["ssh devbox pi", "ssh -o ControlMaster=auto devbox", "mosh devbox", "ssh other", "ssh -L 123:foo:456 devbox"])
		assert.equal(parseSsh(s, "/tmp"), null);
});
test("remote resume quotes both shell layers", () => {
	const command = restoreCommand({ ...item, remote: { host: "devbox", argv: ["-t", "devbox"], localCwd: "/tmp" } });
	assert.ok(command?.startsWith("ssh -t devbox 'bash -lc "));
	assert.ok(command?.includes("claude --resume exact-id"));
	assert.ok(command?.includes("cd -- "));
});
test("only a lone interactive shell counts as idle", () => {
	const p = { pid: 123, ppid: 1, pgid: 123, tpgid: 123, tty: "ttys999", args: "-zsh" };
	for (const args of ["-zsh", "/bin/bash -il", "fish --login"]) assert.equal(foreground(p.tty, [{ ...p, args }], new Map()).kind, "shell");
	for (const args of ["bash build.sh", "sh -c make", "zsh -lic task", "fish --command run"])
		assert.equal(foreground(p.tty, [{ ...p, args }], new Map()).kind, "command");
	assert.equal(foreground(p.tty, [p, { ...p, pid: 124, args: "make" }], new Map()).kind, "command");
});

test("registered foreground keeps its agent kind", () => {
	const p = { pid: 123, ppid: 1, pgid: 123, tpgid: 123, tty: "ttys999", args: "codex" };
	const live = { pid: 123, kind: "codex" as const, sessionId: "exact", sessionFile: "/s", cwd: "/tmp", name: null, identity: "start" };
	assert.equal(foreground("/dev/ttys999", [p], new Map([[123, live]])).kind, "codex");
	assert.equal(foreground("/dev/ttys999", [p], new Map()).kind, "agent-unregistered");
	assert.equal(foreground("/dev/ttys999", [{ ...p, args: "ssh devbox" }], new Map()).kind, "ssh");
	assert.equal(config().remoteHosts[0], "devbox");
});
test("a stashed command keeps the quoting of its arguments", async () => {
	const { spawn, execFileSync } = await import("node:child_process");
	const body = "if true; then echo 'it ran'; fi";
	const child = spawn("perl", ["-e", "sleep 30", "--", body], { stdio: "ignore" });
	try {
		await new Promise((r) => setTimeout(r, 200));
		const args = execFileSync("ps", ["-o", "args=", "-p", String(child.pid)], { encoding: "utf8" }).trim();
		assert.equal(args, `perl -e sleep 30 -- ${body}`);
		const command = commandLine({ pid: child.pid!, args });
		assert.equal(command, `perl -e 'sleep 30' -- 'if true; then echo '\\''it ran'\\''; fi'`);
		// What zsh parses back out of it is the original argv.
		const back = execFileSync("zsh", ["-fc", `print -rl -- ${command}`], { encoding: "utf8" });
		assert.deepEqual(back.trimEnd().split("\n"), ["perl", "-e", "sleep 30", "--", body]);
		// A reused pid running something else keeps ps's line.
		assert.equal(commandLine({ pid: child.pid!, args: "other" }), "other");
	} finally {
		child.kill();
	}
});
test("a headless agent run by another program is just that program", () => {
	const tool = { pid: 200, ppid: 1, pgid: 200, tpgid: 200, tty: "ttys999", args: "bun /bin/engineering-notebook summarize --all" };
	for (const args of ["claude --safe-mode -p --model x", "codex exec do it", "pi --print hi"]) {
		const child = { ...tool, pid: 201, ppid: 200, args };
		assert.equal(foreground("/dev/ttys999", [tool, child], new Map()).kind, "command");
	}
	const session = { ...tool, pid: 201, ppid: 200, args: "claude --resume x" };
	assert.equal(foreground("/dev/ttys999", [tool, session], new Map()).kind, "agent-unregistered");
});
