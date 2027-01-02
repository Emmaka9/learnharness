/**
 * FOLDER SYNC, the engine: keeps this device's records in step with a folder
 * that other devices use too. docs/folder-sync.md has the design and its limits.
 *
 * The app never works inside the shared folder. Each device keeps its own data
 * folder and exchanges versions through `learnharness-sync/`:
 *
 *   folder.json          marks the folder, so an unplugged drive is not "empty"
 *   devices/<id>.json    what one device has. Only that device writes it.
 *   files/<sha256>.gz    record contents, named by their hash, never changed
 *
 * So no two devices ever write one file, whatever carries the folder. A file
 * that is missing, cut off or damaged does not match its name, and waits.
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
	commonVersion, compareVersions, historyOf, incoming, joinRecords, joinVersions, needsRestart, outgoing, parseManifest,
	SYNC_FOLDERS, SYNC_FORMAT, syncKind, type SyncEntry, type SyncManifest, type SyncStatus, type VersionVector,
} from "../core/folder-sync.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";
import { FolderUnavailableError, openSyncFolder, type SyncFolder } from "../store/sync-folder.ts";

const SHARED = "learnharness-sync";
const DAY_MS = 24 * 60 * 60_000;
/** Contents nobody lists any more stay this long, for a device that is reading them now. */
const UNUSED_MS = DAY_MS;
const SET_ASIDE_MS = 30 * DAY_MS;
const MAX_BYTES = 256 * 1024 * 1024;

const README = `LearnHarness keeps your sessions, knowledge graph and settings in step between
devices through this folder. Please do not edit, rename or move anything in it.
API keys are not in here.
`;

export class SyncSetupError extends Error {}
class UpdateNeededError extends Error {}
class Missing extends Error {}

export interface FolderSyncDeps {
	/** This device's records (config.PATHS.data). */
	dataDirectory: string;
	/** Where this device notes what it has synced. Never inside dataDirectory: a copy of the records must not carry it. */
	stateDirectory: string;
	deviceName: string;
	appVersion: string;
	/** A turn, compaction or note extraction is using the record now. */
	inUse?(path: string): boolean;
	/** "newer": only a later version of the app understands it. */
	readable?(path: string, text: string): "yes" | "no" | "newer";
	/** Save or (null) delete one record, instead of plain file writes. Synchronous. */
	save?(path: string, text: string | null): void;
	/** After records from elsewhere were saved. */
	onRecords?(paths: readonly string[]): void;
	onStatus?(): void;
	openFolder?(location: string): SyncFolder;
	now?(): number;
}

interface Config { folder: string; name: string }
interface LocalEntry extends SyncEntry {
	/** Size and change time of the file that had this content, to skip reading it again. */
	stat?: [number, number];
}
interface State {
	folderId: string;
	deviceId: string;
	/** Changes this device has made. Counts on across records, so that no version number is ever used twice. */
	changes: number;
	/** Manifests it has written. */
	seq: number;
	/** Hash of the manifest last written, to notice a copied or restored device. */
	wrote: string;
	savedAt: number;
	cleanedAt: number;
	files: Record<string, LocalEntry>;
	/** Contents this device put in the folder, and when. Only these are its to clean up. */
	contents: Record<string, number>;
	/** Versions to take in before the plugins start, from `incoming/`. */
	waiting: Record<string, SyncEntry[]>;
	/** Records this version of the app is too old for. */
	newer: string[];
}

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const pack = promisify(gzip) as (data: string) => Promise<Buffer>;
const unpack = promisify(gunzip) as (data: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;
const newDeviceId = () => randomUUID().replaceAll("-", "").slice(0, 12);

function readJson<T>(file: string): T | null {
	try { return JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf8")) as T; } catch { return null; }
}
function saveJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(value), { mode: 0o600, allowInPlaceFallback: true });
}

/** A manifest carries a hash of itself: providers can show half a file. */
function sealManifest(manifest: SyncManifest): { bytes: Buffer; sum: string } {
	const body = JSON.stringify(manifest), sum = sha256(body);
	return { bytes: Buffer.from(`${sum}\n${body}\n`), sum };
}
function openManifest(bytes: Buffer): { manifest: SyncManifest; sum: string } | null {
	const text = bytes.toString("utf8"), cut = text.indexOf("\n");
	const sum = text.slice(0, cut), body = text.slice(cut + 1).trimEnd();
	if (cut !== 64 || sha256(body) !== sum) return null;
	const manifest = parseManifest(JSON.parse(body));
	return manifest && { manifest, sum };
}

