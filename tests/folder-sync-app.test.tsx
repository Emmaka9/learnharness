/** Folder sync inside the app: its stores, its route, and its row in Settings. */
import React, { act } from "react";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { parseHTML } from "linkedom";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-folder-sync-app-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.LH_DEVICE_NAME = "this one";
for (const folder of ["home", "data", "drive"]) fs.mkdirSync(path.join(directory, folder));
fs.writeFileSync(process.env.LH_AUTH_FILE, JSON.stringify({ OPENROUTER_API_KEY: "sk-secret" }));
(globalThis as Record<string, unknown>).React = React;

const { stores } = await import("../src/server/stores.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { readableRecord } = await import("../src/server/folder-sync-host.ts");
const { createFolderSync } = await import("../src/server/folder-sync.ts");
const { subscribe } = await import("../src/core/events.ts");
const route = await import("../app/api/sync/route.ts");
const { FolderSync, syncLines } = await import("../components/settings/folder-sync.tsx");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

const drive = path.join(directory, "drive");
const other = createFolderSync({ dataDirectory: path.join(directory, "other"), stateDirectory: path.join(directory, "other-sync"), deviceName: "laptop", appVersion: "1" });
const post = async (body: object) => {
	const response = await route.POST(new Request("http://localhost/api/sync", { method: "POST", body: JSON.stringify(body) }));
	return { status: response.status, body: await response.json() as Record<string, any> };
};

it("exchanges sessions and settings through the app's own stores", async () => {
	const heard: string[] = [];
	after(subscribe((event) => { heard.push("chatId" in event && event.chatId ? `${event.type} ${event.chatId}` : event.type); }));
	const chat = stores.chatStore.createChat("Tensors");
	stores.chatStore.saveMessages(chat.id, [{ id: "u1", role: "user", content: "one", timestamp: 1 }]);
	stores.settingsStore.writeSettings({ version: 1, appearance: { proseFontSize: 20 }, agent: { fileAccess: { restricted: true, folders: ["/mine"] } } });
	assert.deepEqual((await post({ action: "choose", folder: "here" })).status, 400);
	const chosen = await post({ action: "choose", folder: drive });
	assert.deepEqual([chosen.status, chosen.body.state, chosen.body.folder.name], [200, "ok", "drive"], JSON.stringify(chosen.body));

	await other.choose(drive);
	const file = path.join(directory, "other/chats", `${chat.id}.json`);
	const record = JSON.parse(fs.readFileSync(file, "utf8"));
	record.messages.push({ role: "user", content: "two", timestamp: 2 });
	fs.writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() + 5000).toISOString() }));
	const settings = path.join(directory, "other/settings.json");
	assert.ok(!fs.readFileSync(settings, "utf8").includes("/mine"));
	fs.writeFileSync(settings, JSON.stringify({ version: 1, appearance: { proseFontSize: 18 } }));
	await other.sync();

	heard.length = 0;
	assert.equal(beginTurn(chat.id), true);
	await post({ action: "sync" });
	assert.equal(stores.chatStore.getChat(chat.id)!.messages.length, 1, "a running turn keeps its session");
	endTurn(chat.id);
	await post({ action: "sync" });
	assert.equal(stores.chatStore.getChat(chat.id)!.messages.length, 2);
	assert.deepEqual(stores.settingsStore.readSettings(), { version: 1, appearance: { proseFontSize: 18 }, agent: { fileAccess: { restricted: true, folders: ["/mine"] } } });
	for (const event of ["chats-changed", `record-changed ${chat.id}`, "settings-changed", "sync-changed"]) assert.ok(heard.includes(event), event);

	stores.chatStore.deleteChat(chat.id);
	await post({ action: "sync" });
	await other.sync();
	assert.equal(fs.existsSync(file), false);
	assert.ok(!fs.readdirSync(drive, { recursive: true, withFileTypes: true }).some((entry) => entry.isFile() && fs.readFileSync(path.join(entry.parentPath, entry.name)).includes("sk-secret")));
	assert.equal((await post({ action: "leave" })).body.state, "off");
	assert.equal((await route.GET()).status, 200);
});

it("refuses records it cannot use", () => {
	const chat = { id: "a", messages: [], version: 2 };
	assert.equal(readableRecord("chats/a.json", JSON.stringify(chat)), "yes");
	assert.equal(readableRecord("chats/a.json", JSON.stringify({ ...chat, version: 99 })), "newer");
	assert.equal(readableRecord("chats/b.json", JSON.stringify(chat)), "no");
	assert.equal(readableRecord("chats/a.json", "{"), "no");
	assert.equal(readableRecord("settings.json", '{"version":99}'), "newer");
	assert.equal(readableRecord("graph/format.json", '{"version":99}'), "newer");
	assert.equal(readableRecord("graph/nodes.jsonl", "{"), "yes");
});

it("says how the folder stands", () => {
	const status = { folder: { path: "/d", name: "d" }, state: "ok", syncedAt: new Date().toISOString(), devices: [{ name: "me", app: "1", seenAt: "", self: true as const }], arriving: 0, afterRestart: 0 } as const;
	assert.deepEqual(syncLines({ ...status, devices: [...status.devices] }), ["Synced just now", "No other device uses this folder yet."]);
	assert.deepEqual(syncLines({ ...status, devices: [...status.devices, { name: "laptop", app: "1", seenAt: "" }], arriving: 2, afterRestart: 1 }).slice(1), [
		"2 changes are still on their way.", "Restart LearnHarness to get the latest flashcards and plugin settings.", "Also on: laptop."]);
	assert.match(syncLines({ ...status, devices: [], state: "unavailable" })[0]!, /kept here/);
});

it("chooses a folder by its path in a browser, and shows a refusal", async () => {
	const { window } = parseHTML("<html><body><main></main></body></html>");
	const globals = globalThis as unknown as Record<string, unknown>;
	const before = { window: globals.window, document: globals.document, fetch: globals.fetch, act: globals.IS_REACT_ACT_ENVIRONMENT };
	const sent: unknown[] = [];
	Object.assign(globals, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: async (_url: string, init?: { body: string }) => {
		if (!init) return Response.json({ folder: null, state: "off", devices: [], arriving: 0, afterRestart: 0 });
		sent.push(JSON.parse(init.body));
		return Response.json({ error: "This folder does not exist." }, { status: 400 });
	} });
	const { createRoot } = await import("react-dom/client");
	const main = window.document.querySelector("main")!;
	const root = createRoot(main as unknown as Element);
	try {
		await act(async () => { root.render(<FolderSync />); });
		const at = (id: string) => main.querySelector(`[data-testid="${id}"]`) as unknown as HTMLInputElement;
		assert.match(at("row-folder-sync").textContent!, /API keys stay on this device/);
		await act(async () => { at("folder-sync-choose").click(); });
		const input = at("folder-sync-path"), key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
		await act(async () => { (input as unknown as Record<string, { onChange(event: object): void }>)[key]!.onChange({ target: { value: "/nowhere" } }); });
		const form = main.querySelector("form")!;
		await act(async () => { (form as unknown as Record<string, { onSubmit(event: object): void }>)[key]!.onSubmit({ preventDefault() {} }); });
		assert.deepEqual(sent, [{ action: "choose", folder: "/nowhere" }]);
		assert.equal(at("folder-sync-error").textContent, "This folder does not exist.");
	} finally {
		await act(async () => { root.unmount(); });
		Object.assign(globals, { window: before.window, document: before.document, fetch: before.fetch, IS_REACT_ACT_ENVIRONMENT: before.act });
	}
});
