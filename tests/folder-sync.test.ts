/** Two data folders stand in for two devices, and a third for the folder they share. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { createFolderSync, type FolderSyncDeps } from "../src/server/folder-sync.ts";
import { openSyncFolder } from "../src/store/sync-folder.ts";
import { joinRecords, syncKind } from "../src/core/folder-sync.ts";

const DAY = 24 * 60 * 60_000;
let clock = Date.parse("2027-01-01T12:00:00Z");

function setup(t: test.TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-folder-sync-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const shared = path.join(root, "drive");
	fs.mkdirSync(shared);
	const device = (name: string, more: Partial<FolderSyncDeps> = {}) => {
		const data = path.join(root, name, "data"), state = path.join(root, name, "sync");
		fs.mkdirSync(data, { recursive: true });
		const heard: string[] = [];
		const open = () => createFolderSync({
			dataDirectory: data, stateDirectory: state, deviceName: name, appVersion: "1.0.0", now: () => clock,
			onRecords: (paths) => heard.push(...paths), ...more,
		});
		const it = {
			name, data, state, heard, engine: open(),
			/** What a restart of the app does. */
			async restart() { it.engine = open(); await it.engine.start(); await it.engine.sync(); },
			write(file: string, value: unknown) {
				fs.mkdirSync(path.dirname(path.join(data, file)), { recursive: true });
				fs.writeFileSync(path.join(data, file), typeof value === "string" ? value : JSON.stringify(value, null, "\t"));
				const at = new Date(clock += 1000);
				fs.utimesSync(path.join(data, file), at, at);
			},
			text: (file: string) => fs.readFileSync(path.join(data, file), "utf8"),
			json: (file: string) => JSON.parse(it.text(file)) as Record<string, any>,
			has: (file: string) => fs.existsSync(path.join(data, file)),
			list: (folder: string) => fs.existsSync(path.join(data, folder)) ? fs.readdirSync(path.join(data, folder)).sort() : [],
			aside: () => fs.existsSync(path.join(state, "set-aside")) ? fs.readdirSync(path.join(state, "set-aside"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")) : [],
			remove: (file: string) => { clock += 1000; fs.rmSync(path.join(data, file)); },
			say(id: string, ...words: string[]) {
				const file = `chats/${id}.json`;
				const old = it.has(file) ? it.json(file) : { id, title: id, createdAt: "2027-01-01T00:00:00.000Z", messages: [], version: 2 };
				it.write(file, { ...old, updatedAt: new Date(clock + 1000).toISOString(), messages: [...old.messages, ...words.map((content) => ({ role: "user", content }))] });
			},
			said: (id: string) => it.json(`chats/${id}.json`).messages.map((m: { content: string }) => m.content),
		};
		return it;
	};
	const files = (folder = "") => fs.readdirSync(path.join(shared, "learnharness-sync", folder)).sort();
	return { root, shared, device, files };
}
type Device = ReturnType<ReturnType<typeof setup>["device"]>;

async function settle(...devices: Device[]) {
	for (let round = 0; round < 4; round++) for (const device of devices) await device.engine.sync();
	for (const device of devices) assert.deepEqual([device.engine.status().state, device.engine.status().arriving], ["ok", 0], device.name);
}
async function pair(t: test.TestContext, more?: Partial<FolderSyncDeps>) {
	const all = setup(t);
	const laptop = all.device("laptop", more), phone = all.device("phone", more);
	await laptop.engine.choose(all.shared);
	await phone.engine.choose(all.shared);
	return { ...all, laptop, phone };
}

