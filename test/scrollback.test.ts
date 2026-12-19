import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Item } from "../src/store.ts";

const home = mkdtempSync(join(tmpdir(), "oneterm-ssh-"));
process.env.ONETERM_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { Scrollback, pruneTails, readTail, keepForRestore } = await import("../src/scrollback.ts");
const { foreground } = await import("../src/procs.ts");
const { spec, remove } = await import("../src/restore.ts");
const { saveClosed } = await import("../src/closed.ts");
const { restoreCommand } = await import("../src/store.ts");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(home, "scrollback");
const key = "B8888888-FFFF-4000-8000-000000000001";
const other = "B8888888-FFFF-4000-8000-000000000002";
const shell: Item = { id: "i-test", kind: "shell", status: "stashed", cwd: "/work/a b", title: "test", tabKey: "tab", terminalId: "term",
	remote: { host: "nuada", argv: ["nuada"], localCwd: "/tmp" }, scrollbackId: key };

test("only printable shell output survives split escape sequences and redraws", () => {
	const tail = new Scrollback();
	const stream = "\x1b]52;c;hidden\x07\x1b[32m❯\x1b[0m pwd\r\n/work\r\n" +
		"\x1b]0;title\x1b\\\x1bPsecret\x1b\\\x1b[?1049hfullscreen\n\x1b[?1049l" +
		"loading 1%\rready\x1b[K\r\nabc\bX\x07";
	for (const b of Buffer.from(stream)) tail.push(Buffer.from([b]));
	assert.equal(tail.text(), "❯ pwd\n/work\nready\nabX");
});

test("keep the last 200 lines and at most 64 KiB without splitting Unicode", () => {
	const tail = new Scrollback();
	tail.push(Buffer.from(Array.from({ length: 230 }, (_, i) => `line ${i}\r\n`).join("")));
	assert.equal(tail.text().split("\n").length, 200);
	assert.ok(tail.text().startsWith("line 30\n"));
	tail.push(Buffer.from("界".repeat(30000) + "end"));
	assert.ok(Buffer.byteLength(tail.text()) <= 65536);
	assert.ok(tail.text().endsWith("界end"));
	assert.ok(!tail.text().includes("�"));
});

test("probe only the recorder's own ssh child on the correct tty", () => {
	const p = { pid: 41, ppid: 1, pgid: 41, tpgid: 41, tty: "ttys901", args: `/bin/node --no-warnings ${root}/src/cli.ts _ssh ${key} nuada` };
	const ssh = { ...p, args: "ssh nuada", pid: 9999991, ppid: 41 };
	const otherSsh = { ...ssh, pid: 9999992, ppid: 7 };
	const fg = foreground(p.tty, [otherSsh, p, ssh], new Map());
	assert.equal(fg.kind, "ssh");
	assert.equal(fg.pid, ssh.pid);
	assert.equal(fg.scrollbackId, key);
	assert.equal(foreground(p.tty, [p, otherSsh, { ...ssh, tty: "ttys902" }], new Map()).kind, "command");
});

test("only an actual remote shell restore passes a valid key to the local wrapper", () => {
	assert.equal(spec(shell).input, `ONETERM_SCROLLBACK=${key} ${restoreCommand(shell)}\n`);
	assert.ok(!restoreCommand(shell)!.includes(key));
	assert.equal(spec({ ...shell, remote: undefined }).input, undefined);
	assert.doesNotMatch(spec({ ...shell, kind: "claude", sessionId: "id" }).input!, /ONETERM_SCROLLBACK/);
	for (const scrollbackId of [undefined, "../../config.json", "a; echo bad"]) {
		assert.equal(spec({ ...shell, scrollbackId }).input, `${restoreCommand(shell)}\n`);
		assert.equal(readTail(scrollbackId), "");
	}
});

test("previous crash snapshot retains a private file, not its text; delete and expiry clean up", () => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const id of [key, other]) {
		writeFileSync(join(dir, id), `private-${id}\x1b\x07\u009b\r`, { mode: 0o600 });
		utimesSync(join(dir, id), 1, 1);
	}
	const group = saveClosed({ ghostty: "old", seenAt: new Date().toISOString(), items: [], previous: [shell] })!;
	assert.equal(group.items[0].scrollbackId, key);
	for (const file of ["stash.json", "stash.md", "history.jsonl"]) assert.doesNotMatch(readFileSync(join(home, file), "utf8"), /private-/);
	pruneTails([{ ...shell, scrollbackId: other }]);
	assert.equal(readTail(key), `private-${key}`);
	assert.equal(readTail(other), `private-${other}`);
	keepForRestore(other);
	pruneTails([]);
	assert.ok(existsSync(join(dir, other)));
	utimesSync(join(dir, other), 1, 1);
	pruneTails([]);
	assert.equal(readTail(other), "");
	assert.equal(remove([group.items[0].id]), 1);
	assert.equal(readTail(key), "");
});

test("interactive zsh passes live bytes through, replays as output, and bypasses other hosts and commands", () => {
	const fake = join(home, "bin");
	mkdirSync(fake);
	mkdirSync(join(home, "workspace"));
	symlinkSync(root, join(home, "workspace/oneterm"));
	writeFileSync(join(fake, "ssh"), `#!/bin/sh
[ -t 0 ] || exit 40
[ -z "$ONETERM_SCROLLBACK" ] || exit 41
printf '\\033[32mlive %s\\033[0m\\n' "$1"
exit 23\n`, { mode: 0o700 });
	const run = (cmd: string) => execFileSync("/usr/bin/script", ["-q", "/dev/null", "/bin/zsh", "-fic",
		`source support/ssh.zsh; ssh() { oneterm_ssh nuada "$@"; }; ${cmd.trim()}; print status=$?`], {
		cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000,
		env: { ...process.env, HOME: home, TERM_PROGRAM: "ghostty", PATH: `${fake}:${dirname(process.execPath)}:${process.env.PATH}` },
	});
	const live = run("ssh nuada");
	assert.match(live, /\x1b\[32mlive nuada\x1b\[0m/);
	assert.match(live, /status=23/);
	const files = readdirSync(dir);
	assert.equal(files.length, 1);
	assert.equal(readTail(files[0]), "live nuada");
	assert.equal(statSync(join(dir, files[0])).mode & 0o777, 0o600);
	run("ssh elsewhere; ssh nuada docker ps; ssh -t nuada top; ssh nuada > /dev/null");
	assert.deepEqual(readdirSync(dir), files);
	const text = `$(touch ${home}/must-not-run)\nsecond line`;
	writeFileSync(join(dir, files[0]), text);
	const replay = run(spec({ ...shell, scrollbackId: files[0] }).input!);
	assert.match(replay, /Previous SSH session[\s\S]*touch [\s\S]*second line[\s\S]*End of saved output[\s\S]*live -t/);
	assert.equal(existsSync(join(home, "must-not-run")), false);
	const fresh = readdirSync(dir).find((name) => name !== files[0])!;
	assert.equal(readTail(fresh), `${text}\nlive -t`);
});
