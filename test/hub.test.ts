import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const TOKEN = "test-token";
let base = "";
let hub: ReturnType<typeof spawn>;

async function freePort() {
	return new Promise<number>((resolve) => {
		const s = createServer().listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});
}

before(async () => {
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	hub = spawn(process.execPath, ["--no-warnings", "src/hub.ts"], {
		env: { ...process.env, ONETERM_PORT: String(port), ONETERM_DATA: mkdtempSync(join(tmpdir(), "oneterm-hub-")), ONETERM_TOKEN: TOKEN },
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise<void>((resolve) => hub.stdout!.on("data", (d) => String(d).includes("oneterm hub on") && resolve()));
});

after(() => hub.kill());

/** A request from the Mac's agent, saying the newest hub time it heard back. */
async function agent(path: string, heard: number, body?: unknown) {
	const res = await fetch(`${base}${path}`, {
		method: body ? "POST" : "GET",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-oneterm-heard": String(heard) },
		body: body ? JSON.stringify(body) : undefined,
	});
	return { at: Number(res.headers.get("x-oneterm-at")), body: (await res.json()) as any };
}

async function page(path: string, body?: unknown) {
	const res = await fetch(`${base}${path}`, {
		method: body ? "POST" : "GET",
		headers: { "x-oneterm": "1", "content-type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
	return (await res.json()) as any;
}

const item = async () => (await page("/api/state")).groups[0].items[0];
const restores = (batch: any) => batch.actions.filter((a: any) => a.type === "restore");

test("a lost restore is shown truthfully, resent at once, and kept once the Mac has it", async () => {
	// The Mac's requests arrive but it never hears back: that isn't online.
	const pushed = await agent("/api/agent/state", 0, { groups: [{ id: "g1", createdAt: "x", items: [{ id: "i1", status: "stashed" }] }] });
	assert.ok(pushed.at > 0);
	assert.equal((await page("/api/state")).mac.online, false);

	const clicked = await page("/api/restore", { itemIds: ["i1"] });
	assert.equal(clicked.queued, true);
	assert.equal(clicked.offline, true);
	assert.equal((await item()).queuedState, "waiting");

	// It hears back, so it's online, and it is sent the restore.
	const first = await agent("/api/agent/next?wait=1&got=0", pushed.at);
	assert.equal((await page("/api/state")).mac.online, true);
	assert.equal(restores(first.body).length, 1);

	// That reply was lost: the next poll still says got=0, and the restore goes out again
	// right away instead of after a minute. Until then the page says it's still sending.
	assert.equal((await item()).queuedState, "sending");
	assert.equal((await item()).canCancel, false);
	assert.equal((await page("/api/cancel", { actionId: clicked.actionId })).cancelled, 0);
	const again = await agent("/api/agent/next?wait=1&got=0", first.at);
	assert.equal(restores(again.body)[0]?.id, restores(first.body)[0].id);

	// This time it arrives; the Mac may already be reopening, so cancelling is refused.
	await agent(`/api/agent/next?wait=1&got=${again.body.at}`, again.at);
	assert.equal((await item()).queuedState, "running");
	assert.equal((await page("/api/cancel", { actionId: restores(first.body)[0].id })).cancelled, 0);
});