test("a new device gets the sessions, graph, settings and notes of the first", async (t) => {
	const { shared, device } = setup(t);
	const laptop = device("laptop"), phone = device("phone");
	laptop.say("chat_a", "hello", "what is a tensor?");
	laptop.write("settings.json", { version: 1, models: { strong: { model: { provider: "x", id: "big" } } }, appearance: { theme: "dusk" } });
	laptop.write("graph/nodes.jsonl", '{"id":"n1"}\n{"id":"n2"}\n');
	laptop.write("prompts/teacher/style.md", "Be brief.");
	laptop.write("core-plugin-data/session-notes/chat_a.md", "my note");
	laptop.write("jobs/job_a.json", { id: "job_a", status: "done", delivery: { kind: "result", status: "delivered" } });
	await laptop.engine.choose(shared);
	await phone.engine.choose(shared);
	for (const file of ["chats/chat_a.json", "settings.json", "graph/nodes.jsonl", "prompts/teacher/style.md", "core-plugin-data/session-notes/chat_a.md", "jobs/job_a.json"]) {
		assert.equal(phone.text(file), laptop.text(file), file);
	}
	assert.ok(phone.heard.includes("chats/chat_a.json"));
	// And back again.
	phone.say("chat_a", "and a matrix?");
	await settle(phone, laptop);
	assert.deepEqual(laptop.said("chat_a"), ["hello", "what is a tensor?", "and a matrix?"]);
	assert.deepEqual(laptop.engine.status().devices.map(({ name }) => name).sort(), ["laptop", "phone"]);
});

test("only listed records leave the device: no keys, sign-ins, plugin code or caches", async (t) => {
	const { shared, device } = setup(t);
	const laptop = device("laptop");
	const secret = "sk-do-not-share";
	for (const file of ["auth.json", "credentials.json", "chatgpt-credentials.json", "core-plugin-data/flashcards/credentials.json", "core-plugin-data/session-notes/.credentials.json-1.tmp",
		"plugins/other/data/credentials.json", "plugins/other/dist/index.js", "model-catalog.json", "dictation/models/a.bin", "debug/log.jsonl", "chats/chat_a.json.tmp-1", "plugins-state.json"]) laptop.write(file, secret);
	laptop.write("settings.json", {
		version: 1, dictation: { engine: "local" }, claudeCode: { enabled: true },
		agent: { tools: { research: false }, fileAccess: { restricted: true, folders: ["/home/me/private"] } },
		customProvider: { baseUrl: "http://localhost:1", credentialBindingId: secret },
	});
	await laptop.engine.choose(shared);
	const phone = device("phone");
	phone.write("settings.json", { version: 1, dictation: { engine: "groq" }, agent: { fileAccess: { restricted: true, folders: [] } } });
	await phone.engine.choose(shared);
	await settle(laptop, phone);
	assert.deepEqual(phone.json("settings.json"), {
		version: 1, agent: { tools: { research: false }, fileAccess: { restricted: true, folders: [] } },
		customProvider: { baseUrl: "http://localhost:1" }, dictation: { engine: "groq" },
	});
	assert.deepEqual(laptop.json("settings.json").agent.fileAccess.folders, ["/home/me/private"]);
	const folder = openSyncFolder(shared, "");
	for (const entry of await folder.list("learnharness-sync/files") ?? []) {
		const text = gunzipSync((await folder.read(`learnharness-sync/files/${entry.name}`))!).toString();
		assert.ok(!text.includes(secret) && !text.includes("private"), text);
	}
	assert.deepEqual(phone.list("."), ["settings.json"]);
});

test("another device cannot name a file outside the list", () => {
	for (const name of ["../auth.json", "chats/../../x.json", "chats/a/b.json", "prompts/../x.md", "prompts/../../x.md", "prompts/a/b/c.md", "/etc/passwd", "chats\\a.json", "graph/other.jsonl", "plugins/a/dist/index.js", "core-plugin-data/session-notes/../x.md", "settings.json\n"]) {
		assert.equal(syncKind(name), null, name);
	}
});

test("a session continued on both devices is kept twice, the same way on both", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	laptop.say("chat_a", "from the laptop");
	phone.say("chat_a", "from the phone");
	await settle(laptop, phone);
	assert.deepEqual(laptop.list("chats"), phone.list("chats"));
	assert.equal(laptop.list("chats").length, 2);
	assert.deepEqual(laptop.said("chat_a"), ["one", "from the phone"]); // it went on last
	const copy = laptop.list("chats").find((name) => name !== "chat_a.json")!.replace(".json", "");
	assert.deepEqual(laptop.said(copy), ["one", "from the laptop"]);
	assert.equal(laptop.json(`chats/${copy}.json`).title, "chat_a (from laptop)");
	assert.equal(laptop.json(`chats/${copy}.json`).id, copy);
	for (const name of laptop.list("chats")) assert.equal(laptop.text(`chats/${name}`), phone.text(`chats/${name}`));
});

