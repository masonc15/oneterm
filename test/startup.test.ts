import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The real agent, with a private stash, a loopback hub and no access to real tabs.
for (const recover of [false, true]) {
	test(`publish before slow inspection and title lookup (${recover ? "open snapshot" : "saved stash"})`, { timeout: 12_000 }, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "oneterm-login-"));
		const file = (name: string) => join(dir, name);
		const json = (name: string, data: unknown) => writeFileSync(file(name), JSON.stringify(data));
		const script = (name: string, source: string) => writeFileSync(file(name), `#!/bin/sh\n${source}\n`, { mode: 0o700 });
		script("ps", `case "$*" in *lstart*) echo new;; *) echo '42 /Applications/Ghostty.app/Contents/MacOS/ghostty';; esac`);
		script("osascript", `touch "$ONETERM_HOME/scanned"; sleep 1; echo '[]'`);
		script("fr", `touch "$ONETERM_HOME/titled"; echo '{"sessions":[{"agent":"pi","id":"pi-1","title":"Enriched"}]}'`);
		json("hub-test.jsonl", { type: "message", message: { role: "assistant", content: "8 faces left", stopReason: "stop" } });
		const pi = { id: "pi", title: "Initial", cwd: dir, kind: "pi", status: "stashed", tabKey: "a", terminalId: "t1",
			sessionId: "pi-1", sessionFile: file("hub-test.jsonl"), lastAssistant: "8 faces left" };
		const command = { id: "cmd", kind: "command", status: "stashed", title: "SECRET", command: "SECRET", cwd: dir, tabKey: "b" };
		const seenAt = new Date().toISOString();
		json("stash.json", { version: 1, groups: [{ id: "g", createdAt: seenAt, items: recover ? [command] : [command, pi] }] });
		if (recover) json("open.json", { ghostty: "41 old", items: [pi], previous: [], seenAt });
		let attempts = 0;
		let logs = "";
		const done = Promise.withResolvers<void>();
		const server = createServer(async (req, res) => {
			if (req.url !== "/api/agent/state") return;
			try {
				let body = "";
				for await (const chunk of req) body += chunk;
				assert.doesNotMatch(body, /SECRET/);
				const items = JSON.parse(body).groups.flatMap((g: any) => g.items);
				assert.equal(items.length, 2);
				const entry = items.find((i: any) => i.kind === "pi");
				assert.equal(entry.lastAssistant, "8 faces left");
				if (++attempts <= (recover ? 1 : 2)) {
					assert.equal(existsSync(file("scanned")), false, "Ghostty scan blocked initial sync");
					assert.equal(existsSync(file("titled")), false, "title lookup blocked initial sync");
					assert.doesNotMatch(logs, /connected to|synced /);
					if (!recover && attempts === 1) return req.socket.destroy();
				}
				res.setHeader("x-oneterm-at", Date.now());
				res.end('{"ok":true}');
				if (entry.title === "Enriched") {
					assert.match(logs, /synced 2 terminal/);
					if (!recover) assert.match(logs, /push failed/);
					done.resolve();
				}
			} catch (err) { done.reject(err); }
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		json("hub.json", { url: `http://127.0.0.1:${port}`, token: "fixture" });
		const child = spawn(process.execPath, ["src/cli.ts", "agent"], {
			env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, ONETERM_HOME: dir, ONETERM_FR: file("fr") },
			stdio: ["ignore", "pipe", "inherit"],
		});
		child.stdout.on("data", (data) => { logs += data; });
		child.once("exit", () => done.reject(new Error(`agent exited: ${logs}`)));
		t.after(() => {
			child.kill();
			server.close();
			server.closeAllConnections();
			rmSync(dir, { recursive: true, force: true });
		});
		await done.promise;
	});
}
