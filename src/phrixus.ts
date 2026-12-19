import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { instance } from "./ghostty.ts";
import { alive } from "./procs.ts";
import { validKey } from "./scrollback.ts";
import { config, HOME, readJson, validPhrixusName as validName, writeAtomic, type Item, type PhrixusSession as Session } from "./store.ts";

const DIR = join(HOME, "phrixus");
interface Status { identity: string; clients: number; cwd: string; keep: boolean; detached?: string }
interface Registration extends Session { shell: number; cwd: string }

export type LiveState = "detached" | "attached" | "gone" | "unknown";
const ssh = promisify(execFile);

// Read the built-in fields only, never a similarly named user label. An
// unrecognized listing is a failed check, not evidence the servers are gone.
export function parseListing(list: string) {
	const servers = new Map<string, { identity: string; attached: boolean }>();
	for (const line of list.trim().split("\n")) {
		if (!line) continue;
		const fields = new Map<string, string>();
		for (const part of line.trim().split("\t")) {
			const [key, value] = part.split("=", 2);
			if (!fields.has(key)) fields.set(key, value);
		}
		const name = fields.get("name");
		const identity = `${fields.get("pid")}-${fields.get("created")}`;
		const clients = fields.get("clients");
		if (!name || servers.has(name) || !/^\d+-\d+$/.test(identity) || !clients || !/^\d+$/.test(clients))
			throw Error("unexpected zmx listing");
		servers.set(name, { identity, attached: Number(clients) > 0 });
	}
	return servers;
}

/** One asynchronous read per interval, regardless of the number of saved sessions.
 * This is only a display hint. Restore still checks the original server twice. */
export class SessionMonitor {
	private servers?: ReturnType<typeof parseListing>;
	private checkedAt = 0;
	private retryAt = 0;
	private checking = false;
	private selection = "";

	async refresh(sessions: Session[]) {
		const selection = sessions.map((s) => s.link).sort().join(",");
		if (selection !== this.selection) {
			this.selection = selection;
			this.servers = undefined;
			this.checkedAt = this.retryAt = 0;
		}
		if (!selection || this.checking || Date.now() < this.retryAt) return;
		const first = !this.checkedAt;
		this.checking = true;
		try {
			if (!config().remoteHosts.includes("phrixus")) throw Error("host disabled");
			const { stdout } = await ssh("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "phrixus", "zmx list"], { timeout: 8000 });
			if (this.selection === selection) this.servers = parseListing(stdout);
		} catch { this.servers = undefined; }
		finally {
			if (this.selection === selection) {
				this.checkedAt = Date.now();
				// The first check can race the closing tab's SSH disconnect.
				const disconnecting = first && sessions.some((s) => this.status(s).state === "attached");
				this.retryAt = this.checkedAt + (disconnecting ? 3000 : 30_000);
			}
			this.checking = false;
		}
	}

	status(session: Session): { state: LiveState; checkedAt: number } {
		const row = this.servers?.get(session.name);
		const state = !this.servers ? "unknown" : row?.identity !== session.identity ? "gone" : row.attached ? "attached" : "detached";
		return { state, checkedAt: this.checkedAt };
	}
}

function control(action: "status" | "stash" | "close" | "crash", name: string, session?: Session): Status | null {
	if (!config().remoteHosts.includes("phrixus") || !validName(name)) return null;
	if (session && (!/^\d+-\d+$/.test(session.identity) || !validKey(session.link))) return null;
	try {
		const data = JSON.parse(execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "phrixus", "python3 ~/.oneterm/phrixus.py"], {
			input: JSON.stringify({ action, name, expected: session?.identity, link: session?.link }),
			encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 8000,
		}));
		if (data && /^\d+-\d+$/.test(data.identity) && (!session || session.identity === data.identity) &&
			Number.isInteger(data.clients) && typeof data.cwd === "string") return data;
	} catch { /* An unavailable host must never authorize a close or a fresh login. */ }
	return null;
}

/** Runs detached from the tty, replacing the shortcut's unconditional kill-on-close watcher. */
export async function watchPhrixus(shell: number, name: string, link: string, expected?: string) {
	if (!Number.isSafeInteger(shell) || shell <= 1 || !validName(name) || !validKey(link)) throw Error("invalid phrixus registration");
	const ghostty = instance();
	if (!ghostty) return;
	const path = join(DIR, link);
	mkdirSync(DIR, { recursive: true, mode: 0o700 });
	let session: Registration | undefined;
	let retryAt = 0, retries = 0;
	try {
		while (alive(shell)) {
			if (!session && Date.now() >= retryAt) {
				const row = control("status", name);
				retryAt = Date.now() + Math.min(30, 2 ** retries++) * 1000;
				if (row && row.clients > 0 && (!expected || row.identity === expected)) {
					session = { name, identity: row.identity, link, shell, cwd: row.cwd };
					writeAtomic(path, JSON.stringify(session));
				}
			}
			await delay(1000);
		}
		if (!session) return;
		// Ghostty tears down its terminals shortly before it exits. Give it a moment.
		await delay(1500);
		if (existsSync(path)) control(instance() === ghostty ? "close" : "crash", name, session);
	} finally { rmSync(path, { force: true }); }
}

/** Only a foreground autossh from this shortcut, registered to its own parent shell. */
export function phrixusItem(link: string, shell: number, base: Pick<Item, "id" | "title" | "cwd" | "terminalId" | "tabKey">): Item | null {
	if (!validKey(link)) return null;
	const reg = readJson<Registration>(join(DIR, link));
	if (!reg || reg.link !== link || reg.shell !== shell || !validName(reg.name) || !/^\d+-\d+$/.test(reg.identity)) return null;
	const { name, identity } = reg;
	return { ...base, kind: "shell", status: "stashed", title: `phrixus ${name} (live)`, cwd: reg.cwd || "~",
		remote: { host: "phrixus", argv: ["phrixus"], localCwd: base.cwd }, phrixus: { name, identity, link } };
}

export function protectSession(session: Session, crash = false) {
	const status = control(crash ? "crash" : "stash", session.name, session);
	return status?.keep === true && status.detached === session.link;
}

// Disarm this watcher only once the stash is durable. A later re-stash can
// replace the remote label before this old watcher sees the terminal die.
export function disarm(session: Session) {
	if (validKey(session.link)) rmSync(join(DIR, session.link), { force: true });
}

export function canReattach(session: Session) {
	return control("status", session.name, session)?.clients === 0;
}

/** Opening a tab is not proof that autossh managed to reattach. Wait for
 * the new per-login registration, with a single deadline for the whole batch. */
export function confirmed(session: Session, link: string, deadline: number) {
	if (!validKey(link)) return false;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		const reg = readJson<Registration>(join(DIR, link));
		if (reg) return reg.link === link && reg.name === session.name && reg.identity === session.identity;
		if (Date.now() >= deadline) return false;
		Atomics.wait(wait, 0, 0, 100);
	}
}
