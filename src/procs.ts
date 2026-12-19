import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validKey } from "./scrollback.ts";
import { LIVE_DIR, readJson, shellQuote } from "./store.ts";
import { nativeAgents } from "./agents.ts";

export interface Proc {
	pid: number;
	ppid: number;
	pgid: number;
	tpgid: number;
	tty: string;
	args: string;
}

export interface LivePi {
	pid: number;
	sessionId: string;
	sessionFile: string | null;
	cwd: string;
	name: string | null;
	kind?: "pi" | "claude" | "codex";
	identity?: string;
	/** What the session is doing: "busy", "idle", and so on, from Claude Code's and Codex's hooks or pi's oneterm extension. */
	phase?: string;
	/** Claude Code and Codex only, from their hooks: the last exchange. */
	lastUser?: string;
	lastAssistant?: string;
}

export type Foreground =
	| { kind: "unknown" }
	| { kind: "phrixus"; link: string; shell: number }
	| { kind: "shell"; cwd?: string }
	| { kind: "pi"; pid: number; live: LivePi }
	| { kind: "claude"; pid: number; live: LivePi }
	| { kind: "codex"; pid: number; live: LivePi }
	| { kind: "pi-unregistered"; pid: number; command: string }
	| { kind: "agent-unregistered"; agent: "claude" | "codex"; command: string }
	/** `command` is quoted to type back in; `args` is ps's flat line, which parseSsh reads. */
	| { kind: "ssh"; command: string; args: string; pid: number; scrollbackId?: string }
	| { kind: "command"; command: string; pid: number };

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "nu"]);
const SSH_WRAPPER = ` --no-warnings ${fileURLToPath(new URL("./cli.ts", import.meta.url))} _ssh `;
const ARGV_SCRIPT = new URL("../support/argv.py", import.meta.url).pathname;

/**
 * A process's command line, quoted so a shell runs it again as it was. ps joins argv
 * with spaces, so `ssh host "if a; then b; fi"` comes back as shell syntax that fails
 * to parse. Read the real argv instead, and fall back to ps's line if that fails or
 * doesn't match it (the pid was reused).
 */
export function commandLine(proc: Pick<Proc, "pid" | "args">): string {
	try {
		const out = execFileSync("python3", ["-I", ARGV_SCRIPT, String(proc.pid)], { encoding: "utf8", timeout: 3_000 });
		const argv = (JSON.parse(out) as Record<string, string[] | null>)[String(proc.pid)];
		if (argv?.length && argv.join(" ") === proc.args) return argv.map(shellQuote).join(" ");
	} catch {}
	return proc.args;
}

export function snapshot(): Proc[] {
	const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,tty=,args="], { encoding: "utf8", maxBuffer: 32 << 20 });
	return out
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/);
			if (!m) return null;
			return { pid: +m[1], ppid: +m[2], pgid: +m[3], tpgid: +m[4], tty: m[5], args: m[6] };
		})
		.filter((p): p is Proc => p !== null);
}

export function livePis(): Map<number, LivePi> {
	const map = new Map<number, LivePi>();
	let files: string[] = [];
	try {
		files = readdirSync(LIVE_DIR);
	} catch {}
	for (const f of files) {
		if (!f.endsWith(".json")) continue;
		const live = readJson<LivePi>(join(LIVE_DIR, f));
		if (live && alive(live.pid)) map.set(live.pid, live);
	}
	for (const agent of nativeAgents()) map.set(agent.pid, agent);
	return map;
}

export function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function programName(args: string) {
	const first = args.split(/\s+/)[0] ?? "";
	return first.replace(/^-/, "").split("/").pop() ?? "";
}

/** `claude -p`, `pi -p` and `codex exec` are one-shot runs another program started, not sessions to stash. */
function headless(args: string) {
	const words = args.split(/\s+/);
	if (programName(args) === "codex") return words[1] === "exec" || words[1] === "e";
	return words.includes("-p") || words.includes("--print");
}

/** What is in the foreground on a tty: an idle shell, a pi session, ssh, or some other program. */
export function foreground(tty: string, procs: Proc[], live: Map<number, LivePi>): Foreground {
	const name = tty.replace(/^\/dev\//, "");
	const onTty = procs.filter((p) => p.tty === name);
	const tpgid = onTty.find((p) => p.tpgid > 0)?.tpgid;
	const group = onTty.filter((p) => p.pgid === tpgid);
	// oneterm itself, run from a shell in this tab, counts as that shell.
	if (group.length === 1 && group[0].pid === process.pid) return { kind: "shell" };
	if (!group.length) return { kind: "unknown" };

	const registered = group.find((p) => live.has(p.pid));
	if (registered) {
		const agent = live.get(registered.pid)!;
		return { kind: agent.kind ?? "pi", pid: registered.pid, live: agent };
	}

	const leader = group.find((p) => p.pid === tpgid) ?? group[0];
	const program = programName(leader.args);
	if (program === "autossh" && leader.args.includes(" phrixus ") && leader.args.includes("/usr/local/sbin/phx-shell")) {
		// Never save the raw autossh command or force-close an older shortcut
		// whose tab watcher would kill the live session.
		const link = leader.args.match(/ phrixus : oneterm-phrixus:([a-f\d-]+); /i)?.[1];
		return { kind: "phrixus", link: link ?? "", shell: leader.ppid };
	}
	// The recorder leads the foreground group, but only the actual ssh child
	// owns the connection. Never guess from another process on the same tty.
	if (program === "node" && leader.args.includes(SSH_WRAPPER)) {
		const key = leader.args.split(SSH_WRAPPER)[1].split(" ")[0];
		const ssh = group.find((p) => p.ppid === leader.pid && programName(p.args) === "ssh");
		if (ssh && validKey(key)) return { kind: "ssh", pid: ssh.pid, args: ssh.args, command: commandLine(ssh), scrollbackId: key };
	}
	// A shell name alone doesn't distinguish a prompt from `bash build.sh` or `sh -c …`.
	if (group.length === 1 && SHELLS.has(program) && leader.args.split(/\s+/).slice(1).every(
		(arg) => /^(?:-[il]+|--login|--interactive)$/.test(arg),
	)) return { kind: "shell" };
	const sessions = group.filter((p) => !headless(p.args));
	const command = commandLine(leader);
	if (sessions.some((p) => programName(p.args) === "pi")) return { kind: "pi-unregistered", pid: leader.pid, command };
	const native = sessions.map((p) => programName(p.args)).find((name) => name === "claude" || name === "claude.exe" || name === "codex");
	if (native) return { kind: "agent-unregistered", agent: native === "codex" ? "codex" : "claude", command };
	if (program === "ssh" || program === "mosh") return { kind: "ssh", command, args: leader.args, pid: leader.pid };
	return { kind: "command", command, pid: leader.pid };
}