export type FolderSync = ReturnType<typeof createFolderSync>;

export function createFolderSync(deps: FolderSyncDeps) {
	const now = deps.now ?? Date.now;
	const inUse = deps.inUse ?? (() => false);
	const readable = deps.readable ?? (() => "yes" as const);
	const configFile = path.join(/* turbopackIgnore: true */ deps.stateDirectory, "folder.json");
	const stateFile = path.join(/* turbopackIgnore: true */ deps.stateDirectory, "state.json");
	const incomingDirectory = path.join(/* turbopackIgnore: true */ deps.stateDirectory, "incoming");
	const asideDirectory = path.join(/* turbopackIgnore: true */ deps.stateDirectory, "set-aside");
	const open = deps.openFolder ?? ((location: string) => openSyncFolder(location, path.join(deps.stateDirectory, "exchange")));
	const local = (relative: string) => path.join(/* turbopackIgnore: true */ deps.dataDirectory, ...relative.split("/"));

	let config = readJson<Config>(configFile);
	let folder: SyncFolder | null = null;
	let tail: Promise<unknown> = Promise.resolve();
	let queued: Promise<void> | null = null;
	let status: SyncStatus = { folder: config && { path: config.folder, name: config.name }, state: config ? "working" : "off", devices: [], arriving: 0, afterRestart: 0 };

	function report(next: Partial<SyncStatus>): void {
		const before = JSON.stringify(status);
		status = { ...status, ...next };
		if (JSON.stringify(status) !== before) deps.onStatus?.();
	}

	let savedState = "";
	function saveState(state: State): void {
		const text = JSON.stringify(state);
		if (text === savedState) return; // most rounds find nothing new
		saveJson(stateFile, state);
		savedState = text;
	}

	const freshState = (folderId: string): State => ({
		folderId, deviceId: newDeviceId(), changes: 0, seq: 0, wrote: "", savedAt: 0, cleanedAt: now(), files: {}, contents: {}, waiting: {}, newer: [],
	});

	// ── This device's records ─────────────────────────────────────────────

	function readLocal(relative: string): string | null {
		try { return fs.readFileSync(/* turbopackIgnore: true */ local(relative), "utf8"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
	}

	function saveLocal(relative: string, text: string | null): void {
		if (deps.save) return deps.save(relative, text);
		if (text === null) {
			fs.rmSync(local(relative), { force: true });
			removeLeftoverTemps(local(relative));
			return;
		}
		fs.mkdirSync(path.dirname(local(relative)), { recursive: true });
		writeFileAtomicSync(local(relative), text, { allowInPlaceFallback: true });
	}

	/** Nothing a sync replaces for good is gone: it stays here for 30 days. */
	function setAside(relative: string, text: string): void {
		const file = path.join(/* turbopackIgnore: true */ asideDirectory, new Date(now()).toISOString().replaceAll(":", "-"), ...relative.split("/"));
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text, { mode: 0o600 });
	}

	function listLocal(): string[] {
		const out: string[] = [];
		const visit = (relative: string) => {
			let entries: fs.Dirent[];
			try { entries = fs.readdirSync(/* turbopackIgnore: true */ local(relative), { withFileTypes: true }); } catch { return; }
			for (const entry of entries) {
				const name = relative ? `${relative}/${entry.name}` : entry.name;
				if (entry.isFile() && syncKind(name)) out.push(name);
			}
		};
		for (const place of SYNC_FOLDERS) {
			if (!place.endsWith("/*")) { visit(place); continue; }
			const parent = place.slice(0, -2);
			try {
				for (const entry of fs.readdirSync(/* turbopackIgnore: true */ local(parent), { withFileTypes: true })) if (entry.isDirectory()) visit(`${parent}/${entry.name}`);
			} catch { /* no such folder yet */ }
		}
		return out;
	}

	/** Every record is gone at once: this device was cleared. That is no wish to delete them everywhere. */
	function wasCleared(state: State): boolean {
		const known = Object.entries(state.files).filter(([, entry]) => entry.hash !== null);
		return known.length > 0 && !known.some(([name]) => fs.existsSync(/* turbopackIgnore: true */ local(name)));
	}

	/** Note what changed here since the last look. Returns the records to leave alone this time. */
	async function noteChanges(state: State, others: readonly { files: Record<string, SyncEntry> }[], joining: boolean): Promise<Set<string>> {
		const skip = new Set<string>();
		const present = new Set(listLocal());
		const elsewhere = (name: string) => new Set(others.map(({ files }) => files[name]?.hash ?? null));
		for (const name of present) {
			if (inUse(name)) { skip.add(name); continue; }
			const entry = state.files[name];
			let stat: fs.Stats;
			try { stat = fs.statSync(/* turbopackIgnore: true */ local(name)); } catch { skip.add(name); continue; }
			if (entry?.hash && entry.stat?.[0] === stat.size && entry.stat[1] === stat.mtimeMs) continue;
			await new Promise<void>((resolve) => { setImmediate(resolve); }); // reading hundreds of sessions must not hold up a reply
			const raw = readLocal(name);
			const text = raw === null || readable(name, raw) !== "yes" ? null : outgoing(syncKind(name)!, name, raw);
			if (text === null) { skip.add(name); continue; }
			const hash = sha256(text);
			const before = syncKind(name) === "chat" && entry?.hash !== hash ? entry?.prev?.find((version) => version.hash === hash) : undefined;
			if (before && entry) {
				// A session never returns to an earlier state by itself: a backup was put back. The newer one is still good.
				state.files[name] = { ...entry, ...before };
			} else if (entry?.hash !== hash) {
				state.files[name] = {
					hash, v: { ...entry?.v, [state.deviceId]: ++state.changes },
					// A device that joins brings its records, but not its say in settings both have.
					at: new Date(joining && syncKind(name) !== "note" ? 0 : stat.mtimeMs).toISOString(),
					by: deps.deviceName, prev: historyOf([entry], elsewhere(name)),
				};
			}
			state.files[name]!.stat = [stat.size, stat.mtimeMs];
		}
		for (const [name, entry] of Object.entries(state.files)) {
			if (entry.hash === null || present.has(name)) continue;
			if (inUse(name)) { skip.add(name); continue; }
			state.files[name] = { hash: null, v: { ...entry.v, [state.deviceId]: ++state.changes }, at: new Date(now()).toISOString(), by: deps.deviceName, prev: historyOf([entry], elsewhere(name)) };
		}
		return skip;
	}

	/** The record as it travels, if it still is the version in `entry`. */
	function currentText(name: string, entry: SyncEntry | undefined): string | null {
		if (!entry?.hash) return null;
		const raw = readLocal(name);
		const text = raw === null ? null : outgoing(syncKind(name)!, name, raw);
		return text !== null && sha256(text) === entry.hash ? text : null;
	}

	// ── Taking in what others have ────────────────────────────────────────

	type Contents = (hash: string) => Promise<string>;

	async function takeIn(state: State, name: string, theirs: readonly SyncEntry[], contents: Contents, starting: boolean, saved: string[]): Promise<void> {
		const kind = syncKind(name)!;
		const mine = state.files[name];
		const relation = (entry: SyncEntry, other: SyncEntry) => {
			const found = compareVersions(entry.v, other.v);
			return found === "same" && entry.hash !== other.hash ? "apart" : found;
		};
		const news = theirs.filter((other) => !mine || ["older", "apart"].includes(relation(mine, other)));
		if (!news.length) return;
		if (needsRestart(name) && !starting && news.some((other) => other.hash !== (mine?.hash ?? null))) {
			fs.mkdirSync(incomingDirectory, { recursive: true });
			for (const entry of news) {
				for (const hash of [entry.hash, mine && commonVersion(mine, entry)?.hash]) {
					if (!hash) continue;
					const file = path.join(/* turbopackIgnore: true */ incomingDirectory, hash);
					if (!fs.existsSync(/* turbopackIgnore: true */ file)) writeFileAtomicSync(file, await contents(hash), { mode: 0o600 });
				}
			}
			state.waiting[name] = news.map((entry) => ({ ...entry }));
			return;
		}
		const textOf = async (entry: SyncEntry): Promise<string | null> => {
			if (entry.hash === null) return null;
			const text = (entry.hash === mine?.hash ? currentText(name, mine) : null) ?? await contents(entry.hash);
			const verdict = readable(name, text);
			if (verdict === "newer") throw new UpdateNeededError();
			if (verdict === "no") throw new Missing();
			return text;
		};
		let result: SyncEntry | undefined = mine;
		let text: string | null | undefined; // of `result`, once it was needed
		const also: { path: string; text: string }[] = [];
		const elsewhere = new Set(theirs.map(({ hash }) => hash));
		const aside: string[] = [];
		for (const other of news) {
			const found = result ? relation(result, other) : "older";
			if (found === "newer" || found === "same") continue;
			if (found === "older") { result = other; text = undefined; continue; }
			const one: SyncEntry = result!;
			const v: VersionVector = joinVersions(one.v, other.v);
			const later = [one, other].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : (a.hash ?? "") < (b.hash ?? "") ? 1 : -1))[0]!;
			const shared = { v, at: later.at, by: later.by, prev: historyOf([one, other], elsewhere) };
			// A deletion gives way to a change made without knowing of it.
			if (one.hash === null || other.hash === null || one.hash === other.hash) {
				const kept: SyncEntry = one.hash === null ? other : one;
				if (kept !== one) text = undefined;
				result = { ...shared, hash: kept.hash };
				continue;
			}
			const [oneText, otherText] = [text ?? await textOf(one), await textOf(other)] as [string, string];
			const past = commonVersion(one, other);
			let base: string | null = null;
			if (past) { try { base = await contents(past.hash); } catch { /* cleaned up: join without it */ } }
			const joined = joinRecords(kind, name, { ...one, hash: one.hash, text: oneText }, { ...other, hash: other.hash, text: otherText }, base);
			if (joined.lost !== undefined && name !== "graph/positions.json") aside.push(joined.lost);
			if (joined.also) also.push(joined.also);
			const hash = sha256(joined.text);
			if (hash !== one.hash && hash !== other.hash) v[state.deviceId] = ++state.changes;
			result = { ...shared, hash };
			text = joined.text;
		}
		if (!result) return;
		const unchanged = result.hash === (mine?.hash ?? null);
		if (unchanged && !also.length && !aside.length) {
			state.files[name] = { ...result, ...(mine?.stat ? { stat: mine.stat } : {}) };
			return;
		}
		text ??= await textOf(result);

		// From here on nothing waits, so no turn can start and no other write can come between.
		if (inUse(name)) return;
		const raw = readLocal(name);
		if (mine?.hash ? raw === null || currentText(name, mine) === null : raw !== null) return; // changed while we read: next time
		for (const [index, copy] of aside.entries()) setAside(index ? `${name}.${index}` : name, copy);
		if (text === null && raw !== null) setAside(name, raw);
		// Even when this device's own version stays: the other's words have to be somewhere.
		for (const copy of also) {
			if (readLocal(copy.path) !== null) continue;
			saveLocal(copy.path, copy.text);
			saved.push(copy.path);
			// Announced together with the version that took its place.
			const past = state.files[copy.path];
			state.files[copy.path] = { hash: sha256(copy.text), v: { ...past?.v, [state.deviceId]: ++state.changes }, at: new Date(now()).toISOString(), by: deps.deviceName, prev: historyOf([past], new Set()) };
		}
		if (unchanged) {
			state.files[name] = { ...result, ...(mine?.stat ? { stat: mine.stat } : {}) };
			return;
		}
		saveLocal(name, text === null ? null : incoming(kind, text, raw));
		saved.push(name);
		state.files[name] = result;
	}

	/** Take in several devices' records, one by one. A problem with one record leaves the others alone. */
	async function takeInAll(state: State, sources: readonly { files: Record<string, SyncEntry>; contents: Contents }[], skip: ReadonlySet<string>, starting = false) {
		const names = new Set(sources.flatMap(({ files }) => Object.keys(files)));
		const saved: string[] = [], tally = { arriving: 0, newer: [] as string[] };
		// The graph's files are one record: a newer format anywhere stops all of them.
		const blocked = new Set<string>();
		for (const name of [...names].sort((a, b) => Number(b === "graph/format.json") - Number(a === "graph/format.json"))) {
			if (skip.has(name)) continue;
			if (blocked.has(name.split("/")[0]!)) { tally.newer.push(name); continue; }
			const theirs = sources.flatMap(({ files }) => (files[name] ? [files[name]] : []));
			const contents: Contents = async (hash) => {
				for (const source of sources) {
					try { return await source.contents(hash); } catch (error) { if (!(error instanceof Missing)) throw error; }
				}
				throw new Missing();
			};
			try {
				await takeIn(state, name, theirs, contents, starting, saved);
			} catch (error) {
				if (error instanceof Missing) tally.arriving++;
				else if (error instanceof UpdateNeededError) {
					tally.newer.push(name);
					if (name === "graph/format.json") blocked.add("graph");
				} else throw error;
			}
		}
		if (saved.length) deps.onRecords?.(saved);
		return { saved, ...tally };
	}

	// ── The shared folder ─────────────────────────────────────────────────

	const contentsIn = (shared: SyncFolder): Contents => async (hash) => {
		const bytes = await shared.read(`${SHARED}/files/${hash}.gz`);
		if (!bytes) throw new Missing();
		let text: Buffer;
		try { text = await unpack(bytes, { maxOutputLength: MAX_BYTES }); } catch { throw new Missing(); }
		if (sha256(text) !== hash) throw new Missing();
		return text.toString("utf8");
	};

	async function readMarker(shared: SyncFolder): Promise<string | null> {
		const bytes = await shared.read(`${SHARED}/folder.json`);
		if (!bytes) return null;
		let marker: { format?: unknown; id?: unknown };
		try { marker = JSON.parse(bytes.toString("utf8")) as typeof marker; } catch { throw new FolderUnavailableError("The sync folder is still arriving"); }
		if (typeof marker.format !== "number" || typeof marker.id !== "string") throw new FolderUnavailableError("The sync folder is still arriving");
		if (marker.format > SYNC_FORMAT) throw new UpdateNeededError();
		return marker.id;
	}

	async function exchange(shared: SyncFolder): Promise<void> {
		const folderId = await readMarker(shared);
		if (folderId === null) throw new FolderUnavailableError("The sync folder is not there");
		let state = readJson<State>(stateFile);
		const joining = state?.folderId !== folderId || wasCleared(state);
		if (!state || joining) state = freshState(folderId);

		const listed = (await shared.list(`${SHARED}/devices`) ?? []).filter(({ name, folder: isFolder }) => !isFolder && /^[a-z0-9]{12}\.json$/.test(name));
		const others: SyncManifest[] = [];
		let complete = true, updateNeeded = false;
		for (const { name } of listed) {
			const bytes = await shared.read(`${SHARED}/devices/${name}`);
			let opened: ReturnType<typeof openManifest> = null;
			try { opened = bytes && openManifest(bytes); } catch { /* half a file */ }
			const own = name === `${state.deviceId}.json`;
			if (!opened) { if (!own) complete = false; continue; }
			if (!own) {
				if (opened.manifest.format > SYNC_FORMAT) { updateNeeded = true; complete = false; } else others.push(opened.manifest);
			} else if (opened.manifest.seq > state.seq || (opened.manifest.seq === state.seq && opened.sum !== state.wrote)) {
				// Another copy of this device wrote that: its files were copied, or put back from a backup.
				// Counting on under the same name would make changes here look old, so take a new one.
				state.deviceId = newDeviceId();
				state.changes = 0;
				state.seq = 0;
				state.contents = {};
				others.push(opened.manifest);
			}
		}

		const before = JSON.stringify(Object.entries(state.files).map(([name, { stat: _, ...entry }]) => [name, entry]));
		const skip = await noteChanges(state, others, joining && others.length > 0);
		const taken = await takeInAll(state, others.map(({ files }) => ({ files, contents: contentsIn(shared) })), skip);
		for (const name of Object.keys(state.waiting)) if (!needsWaiting(state, name)) delete state.waiting[name];
		state.newer = taken.newer;

		const files = Object.fromEntries(Object.entries(state.files).map(([name, { stat: _, ...entry }]) => [name, entry]));
		const own = listed.some(({ name }) => name === `${state!.deviceId}.json`);
		if (!own || JSON.stringify(Object.entries(files)) !== before || now() - state.savedAt > DAY_MS) {
			// Contents first, then the list that names them.
			const there = new Set((await shared.list(`${SHARED}/files`) ?? []).map(({ name }) => name));
			for (const [name, entry] of Object.entries(state.files)) {
				if (!entry.hash || there.has(`${entry.hash}.gz`)) continue;
				const text = currentText(name, entry);
				if (text === null) continue; // changed again already: the next round has it
				await shared.write(`${SHARED}/files/${entry.hash}.gz`, await pack(text));
				there.add(`${entry.hash}.gz`);
				state.contents[entry.hash] = now();
			}
			const savedAt = now();
			const sealed = sealManifest({ format: SYNC_FORMAT, device: { id: state.deviceId, name: deps.deviceName, app: deps.appVersion }, seq: state.seq + 1, savedAt: new Date(savedAt).toISOString(), files });
			state = { ...state, seq: state.seq + 1, wrote: sealed.sum, savedAt };
			saveState(state); // before the folder has it, so a crash between the two is not mistaken for a copy
			await shared.write(`${SHARED}/devices/${state.deviceId}.json`, sealed.bytes);
		}
		if (complete && now() - state.cleanedAt > DAY_MS) await cleanUp(state, shared, others);
		saveState(state);
		report({
			state: updateNeeded || taken.newer.length ? "update-needed" : "ok", problem: undefined, syncedAt: new Date(now()).toISOString(),
			arriving: taken.arriving, afterRestart: Object.keys(state.waiting).length,
			devices: [
				{ name: deps.deviceName, app: deps.appVersion, seenAt: new Date(state.savedAt).toISOString(), self: true as const },
				...others.map(({ device, savedAt }) => ({ name: device.name, app: device.app, seenAt: savedAt })),
			],
		});
	}

	function needsWaiting(state: State, name: string): boolean {
		const mine = state.files[name];
		return !mine || state.waiting[name]!.some((entry) => entry.hash !== mine.hash && compareVersions(mine.v, entry.v) !== "newer");
	}

	async function cleanUp(state: State, shared: SyncFolder, others: readonly SyncManifest[]): Promise<void> {
		const used = new Set([...others.map(({ files }) => files), state.files].flatMap((files) => Object.values(files)
			.flatMap(({ hash, prev }) => [hash, ...(prev ?? []).map((version) => version.hash)])));
		for (const [hash, wroteAt] of Object.entries(state.contents)) {
			if (used.has(hash) || now() - wroteAt < UNUSED_MS) continue;
			await shared.remove(`${SHARED}/files/${hash}.gz`);
			delete state.contents[hash];
		}
		for (const [directory, keep] of [
			[asideDirectory, (name: string) => now() - Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3")) < SET_ASIDE_MS],
			[incomingDirectory, () => Object.keys(state.waiting).length > 0],
		] as const) {
			let names: string[] = [];
			try { names = fs.readdirSync(/* turbopackIgnore: true */ directory); } catch { /* none yet */ }
			for (const name of names) if (!keep(name)) fs.rmSync(path.join(/* turbopackIgnore: true */ directory, name), { recursive: true, force: true });
		}
		state.cleanedAt = now();
	}

	async function round(): Promise<void> {
		if (!config) return;
		try {
			folder ??= open(config.folder);
			await exchange(folder);
		} catch (error) {
			folder = null;
			if (error instanceof UpdateNeededError) report({ state: "update-needed" });
			else if (error instanceof FolderUnavailableError) report({ state: "unavailable" });
			else {
				console.error("[folder-sync]", error);
				report({ state: "failed", problem: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	/** Everything that touches the state takes its turn. */
	function inTurn<T>(work: () => Promise<T>): Promise<T> {
		const run = tail.then(work);
		tail = run.catch(() => {});
		return run;
	}

	/** Sync now. Calls that come during a sync share one more after it. */
	function sync(): Promise<void> {
		return queued ??= inTurn(() => { queued = null; return round(); });
	}

	// ── Choosing and leaving a folder ─────────────────────────────────────

	/** Records of a plain LearnHarness data folder that lies in the chosen one: a copy someone keeps there. */
	async function plainRecords(shared: SyncFolder, location: string): Promise<{ files: Record<string, SyncEntry>; contents: Contents }[]> {
		const sources = [];
		for (const root of ["", "data"]) {
			if (!location.startsWith("content://")) {
				try {
					if (fs.realpathSync(path.join(/* turbopackIgnore: true */ location, root)) === fs.realpathSync(/* turbopackIgnore: true */ deps.dataDirectory)) continue;
				} catch { /* one of them does not exist */ }
			}
			const files: Record<string, SyncEntry> = {}, texts = new Map<string, string>();
			const places: string[] = SYNC_FOLDERS.filter((place) => !place.endsWith("/*"));
			for (let index = 0; index < places.length; index++) {
				const place = places[index]!;
				for (const entry of await shared.list([root, place].filter(Boolean).join("/")) ?? []) {
					const name = place ? `${place}/${entry.name}` : entry.name;
					if (entry.folder) { if (place === "prompts") places.push(name); continue; }
					const kind = syncKind(name);
					if (!kind) continue;
					const raw = (await shared.read(root ? `${root}/${name}` : name))?.toString("utf8");
					const text = raw === undefined || readable(name, raw) !== "yes" ? null : outgoing(kind, name, raw);
					if (text === null) continue;
					const hash = sha256(text);
					texts.set(hash, text);
					files[name] = { hash, v: { [`import-${hash.slice(0, 16)}`]: 1 }, at: new Date(entry.modified || 0).toISOString(), by: "this folder" };
				}
			}
			sources.push({ files, contents: async (hash: string) => { const text = texts.get(hash); if (text === undefined) throw new Missing(); return text; } });
		}
		return sources;
	}

	/** Point this device at a folder. Joins the records already there; a folder's own plain copy of records is imported once. */
	const choose = (location: string, name?: string): Promise<void> => inTurn(async () => {
		const android = location.startsWith("content://");
		if (!android && !path.isAbsolute(location)) throw new SyncSetupError("Choose a folder by its full path.");
		const target = android ? location : path.resolve(/* turbopackIgnore: true */ location);
		let shared: SyncFolder;
		let folderId: string | null;
		let imported: Awaited<ReturnType<typeof plainRecords>> = [];
		try {
			shared = open(target);
			if (await shared.list("") === null) throw new SyncSetupError("This folder does not exist.");
			folderId = await readMarker(shared);
			// Find out now, not in the middle of a lesson, if the folder cannot be written.
			const probe = `${SHARED}/check-${randomUUID()}`;
			await shared.write(probe, Buffer.from("check"));
			if ((await shared.read(probe))?.toString() !== "check") throw new SyncSetupError("This folder does not keep what is written to it.");
			await shared.remove(probe);
			if (folderId === null) {
				imported = await plainRecords(shared, target);
				folderId = randomUUID();
				await shared.write(`${SHARED}/README.txt`, Buffer.from(README));
				await shared.write(`${SHARED}/folder.json`, Buffer.from(JSON.stringify({ format: SYNC_FORMAT, id: folderId })));
			}
		} catch (error) {
			if (error instanceof SyncSetupError) throw error;
			if (error instanceof UpdateNeededError) throw new SyncSetupError("A newer version of LearnHarness uses this folder. Update LearnHarness on this device first.");
			console.error("[folder-sync]", error);
			throw new SyncSetupError("LearnHarness cannot read and write this folder.");
		}
		config = { folder: target, name: name?.trim() || (android ? "Chosen folder" : path.basename(target) || target) };
		folder = shared;
		saveJson(configFile, config);
		report({ folder: { path: config.folder, name: config.name }, state: "working", problem: undefined, devices: [] });
		if (imported.some(({ files }) => Object.keys(files).length)) {
			const state = freshState(folderId);
			const skip = await noteChanges(state, imported, true);
			await takeInAll(state, imported, skip);
			saveState(state);
		}
		await round();
	});

	/** Stop using the folder. Everything stays, here and there. */
	const leave = (): Promise<void> => inTurn(async () => {
		config = null;
		folder = null;
		fs.rmSync(configFile, { force: true });
		fs.rmSync(stateFile, { force: true });
		savedState = "";
		report({ folder: null, state: "off", problem: undefined, syncedAt: undefined, devices: [], arriving: 0, afterRestart: 0 });
	});

	/** Before the plugins start: take in what had to wait for that. Reads only this device's disk. */
	const start = (): Promise<void> => inTurn(async () => {
		const state = config && readJson<State>(stateFile);
		if (!state || !Object.keys(state.waiting).length) return;
		const contents: Contents = async (hash) => {
			try { return await fs.promises.readFile(path.join(/* turbopackIgnore: true */ incomingDirectory, hash), "utf8"); } catch { throw new Missing(); }
		};
		const entries = Object.entries(state.waiting);
		const sources = Array.from({ length: Math.max(...entries.map(([, list]) => list.length)) }, (_, index) =>
			({ files: Object.fromEntries(entries.flatMap(([name, list]) => (list[index] ? [[name, list[index]]] : []))), contents }));
		await takeInAll(state, sources, await noteChanges(state, sources, false), true);
		state.waiting = {};
		saveState(state);
		fs.rmSync(incomingDirectory, { recursive: true, force: true });
	});

	return { sync, choose, leave, start, status: () => status, isOn: () => config !== null };
}
