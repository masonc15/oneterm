import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { HOME, type Item, load } from "./store.ts";

const DIR = join(HOME, "scrollback");
const MAX_BYTES = 64 * 1024;
const MAX_LINES = 200;

// A new key per login, not per host or tty (both can be reused). Only the key
// travels with the item. Terminal output never belongs in argv, the hub or history.
export function validKey(key?: string): key is string {
	return typeof key === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key);
}

function bounded(text: string) {
	const bytes = Buffer.from(text.split("\n").slice(-MAX_LINES).join("\n"));
	let start = Math.max(0, bytes.length - MAX_BYTES);
	while ((bytes[start] & 0xc0) === 0x80) start++;
	return bytes.toString("utf8", start);
}

// Also check on read: a saved file must never be able to issue terminal commands.
function plain(text: string) {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/gu, "");
}

/** A text tail, not a terminal recording. Parse across reads so split OSCs
 * (notably clipboard and title changes) and full-screen programs stay out. */
export class Scrollback {
	private decoder = new StringDecoder("utf8");
	private state: "text" | "escape" | "csi" | "string" | "end" | "charset" = "text";
	private params = "";
	private alternate = false;
	private lines: string[];
	private bytes: number;
	private line: string[] = [];
	private cursor = 0;

	constructor(previous = "") {
		this.lines = previous ? previous.split("\n") : [];
		this.bytes = Buffer.byteLength(previous) + (previous ? 1 : 0);
	}

	push(data: Buffer) {
		for (const c of this.decoder.write(data)) {
			if (this.state === "string" || this.state === "end") {
				if (c === "\x07" || c === "\x9c" || (this.state === "end" && c === "\\")) this.state = "text";
				else this.state = c === "\x1b" ? "end" : "string";
				continue;
			}
			if (c === "\x1b") { this.state = "escape"; continue; }
			if (this.state === "escape") {
				this.params = "";
				this.state = c === "[" ? "csi" : "]P^_X".includes(c) ? "string" : "()*+%#".includes(c) ? "charset" : "text";
				continue;
			}
			if (this.state === "charset") { this.state = "text"; continue; }
			if (this.state === "csi") {
				if (c < "@" || c > "~") { if (this.params.length < 40) this.params += c; continue; }
				this.state = "text";
				if (/^\?(47|1047|1049)$/.test(this.params) && (c === "h" || c === "l")) this.alternate = c === "h";
				if (this.alternate) continue;
				const n = /^\d+$/.test(this.params) ? Math.min(Number(this.params) || 1, 4096) : 1;
				if (c === "K" && this.params !== "1") this.line.length = this.params === "2" ? 0 : Math.min(this.line.length, this.cursor);
				if (c === "D") this.cursor = Math.max(0, this.cursor - n);
				if (c === "C") this.cursor = Math.min(this.line.length, this.cursor + n);
				if (c === "G") this.cursor = Math.min(this.line.length, n - 1);
				continue;
			}
			if (this.alternate) continue;
			if (c === "\n") {
				const line = this.line.join("").trimEnd();
				this.lines.push(line);
				this.bytes += Buffer.byteLength(line) + 1;
				while (this.lines.length > MAX_LINES || (this.bytes > MAX_BYTES && this.lines.length > 1)) {
					this.bytes -= Buffer.byteLength(this.lines.shift()!) + 1;
				}
				this.line = [];
				this.cursor = 0;
			} else if (c === "\r") this.cursor = 0;
			else if (c === "\b") this.cursor = Math.max(0, this.cursor - 1);
			else if (c === "\t" || c >= " ") {
				if (this.cursor >= MAX_BYTES) { this.line = this.line.slice(MAX_BYTES / 2); this.cursor = this.line.length; }
				this.line[this.cursor++] = c;
			}
		}
	}

	text() {
		return bounded(plain([...this.lines, this.line.join("")].join("\n")).trimEnd());
	}
}

function saveTail(key: string, text: string) {
	if (!validKey(key)) return;
	const path = join(DIR, key);
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(DIR, { recursive: true, mode: 0o700 });
		writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
		renameSync(tmp, path);
	} catch {
		// A full disk must not interrupt the SSH connection.
		try { rmSync(tmp, { force: true }); } catch {}
	}
}

export function readTail(key?: string) {
	if (!validKey(key)) return "";
	try { return bounded(plain(readFileSync(join(DIR, key), "utf8"))); } catch { return ""; }
}

/** A restored tab starts asynchronously and may not have read an old file yet. */
export function keepForRestore(key: string) {
	if (!validKey(key)) return;
	const now = new Date();
	try { utimesSync(join(DIR, key), now, now); } catch {}
}

export function forgetTail(key?: string) {
	if (validKey(key)) try { rmSync(join(DIR, key), { force: true }); } catch {}
}

// Leave a grace period for new sessions, the two open-tab snapshots and the
// handoff from restore() to the new shell. Never age out a stashed transcript.
export function pruneTails(open: Item[]) {
	let names: string[];
	try { names = readdirSync(DIR); } catch { return; }
	if (!names.length) return;
	const keep = new Set([...open, ...load().groups.flatMap((g) => g.items)].map((i) => i.scrollbackId));
	for (const name of names) {
		if (keep.has(name) || !validKey(name.replace(/\.\d+\.tmp$/, ""))) continue;
		const path = join(DIR, name);
		try { if (Date.now() - statSync(path).mtimeMs > 3600_000) rmSync(path); } catch {}
	}
}

/** SSH keeps the real tty as stdin for raw mode, job control and window size.
 * Only its output passes through us. The live stream is forwarded unchanged. */
export async function runSsh(key: string, args: string[]) {
	const old = process.env.ONETERM_SCROLLBACK;
	delete process.env.ONETERM_SCROLLBACK;
	const previous = readTail(old);
	if (previous) {
		process.stdout.write(`\n--- Previous SSH session (saved output) ---\n${previous}\n--- End of saved output · reconnecting ---\n\n`);
	}
	const tail = new Scrollback(previous);
	const ssh = spawn("ssh", args, { stdio: ["inherit", "pipe", "inherit"] });
	let pending: NodeJS.Timeout | undefined;
	const flush = () => {
		clearTimeout(pending);
		pending = undefined;
		saveTail(key, tail.text());
	};
	// Closing the pane can hang up the entire process group before the timer fires.
	const hangup = () => {
		if (pending) flush();
		ssh.kill("SIGHUP");
	};
	process.once("SIGHUP", hangup);
	ssh.stdout.pipe(process.stdout, { end: false });
	ssh.stdout.on("data", (data: Buffer) => {
		tail.push(data);
		pending ??= setTimeout(flush, 250);
	});
	return await new Promise<number>((resolve, reject) => {
		ssh.once("error", reject);
		ssh.once("close", (code) => {
			process.off("SIGHUP", hangup);
			if (pending) flush();
			resolve(code ?? 255);
		});
	});
}
