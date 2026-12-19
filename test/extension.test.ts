import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "oneterm-extension-"));
process.env.ONETERM_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { default: register } = await import("../extension/oneterm.ts");
const ack = join(home, "acks", `${process.pid}.json`);
const requests = join(home, "requests");
mkdirSync(requests);

function session(timeoutMs: number) {
	const handlers = new Map<string, Function>();
	const calls: string[] = [];
	const pi = {
		on: (event: string, fn: Function) => handlers.set(event, fn),
		getSessionName: () => "project", registerCommand: () => {},
	};
	register(pi as unknown as Parameters<typeof register>[0]);
	const ctx = {
		isIdle: () => false, hasUI: true,
		ui: { setStatus: (_key: string, value: string) => calls.push(value ? "waiting" : "cleared") },
		abort: () => calls.push("abort"), shutdown: () => calls.push("shutdown"),
		sessionManager: { getSessionId: () => "s", getSessionFile: () => "/file", getCwd: () => home, getBranch: () => [] },
	};
	const emit = (event: string) => handlers.get(event)!({}, ctx);
	writeFileSync(join(requests, `${process.pid}.json`), JSON.stringify({ groupId: "g", itemId: "i", sessionId: "s", timeoutMs }));
	emit("session_start");
	return { calls, emit };
}

test("Pi expiry cancels the request, not a running tool or a later turn", async () => {
	const { calls, emit } = session(20);
	try {
		assert.equal(emit("tool_call").block, true);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(emit("tool_call"), undefined);
		emit("turn_end"); emit("agent_settled");
		assert.deepEqual(calls, ["waiting", "cleared"]);
		assert.equal(existsSync(ack), false);
	} finally { emit("session_shutdown"); }
});

test("Pi saves an acknowledgement only once the agent has settled", () => {
	const { calls, emit } = session(5000);
	try {
		emit("turn_end");
		assert.deepEqual(calls, ["waiting", "abort"]);
		assert.equal(existsSync(ack), false);
		emit("agent_settled");
		assert.deepEqual(calls, ["waiting", "abort", "cleared", "shutdown"]);
		assert.equal(JSON.parse(readFileSync(ack, "utf8")).itemId, "i");
	} finally { emit("session_shutdown"); }
});
