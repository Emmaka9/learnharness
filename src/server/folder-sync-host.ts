/**
 * Folder sync in this app: which records are in use, how each kind is saved,
 * and when to sync. The engine is folder-sync.ts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FOLDER_SYNC_DIR, PATHS } from "../../config.ts";
import packageJson from "../../package.json";
import { MAX_READABLE_CHAT_VERSION } from "../core/contracts.ts";
import { CURRENT_GRAPH_FORMAT_VERSION } from "../core/contracts/graph.ts";
import { emit, subscribe, type ServerEventType } from "../core/events.ts";
import { CURRENT_SETTINGS_VERSION } from "../core/settings.ts";
import { refreshWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";
import { saveSyncedChat } from "../store/chats.ts";
import { observeSettingsCommits, writeSettings } from "../store/settings.ts";
import { androidShell } from "../core/android-shell.ts";
import { chatDeletionReserved } from "./chat-deletion-reservation.ts";
import { compactionInFlight } from "./compaction.ts";
import { syncCustomProvider } from "./custom-provider.ts";
import { createFolderSync, type FolderSync } from "./folder-sync.ts";
import { extractionStatuses, isChatExtractionRunning } from "./observability.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** After a change here. Long enough for a turn's last writes to land together. */
const SETTLE_MS = 3_000;
/** To hear of changes elsewhere. A phone's radio and battery prefer less. */
const LOOK_MS = { computer: 60_000, phone: 5 * 60_000 };

const chatOf = (file: string) => /^chats\/(.+)\.json$/.exec(file)?.[1];

function inUse(file: string): boolean {
	const chat = chatOf(file);
	if (chat) return isTurnRunning(chat) || compactionInFlight(chat) || isChatExtractionRunning(chat) || chatDeletionReserved(chat);
	return file.startsWith("graph/") && extractionStatuses().length > 0;
}

/** Whether this version of the app can use a record. Never guesses at a newer one. */
export function readableRecord(file: string, text: string): "yes" | "no" | "newer" {
	if (!file.endsWith(".json")) return "yes";
	let value: { id?: unknown; version?: unknown; messages?: unknown };
	try { value = JSON.parse(text) as typeof value; } catch { return "no"; }
	if (!value || typeof value !== "object" || Array.isArray(value)) return "no";
	const version = typeof value.version === "number" ? value.version : 1;
	const chat = chatOf(file);
	if (chat) return version > MAX_READABLE_CHAT_VERSION ? "newer" : value.id === chat && Array.isArray(value.messages) ? "yes" : "no";
	if (file === "settings.json") return version > CURRENT_SETTINGS_VERSION ? "newer" : "yes";
	if (file === "graph/format.json") return version > CURRENT_GRAPH_FORMAT_VERSION ? "newer" : "yes";
	return "yes";
}

function save(file: string, text: string | null): void {
	const chat = chatOf(file);
	if (chat) return saveSyncedChat(chat, text);
	// Through the store, so the running app follows a changed policy at once.
	if (file === "settings.json" && text !== null) { writeSettings(JSON.parse(text)); return; }
	const target = path.join(/* turbopackIgnore: true */ PATHS.data, ...file.split("/"));
	if (text === null) {
		fs.rmSync(target, { force: true });
		removeLeftoverTemps(target);
		return;
	}
	fs.mkdirSync(path.dirname(target), { recursive: true });
	writeFileAtomicSync(target, text, { allowInPlaceFallback: true });
}

/** Tell open pages what to read again. */
function announce(files: readonly string[]): void {
	const some = (start: string) => files.some((file) => file.startsWith(start));
	if (some("chats/")) emit("chats-changed", {});
	for (const file of files) { const chat = chatOf(file); if (chat) emit("record-changed", { chatId: chat }); }
	if (some("jobs/")) emit("jobs-changed", {});
	if (some("graph/")) { emit("sources-changed", {}); emit("activity-changed", {}); }
	if (some("settings.json")) { syncCustomProvider(); refreshWorkerRequestAdmission(); }
	if (some("settings.json") || some("themes/") || some("prompts/")) emit("settings-changed", {});
}

interface Runtime { sync: FolderSync; started: boolean; soon?: ReturnType<typeof setTimeout>; later?: ReturnType<typeof setTimeout> }
function runtime(): Runtime {
	// One for the whole process: each Next route module would otherwise have its own.
	const global = globalThis as typeof globalThis & { __lhFolderSync?: Runtime };
	return global.__lhFolderSync ??= {
		started: false,
		sync: createFolderSync({
			dataDirectory: PATHS.data, stateDirectory: FOLDER_SYNC_DIR, appVersion: packageJson.version,
			deviceName: process.env.LH_DEVICE_NAME?.trim().slice(0, 60) || os.hostname().replace(/\.(?:local|lan|home)$/i, ""),
			inUse, readable: readableRecord, save, onRecords: announce, onStatus: () => emit("sync-changed", {}),
		}),
	};
}

const CHANGES: ReadonlySet<ServerEventType> = new Set(["turn-settled", "chats-changed", "jobs-changed", "record-changed", "side-chats-changed", "sources-changed", "activity-changed"]);

function syncSoon(delay = SETTLE_MS): void {
	const state = runtime();
	if (!state.sync.isOn() || state.soon) return;
	state.soon = setTimeout(() => {
		state.soon = undefined;
		clearTimeout(state.later);
		void state.sync.sync().finally(() => {
			clearTimeout(state.later);
			state.later = setTimeout(() => syncSoon(0), androidShell() ? LOOK_MS.phone : LOOK_MS.computer);
			state.later.unref();
		});
	}, delay);
	state.soon.unref();
}

/** Once, as the server starts and before its plugins do. Never keeps the app from starting. */
export async function startFolderSync(): Promise<void> {
	const state = runtime();
	if (state.started) return;
	state.started = true;
	try { await state.sync.start(); } catch (error) { console.error("[folder-sync] could not finish the last sync:", error); }
	subscribe((event) => { if (CHANGES.has(event.type)) syncSoon(); });
	observeSettingsCommits(() => syncSoon());
	syncSoon(0);
}

export const folderSync = {
	status: () => runtime().sync.status(),
	choose: async (folder: string, name?: string) => {
		await runtime().sync.choose(folder.startsWith("~/") ? path.join(/* turbopackIgnore: true */ os.homedir(), folder.slice(2)) : folder, name);
		syncSoon();
	},
	leave: () => runtime().sync.leave(),
	/** For a page that comes into view, and the button. */
	now: () => (runtime().sync.isOn() ? runtime().sync.sync() : Promise.resolve()),
};
