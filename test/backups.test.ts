import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "oneterm-backup-"));
process.env.ONETERM_HOME = home;
const { backupStash, load, update } = await import("../src/store.ts");
const { remove, rename } = await import("../src/restore.ts");
const file = join(home, "stash.json");
const dir = join(home, "backups", "stash");
const files = () => readdirSync(dir).filter((f) => f.startsWith("stash-")).sort();
const raw = JSON.stringify({ version: 1, groups: [{ id: "g", createdAt: new Date().toISOString(), items: [
	{ id: "i", kind: "shell", status: "stashed", tabKey: "1", title: "shell", cwd: home },
] }] });
beforeEach(() => {
	rmSync(join(home, "backups"), { recursive: true, force: true });
	writeFileSync(file, raw);
});
after(() => rmSync(home, { recursive: true, force: true }));

test("startup and first deletion preserve the exact legacy stash once, privately", () => {
	backupStash();
	backupStash();
	assert.equal(remove(["i"]), 1);
	assert.equal(load().groups.length, 0);
	assert.equal(files().length, 1);
	const snapshot = join(dir, files()[0]);
	assert.equal(readFileSync(snapshot, "utf8"), raw);
	assert.equal(statSync(snapshot).mode & 0o777, 0o600);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("first save is protected, no-op edits and corrupt input do not rotate", () => {
	rmSync(file);
	backupStash();
	assert.ok(!existsSync(dir));
	update((s) => s.groups.push(...JSON.parse(raw).groups));
	const first = files();
	assert.equal(first.length, 1);
	assert.equal(readFileSync(join(dir, first[0]), "utf8"), readFileSync(file, "utf8"));
	remove(["absent"]);
	writeFileSync(file, "broken");
	assert.throws(backupStash, /cannot read/);
	assert.throws(() => remove(["i"]), /cannot read/);
	assert.deepEqual(files(), first);
	assert.equal(readFileSync(file, "utf8"), "broken");
});

test("rotation keeps the latest 30 prior versions and leaves other files alone", () => {
	backupStash();
	writeFileSync(join(dir, "notes.json"), "keep");
	for (let n = 1; n <= 35; n++) rename("g", String(n));
	assert.deepEqual(files().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")).groups[0].name),
		Array.from({ length: 30 }, (_, i) => String(i + 5)));
	assert.equal(load().groups[0].name, "35");
	assert.equal(readFileSync(join(dir, "notes.json"), "utf8"), "keep");
});

test("failure to create a backup leaves the stash intact and releases the lock", () => {
	writeFileSync(join(home, "backups"), "not a directory");
	assert.throws(() => remove(["i"]));
	assert.equal(readFileSync(file, "utf8"), raw);
	assert.ok(!existsSync(join(home, "stash.lock")));
});