test("a session continued on one and renamed on the other is one session", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	laptop.write("chats/chat_a.json", { ...laptop.json("chats/chat_a.json"), title: "Tensors" });
	phone.say("chat_a", "two");
	await settle(phone, laptop);
	for (const device of [laptop, phone]) {
		assert.deepEqual(device.list("chats"), ["chat_a.json"]);
		assert.deepEqual(device.said("chat_a"), ["one", "two"]);
		assert.equal(device.json("chats/chat_a.json").title, "Tensors");
	}
});

test("the graph keeps what both devices learned, and a removal on one reaches the other", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.write("graph/nodes.jsonl", "a\nb\nc\n");
	await settle(laptop, phone);
	laptop.write("graph/nodes.jsonl", "a\nc\nlaptop\n"); // b removed with its session
	for (let n = 0; n < 9; n++) { phone.write("graph/nodes.jsonl", `${phone.text("graph/nodes.jsonl")}phone${n}\n`); await phone.engine.sync(); }
	await settle(laptop, phone);
	assert.equal(laptop.text("graph/nodes.jsonl"), phone.text("graph/nodes.jsonl"));
	assert.deepEqual(laptop.text("graph/nodes.jsonl").trim().split("\n").sort(), ["a", "c", "laptop", ...Array.from({ length: 9 }, (_, n) => `phone${n}`)].sort());
});

test("different settings changed on each device are both kept; the later one wins the same setting", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.write("settings.json", { version: 1, appearance: { theme: "a", proseFontSize: 16 }, general: { autoUpdate: true } });
	await settle(laptop, phone);
	laptop.write("settings.json", { version: 1, appearance: { theme: "laptop", proseFontSize: 16 }, general: { autoUpdate: false } });
	phone.write("settings.json", { version: 1, appearance: { theme: "phone", proseFontSize: 20 }, general: { autoUpdate: true } });
	await settle(laptop, phone);
	for (const device of [laptop, phone]) assert.deepEqual(device.json("settings.json"), { version: 1, appearance: { theme: "phone", proseFontSize: 20 }, general: { autoUpdate: false } });
	assert.ok([...laptop.aside(), ...phone.aside()].some((text) => text.includes('"laptop"')));
});

test("a device that joins with its own data adds to it and takes the folder's settings", async (t) => {
	const { shared, device } = setup(t);
	const laptop = device("laptop"), phone = device("phone");
	laptop.say("chat_a", "laptop");
	laptop.write("settings.json", { version: 1, appearance: { theme: "laptop" } });
	laptop.write("graph/nodes.jsonl", "l\n");
	phone.say("chat_b", "phone");
	phone.write("settings.json", { version: 1, appearance: { theme: "phone", proseFontSize: 20 } }); // written later
	phone.write("graph/nodes.jsonl", "p\n");
	await laptop.engine.choose(shared);
	await phone.engine.choose(shared);
	await settle(laptop, phone);
	for (const { list, json, text } of [laptop, phone]) {
		assert.deepEqual(list("chats"), ["chat_a.json", "chat_b.json"]);
		assert.deepEqual(json("settings.json").appearance, { theme: "laptop", proseFontSize: 20 });
		assert.deepEqual(text("graph/nodes.jsonl").trim().split("\n").sort(), ["l", "p"]);
	}
});

test("a deleted session is deleted everywhere, unless it went on elsewhere meanwhile", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	laptop.say("chat_b", "one");
	laptop.say("chat_c", "stays");
	await settle(laptop, phone);
	laptop.remove("chats/chat_a.json");
	laptop.remove("chats/chat_b.json");
	phone.say("chat_b", "two");
	await settle(laptop, phone);
	for (const device of [laptop, phone]) {
		assert.deepEqual(device.list("chats"), ["chat_b.json", "chat_c.json"]);
		assert.deepEqual(device.said("chat_b"), ["one", "two"]);
	}
	assert.ok(phone.aside().some((text) => text.includes('"chat_a"')));
});

test("a folder that is missing, empty or not mounted changes nothing here", async (t) => {
	const { shared, laptop } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop);
	fs.renameSync(shared, `${shared}-away`);
	laptop.say("chat_a", "offline");
	await laptop.engine.sync();
	assert.equal(laptop.engine.status().state, "unavailable");
	assert.equal(fs.existsSync(shared), false);
	fs.mkdirSync(shared); // an empty mount point
	await laptop.engine.sync();
	assert.equal(laptop.engine.status().state, "unavailable");
	assert.deepEqual(fs.readdirSync(shared), []);
	assert.deepEqual(laptop.said("chat_a"), ["one", "offline"]);
	fs.rmdirSync(shared);
	fs.renameSync(`${shared}-away`, shared);
	await settle(laptop);
});

test("contents that have not arrived, or arrived in part, wait", async (t) => {
	const { shared, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	laptop.say("chat_a", "two");
	await laptop.engine.sync();
	const files = path.join(shared, "learnharness-sync/files");
	const newest = fs.readdirSync(files).map((name) => path.join(files, name)).find((file) => gunzipSync(fs.readFileSync(file)).includes("two"))!;
	const whole = fs.readFileSync(newest);
	for (const part of [null, Buffer.alloc(0), whole.subarray(0, whole.length / 2), Buffer.concat([whole.subarray(0, -9), Buffer.alloc(9)])]) {
		if (part) fs.writeFileSync(newest, part); else fs.rmSync(newest);
		await phone.engine.sync();
		assert.equal(phone.engine.status().arriving, 1);
		assert.deepEqual(phone.said("chat_a"), ["one"]);
	}
	fs.writeFileSync(newest, whole);
	await settle(phone);
	assert.deepEqual(phone.said("chat_a"), ["one", "two"]);
});

test("half a device list is not read as deletions", async (t) => {
	const { shared, laptop, phone, files } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	for (const name of files("devices")) {
		const file = path.join(shared, "learnharness-sync/devices", name);
		const text = fs.readFileSync(file, "utf8");
		fs.writeFileSync(file, text.slice(0, text.length / 2));
	}
	await settle(laptop, phone);
	assert.deepEqual(phone.said("chat_a"), ["one"]);
	assert.deepEqual(laptop.said("chat_a"), ["one"]);
});

test("a session in use is left alone until it is free", async (t) => {
	const busy = new Set<string>();
	const { laptop, phone } = await pair(t, { inUse: (file) => busy.has(file) });
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	laptop.say("chat_a", "two");
	await laptop.engine.sync();
	busy.add("chats/chat_a.json");
	await phone.engine.sync();
	assert.deepEqual(phone.said("chat_a"), ["one"]);
	busy.clear();
	await phone.engine.sync();
	assert.deepEqual(phone.said("chat_a"), ["one", "two"]);
});

test("a write that lands while a sync reads the folder is not overwritten", async (t) => {
	const { shared, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	laptop.say("chat_a", "laptop");
	await laptop.engine.sync();
	let once = true;
	const slow = setupSlow(shared, () => { if (once) { once = false; phone.say("chat_a", "typed meanwhile"); } });
	phone.engine = createFolderSync({ dataDirectory: phone.data, stateDirectory: phone.state, deviceName: "phone", appVersion: "1", now: () => clock, openFolder: () => slow });
	await phone.engine.sync();
	assert.equal(once, false);
	assert.deepEqual(phone.said("chat_a"), ["one", "typed meanwhile"]);
	await settle(phone, laptop);
	assert.equal(laptop.list("chats").length, 2);
	assert.deepEqual(laptop.list("chats"), phone.list("chats"));
});
function setupSlow(shared: string, onContents: () => void) {
	const folder = openSyncFolder(shared, "");
	return { ...folder, read: async (file: string) => { const bytes = await folder.read(file); if (file.includes("/files/")) onContents(); return bytes; } };
}

test("unfinished background work stays on the device that runs it", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.write("jobs/job_a.json", { id: "job_a", status: "running" });
	laptop.write("jobs/job_b.json", { id: "job_b", status: "done", delivery: { kind: "result", status: "pending" } });
	laptop.write("jobs/job_c.json", { id: "job_c", status: "done", delivery: { kind: "result", status: "delivered" } });
	await settle(laptop, phone);
	assert.deepEqual(phone.list("jobs"), ["job_c.json"]);
});

test("records of a newer app wait for an update, and are not touched", async (t) => {
	const { shared, device } = setup(t);
	const laptop = device("laptop");
	const phone = device("phone", { readable: (file, text) => {
		if (file === "graph/format.json") return JSON.parse(text).version > 1 ? "newer" : "yes";
		return file.startsWith("chats/") && JSON.parse(text).version > 3 ? "newer" : "yes";
	} });
	laptop.write("chats/chat_a.json", { id: "chat_a", title: "a", updatedAt: "x", messages: [], version: 9 });
	laptop.say("chat_b", "fine");
	laptop.write("graph/format.json", { version: 2 });
	laptop.write("graph/nodes.jsonl", "new shape\n");
	await laptop.engine.choose(shared);
	await phone.engine.choose(shared);
	assert.equal(phone.engine.status().state, "update-needed");
	assert.deepEqual(phone.list("chats"), ["chat_b.json"]);
	assert.deepEqual(phone.list("graph"), []);
	await settle(laptop);
	assert.ok(laptop.has("chats/chat_a.json") && laptop.has("graph/nodes.jsonl"));
	// A later format of the folder itself stops the older app.
	fs.writeFileSync(path.join(shared, "learnharness-sync/folder.json"), JSON.stringify({ format: 2, id: "x" }));
	await laptop.engine.sync();
	assert.equal(laptop.engine.status().state, "update-needed");
});

test("a plain copy of the data folder is imported once, whether it is chosen itself or its parent", async (t) => {
	for (const inside of ["data", ""]) {
		const { shared, device } = setup(t);
		const old = device("old");
		old.say("chat_a", "hello");
		old.write("settings.json", { version: 1, appearance: { theme: "old" } });
		old.write("jobs/job_a.json", { id: "job_a", status: "running" });
		old.write("prompts/teacher/a.md", "x");
		fs.cpSync(old.data, path.join(shared, inside), { recursive: true });
		for (const empty of ["chats", "plugins"]) fs.mkdirSync(path.join(shared, empty), { recursive: true });
		const before = fs.readdirSync(shared, { recursive: true }).sort();
		const phone = device("phone");
		phone.say("chat_b", "mine");
		await phone.engine.choose(shared);
		assert.deepEqual(phone.list("chats"), ["chat_a.json", "chat_b.json"]);
		assert.deepEqual(phone.said("chat_a"), ["hello"]);
		assert.equal(phone.json("settings.json").appearance.theme, "old");
		assert.equal(phone.text("prompts/teacher/a.md"), "x");
		assert.deepEqual(phone.list("jobs"), []);
		assert.deepEqual(fs.readdirSync(shared, { recursive: true }).filter((name) => !String(name).startsWith("learnharness-sync")).sort(), before);
		// Deleted later, it does not come back from the old copy.
		phone.remove("chats/chat_a.json");
		const laptop = device("laptop");
		await phone.engine.sync();
		await laptop.engine.choose(shared);
		await settle(phone, laptop);
		assert.deepEqual(laptop.list("chats"), ["chat_b.json"]);
	}
});

test("the phone's restored copy and the laptop's longer session become one", async (t) => {
	const { shared, device } = setup(t);
	const laptop = device("laptop"), phone = device("phone");
	laptop.say("chat_a", "hello");
	fs.cpSync(laptop.data, phone.data, { recursive: true });
	laptop.say("chat_a", "more");
	fs.cpSync(laptop.data, path.join(shared, "data"), { recursive: true });
	await phone.engine.choose(shared);
	assert.deepEqual([phone.list("chats"), phone.said("chat_a")], [["chat_a.json"], ["hello", "more"]]);
});

test("plugin files that are read at start change only then", async (t) => {
	const { laptop, phone } = await pair(t);
	const file = "core-plugin-data/flashcards/flashcards.json";
	laptop.write(file, { version: 1, revision: 1, decks: [{ id: "d1" }], reviews: [], batches: [] });
	await settle(laptop, phone);
	assert.equal(phone.has(file), false);
	assert.equal(phone.engine.status().afterRestart, 1);
	phone.write(file, { version: 1, revision: 1, decks: [{ id: "d2" }], reviews: [{ id: "r" }], batches: [] });
	await phone.engine.sync();
	await phone.restart();
	assert.deepEqual(phone.json(file).decks.map(({ id }: { id: string }) => id).sort(), ["d1", "d2"]);
	assert.equal(phone.engine.status().afterRestart, 0);
	await laptop.engine.sync();
	assert.equal(laptop.engine.status().afterRestart, 1);
	await laptop.restart();
	assert.equal(laptop.text(file), phone.text(file));
	await settle(laptop, phone);
});

test("a cleared device fills up again instead of deleting everything", async (t) => {
	const { laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	laptop.write("settings.json", { version: 1 });
	await settle(laptop, phone);
	fs.rmSync(phone.data, { recursive: true });
	await settle(phone, laptop);
	assert.deepEqual(phone.list("chats"), ["chat_a.json"]);
	assert.deepEqual(laptop.list("chats"), ["chat_a.json"]);
	phone.say("chat_a", "two");
	await settle(phone, laptop);
	assert.deepEqual(laptop.said("chat_a"), ["one", "two"]);
});

test("an older copy put back from a backup does not undo newer work", async (t) => {
	const { root, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	for (const from of ["data", "sync"]) fs.cpSync(path.join(root, "phone", from), path.join(root, "backup", from), { recursive: true });
	phone.say("chat_a", "two");
	phone.say("chat_b", "new");
	await settle(phone, laptop);
	// Records and sync state together, as a disk image would.
	for (const from of ["data", "sync"]) { fs.rmSync(path.join(root, "phone", from), { recursive: true }); fs.cpSync(path.join(root, "backup", from), path.join(root, "phone", from), { recursive: true }); }
	await phone.restart();
	phone.say("chat_a", "three");
	await settle(phone, laptop);
	assert.deepEqual(laptop.said("chat_a"), ["one", "two", "three"]);
	assert.deepEqual(laptop.list("chats"), ["chat_a.json", "chat_b.json"]);
	// Only the records.
	fs.copyFileSync(path.join(root, "backup/data/chats/chat_a.json"), path.join(phone.data, "chats/chat_a.json"));
	await settle(phone, laptop);
	assert.deepEqual(laptop.said("chat_a"), ["one", "two", "three"]);
	assert.deepEqual(phone.said("chat_a"), ["one", "two", "three"]);
});

test("a copied device counts as a new one", async (t) => {
	const { root, files, device, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	fs.cpSync(path.join(root, "phone"), path.join(root, "tablet"), { recursive: true });
	const tablet = device("tablet");
	phone.say("chat_b", "phone");
	tablet.say("chat_c", "tablet");
	await settle(phone, tablet, laptop);
	assert.equal(files("devices").length, 3);
	for (const each of [laptop, phone, tablet]) assert.deepEqual(each.list("chats"), ["chat_a.json", "chat_b.json", "chat_c.json"]);
});

test("old contents are cleaned up, and only by the device that wrote them", async (t) => {
	const { files, laptop, phone } = await pair(t);
	for (let n = 0; n < 20; n++) { laptop.say("chat_a", `${n}`); await laptop.engine.sync(); }
	await settle(laptop, phone);
	assert.equal(files("files").length, 20);
	clock += 2 * DAY;
	await settle(phone);
	assert.equal(files("files").length, 20);
	await settle(laptop, phone);
	assert.ok(files("files").length <= 4, String(files("files").length));
	assert.equal(phone.said("chat_a").length, 20);
});

test("nothing is written when nothing changed", async (t) => {
	const { shared, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	const look = () => fs.readdirSync(shared, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => { const file = path.join(entry.parentPath, entry.name); return [file, fs.statSync(file).mtimeMs, fs.statSync(file).ino]; });
	const before = look();
	await settle(laptop, phone);
	assert.deepEqual(look(), before);
});

test("leaving a folder keeps the records, and it can be chosen again", async (t) => {
	const { shared, laptop, phone } = await pair(t);
	laptop.say("chat_a", "one");
	await settle(laptop, phone);
	await phone.engine.leave();
	assert.deepEqual([phone.engine.status().state, phone.engine.isOn(), phone.said("chat_a")], ["off", false, ["one"]]);
	phone.say("chat_a", "alone");
	await phone.engine.sync();
	await laptop.engine.sync();
	assert.deepEqual(laptop.said("chat_a"), ["one"]);
	await phone.engine.choose(shared);
	await settle(phone, laptop);
	assert.deepEqual(laptop.said("chat_a"), ["one", "alone"]);
	assert.deepEqual(laptop.list("chats"), ["chat_a.json"]);
});

test("a folder that cannot be used is refused when it is chosen", async (t) => {
	const { root, shared, device } = setup(t);
	const laptop = device("laptop");
	await assert.rejects(laptop.engine.choose("relative"), /full path/);
	await assert.rejects(laptop.engine.choose(path.join(root, "nowhere")), /does not exist/);
	const folder = openSyncFolder(shared, "");
	const readOnly = device("other", { openFolder: () => ({ ...folder, write: async () => { throw new Error("EROFS"); } }) });
	await assert.rejects(readOnly.engine.choose(shared), /cannot read and write/);
	assert.equal(readOnly.engine.isOn(), false);
});

test("a folder that hangs is given up on, and used again when it answers", async (t) => {
	const { shared } = setup(t);
	const folder = openSyncFolder(shared, "", 50);
	const readdir = fs.promises.readdir;
	let answer = () => {};
	t.mock.method(fs.promises, "readdir", (...args: Parameters<typeof readdir>) => new Promise((resolve) => { answer = () => resolve(readdir(...args)); }));
	await assert.rejects(folder.list(""), /does not answer/);
	await assert.rejects(folder.read("x"), /does not answer/);
	t.mock.restoreAll();
	answer();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(await folder.list(""), []);
});

test("joining is the same from either side", () => {
	const side = (value: unknown, by: string, at: string) => { const text = typeof value === "string" ? value : JSON.stringify(value, null, "\t"); return { text, by, at, hash: createHash("sha256").update(text).digest("hex") }; };
	const chat = (messages: string[], more = {}) => ({ id: "c", title: "t", updatedAt: "2027", messages, ...more });
	const organization = (folders: string[], folderId: string | null) => ({ version: 1, folders: folders.map((id) => ({ id, name: id, parentId: null, createdAt: "" })), placements: { s: { folderId } } });
	for (const [kind, file, one, two, base] of [
		["ledger", "graph/nodes.jsonl", "a\nb\n", "a\nc\n", "a\nd\n"],
		["note", "n.md", "x", "y", null],
		["chat", "chats/c.json", chat(["1", "2"]), chat(["1", "3"]), chat(["1"])],
		["chat", "chats/c.json", chat(["1", "2"], { turns: [{ id: "a" }] }), chat(["1"], { turns: [{ id: "b" }], settings: { model: { provider: "p", id: "q" } } }), chat(["1"])],
		["json", "graph/sources.json", { a: { id: "a" }, b: 1 }, { a: { id: "a" }, c: 1 }, { a: { id: "a" }, b: 1, gone: 1 }],
		["json", "graph/source-organization.json", organization([], null), organization(["f"], "f"), organization(["f"], null)],
	] as const) {
		const [a, b] = [side(one, "A", "2027-01-01"), side(two, "B", "2027-01-02")];
		const past = base === null ? null : side(base, "", "").text;
		const joined = joinRecords(kind, file, a, b, past);
		assert.deepEqual(joinRecords(kind, file, b, a, past), joined, file);
		if (file.endsWith("organization.json")) assert.deepEqual(JSON.parse(joined.text), organization([], null));
	}
});

/** What Google Drive does: every device has its own copy of the folder, and files
 * travel between the copies one at a time, late and in any order. */
test("three devices that work at random, over a slow and unordered cloud, lose nothing and end up the same", async (t) => {
	for (let seed = 1; seed <= Number(process.env.LH_SYNC_SEEDS ?? 12); seed++) {
		let state = seed * 7919;
		const random = (below: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * below); };
		const { root, device } = setup(t);
		const cloud = new Map<string, Buffer | null>();
		const devices = ["a", "b", "c"].map((name) => {
			const folder = path.join(root, `${name}-drive`);
			fs.mkdirSync(folder);
			return { ...device(name), folder, seen: new Map<string, string>() };
		});
		type Member = (typeof devices)[number];
		const print = (bytes: Buffer | null) => (bytes === null ? "gone" : createHash("sha256").update(bytes).digest("hex"));
		const mine = ({ folder }: Member) => new Map(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
			.map((entry) => { const file = path.join(entry.parentPath, entry.name); return [path.relative(folder, file), fs.readFileSync(file)] as const; }));
		/** Carry some changes of one device up, and some of the cloud's down. */
		const carry = (member: Member, share: number) => {
			const here = mine(member);
			for (const name of new Set([...here.keys(), ...member.seen.keys()])) {
				const now = print(here.get(name) ?? null);
				if (now === (member.seen.get(name) ?? "gone") || random(100) >= share) continue;
				cloud.set(name, here.get(name) ?? null);
				member.seen.set(name, now);
			}
			for (const [name, bytes] of cloud) {
				const now = print(here.get(name) ?? null);
				if (print(bytes) === now || now !== (member.seen.get(name) ?? "gone") || random(100) >= share) continue;
				const file = path.join(member.folder, name);
				if (bytes === null) fs.rmSync(file, { force: true });
				else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); }
				member.seen.set(name, print(bytes));
			}
		};
		await devices[0]!.engine.choose(devices[0]!.folder);
		for (const member of devices) carry(member, 100);
		for (const member of devices.slice(1)) { carry(member, 100); await member.engine.choose(member.folder); }

		const words = new Set<string>(), lines = new Set<string>(), removed = new Set<string>();
		for (let step = 0; step < 150; step++) {
			const member = devices[random(3)]!;
			const roll = random(10);
			if (roll < 3) { const word = `${member.name}${step}`; member.say(`chat_${random(2)}`, word); words.add(word); }
			else if (roll < 5) { const line = `{"id":"${member.name}${step}"}`; member.write("graph/nodes.jsonl", `${member.has("graph/nodes.jsonl") ? member.text("graph/nodes.jsonl") : ""}${line}\n`); lines.add(line); }
			else if (roll === 5 && member.has("graph/nodes.jsonl")) {
				const all = member.text("graph/nodes.jsonl").trim().split("\n"), out = all[random(all.length)]!;
				member.write("graph/nodes.jsonl", all.filter((line) => line !== out).map((line) => `${line}\n`).join(""));
				removed.add(out);
			} else if (roll < 8) await member.engine.sync();
			else carry(member, random(100));
		}
		for (let round = 0; round < 12; round++) for (const member of devices) { carry(member, 100); await member.engine.sync(); carry(member, 100); }

		const [first, ...others] = devices.map((member) => {
			assert.equal(member.engine.status().state, "ok");
			assert.equal(member.engine.status().arriving, 0);
			return Object.fromEntries(["chats", "graph"].flatMap((folder) => member.list(folder).map((name) => [`${folder}/${name}`, member.text(`${folder}/${name}`)])));
		});
		for (const other of others) assert.deepEqual(other, first, `seed ${seed}`);
		const said = Object.entries(first!).filter(([name]) => name.startsWith("chats/")).map(([, text]) => text).join("\n");
		for (const word of words) assert.ok(said.includes(`"${word}"`), `seed ${seed} lost ${word}`);
		const graph = first!["graph/nodes.jsonl"] ?? "";
		for (const line of lines) if (!removed.has(line)) assert.ok(graph.includes(line), `seed ${seed} lost ${line}`);
	}
});
