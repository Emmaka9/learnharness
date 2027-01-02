/**
 * FOLDER SYNC, the pure half: which records travel between devices, how two
 * versions of one record relate, and how versions written apart are joined.
 * docs/folder-sync.md explains the design; server/folder-sync.ts does the IO.
 *
 * Every join is symmetric: two devices that join the same two versions write
 * the same bytes, so they never answer each other's joins with new ones.
 * Nothing here drops text a person or the tutor wrote. What cannot be joined
 * is kept twice (a session) or handed back as `lost`, for the caller to set aside.
 *
 * Browser-safe: no node imports.
 */
import { canMoveFolder, parseSourceOrganization, type SourceOrganization } from "./source-organization.ts";

/** How often each device has changed a record, by device id. */
export type VersionVector = Record<string, number>;

export interface SyncVersion { hash: string; v: VersionVector }

/** One record as a device last had it. `hash` null: deleted there. */
export interface SyncEntry {
	hash: string | null;
	v: VersionVector;
	/** When, and on which device, this version was written. */
	at: string;
	by: string;
	/** Earlier versions, newest first. A join looks here for the version both sides started from. */
	prev?: SyncVersion[];
}

export interface SyncManifest {
	format: number;
	device: { id: string; name: string; app: string };
	seq: number;
	savedAt: string;
	files: Record<string, SyncEntry>;
}

export const SYNC_FORMAT = 1;
/** Recent versions to keep listed, and the most in all. */
const RECENT = 3, MAX_PREV = 12;

// ─── Status, for the settings page ──────────────────────────────────────────

export interface SyncDevice { name: string; app: string; seenAt: string; self?: true }
export interface SyncStatus {
	/** Null: this device uses no folder. */
	folder: { path: string; name: string } | null;
	state: "off" | "working" | "ok" | "unavailable" | "update-needed" | "failed";
	/** Set with "failed". */
	problem?: string;
	syncedAt?: string;
	devices: SyncDevice[];
	/** Changes another device announced whose contents have not reached this folder yet. */
	arriving: number;
	/** Changes that take effect when the app starts again. */
	afterRestart: number;
}

// ─── Which records travel ───────────────────────────────────────────────────

export type SyncKind = "settings" | "chat" | "job" | "ledger" | "json" | "note" | "text";

const ID = "[A-Za-z0-9_-]+";
const RULES: readonly (readonly [RegExp, SyncKind])[] = [
	[/^settings\.json$/, "settings"],
	[new RegExp(`^chats/${ID}\\.json$`), "chat"],
	[new RegExp(`^jobs/${ID}\\.json$`), "job"],
	[/^graph\/(?:nodes|chains|sessions|coverage)\.jsonl$/, "ledger"],
	[/^graph\/(?:sources|source-organization|positions|render-settings|format)\.json$/, "json"],
	[new RegExp(`^themes/${ID}\\.json$`), "json"],
	[/^prompts\/(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/, "text"],
	[new RegExp(`^core-plugin-data/session-notes/${ID}\\.md$`), "note"],
	[/^core-plugin-data\/flashcards\/flashcards\.json$/, "json"],
	[/^core-plugin-data\/flashcards\/sources\/[0-9a-f-]{36}\.md$/i, "text"],
	[/^core-plugin-data\/(?:drawing-pad|rich-code-blocks)\/settings\.json$/, "json"],
];

/** An allow-list, and the only gate for paths another device names: API keys,
 * sign-ins, plugin code, caches and speech models match nothing here. */
export function syncKind(path: string): SyncKind | null {
	return RULES.find(([rule]) => rule.test(path))?.[1] ?? null;
}

/** The folders the rules reach, for a listing. */
export const SYNC_FOLDERS = [
	"", "chats", "jobs", "graph", "themes", "prompts", "prompts/*",
	"core-plugin-data/session-notes", "core-plugin-data/flashcards", "core-plugin-data/flashcards/sources",
	"core-plugin-data/drawing-pad", "core-plugin-data/rich-code-blocks",
] as const;

/** These plugins read their file once, when they start, and later write all of
 * it. A change under a running plugin would be overwritten, so it waits. */
export function needsRestart(path: string): boolean {
	return path.startsWith("core-plugin-data/") && !path.startsWith("core-plugin-data/session-notes/");
}

// ─── Versions ───────────────────────────────────────────────────────────────

export function compareVersions(a: VersionVector, b: VersionVector): "same" | "newer" | "older" | "apart" {
	let newer = false, older = false;
	for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
		const x = a[id] ?? 0, y = b[id] ?? 0;
		if (x > y) newer = true;
		if (x < y) older = true;
	}
	return newer ? (older ? "apart" : "newer") : older ? "older" : "same";
}

export function joinVersions(a: VersionVector, b: VersionVector): VersionVector {
	const out: VersionVector = {};
	for (const id of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) out[id] = Math.max(a[id] ?? 0, b[id] ?? 0);
	return out;
}

const weight = (v: VersionVector) => Object.values(v).reduce((sum, n) => sum + n, 0);
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function versionsOf(entries: readonly (SyncEntry | undefined)[]): SyncVersion[] {
	const found = new Map<string, SyncVersion>();
	for (const entry of entries) {
		for (const { hash, v } of entry ? [...(entry.hash ? [{ hash: entry.hash, v: entry.v }] : []), ...(entry.prev ?? [])] : []) {
			found.set(JSON.stringify([hash, Object.entries(v).sort(([a], [b]) => order(a, b))]), { hash, v });
		}
	}
	return [...found].sort(([a, x], [b, y]) => weight(y.v) - weight(x.v) || order(a, b)).map(([, version]) => version);
}

/** The history of a version that replaces or joins these. Besides the latest,
 * it keeps whatever another device still has (`elsewhere`, by hash): that is
 * where a join with that device will have to start, however long it was away. */
export function historyOf(entries: readonly (SyncEntry | undefined)[], elsewhere: ReadonlySet<string | null>): SyncVersion[] {
	return versionsOf(entries).filter(({ hash }, index) => index < RECENT || elsewhere.has(hash)).slice(0, MAX_PREV);
}

/** The newest version both sides are known to come from. */
export function commonVersion(a: SyncEntry, b: SyncEntry): SyncVersion | undefined {
	const reached = (version: SyncVersion, entry: SyncEntry) => ["same", "older"].includes(compareVersions(version.v, entry.v));
	return versionsOf([a, b]).find((version) => reached(version, a) && reached(version, b));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isVector = (value: unknown): value is VersionVector => isObject(value) &&
	Object.entries(value).every(([id, n]) => /^[a-z0-9-]{1,80}$/.test(id) && Number.isSafeInteger(n) && (n as number) > 0);

/** Null when the text is not a whole manifest. Entries this version does not know are left out. */
export function parseManifest(raw: unknown): SyncManifest | null {
	if (!isObject(raw) || !Number.isSafeInteger(raw.format) || !Number.isSafeInteger(raw.seq) || !isObject(raw.device) || !isObject(raw.files)) return null;
	const { id, name, app } = raw.device;
	if (typeof id !== "string" || typeof name !== "string" || typeof app !== "string" || typeof raw.savedAt !== "string") return null;
	const files: Record<string, SyncEntry> = {};
	for (const [path, entry] of Object.entries(raw.files)) {
		if (!syncKind(path) || !isObject(entry) || (entry.hash !== null && !isHash(entry.hash)) || !isVector(entry.v)) continue;
		const prev = Array.isArray(entry.prev) ? entry.prev.filter((p): p is SyncVersion => isObject(p) && isHash(p.hash) && isVector(p.v)) : [];
		files[path] = {
			hash: entry.hash, v: entry.v,
			at: typeof entry.at === "string" ? entry.at : "", by: typeof entry.by === "string" ? entry.by.slice(0, 60) : "another device",
			...(prev.length ? { prev: prev.slice(0, MAX_PREV) } : {}),
		};
	}
	return { format: raw.format as number, device: { id, name: name.slice(0, 60), app }, seq: raw.seq as number, savedAt: raw.savedAt, files };
}

// ─── What stays on a device ─────────────────────────────────────────────────

/** Settings about this machine: what it lets the agent read, its microphone
 * and speech engine, the programs it has, and its half of a key binding. */
const LOCAL_SECTIONS = ["dictation", "claudeCode", "antigravity"] as const;

function withoutLocalSettings(settings: Record<string, unknown>): Record<string, unknown> {
	const out = { ...settings };
	for (const key of LOCAL_SECTIONS) delete out[key];
	if (isObject(out.agent)) {
		const { fileAccess: _, ...agent } = out.agent;
		if (Object.keys(agent).length) out.agent = agent; else delete out.agent;
	}
	if (isObject(out.customProvider)) {
		const { credentialBindingId: _, ...provider } = out.customProvider;
		out.customProvider = provider;
	}
	return out;
}

/** An Antigravity conversation exists only on the computer that holds it. */
function withoutResume(chat: Record<string, unknown>): Record<string, unknown> {
	const { antigravityResume: _, ...out } = chat;
	if (Array.isArray(out.sideChats)) {
		out.sideChats = out.sideChats.map((side) => {
			if (!isObject(side)) return side;
			const { antigravityResume: _side, ...rest } = side;
			return rest;
		});
	}
	return out;
}

const write = (value: unknown) => JSON.stringify(value, null, "\t");

/** The text of a record as it travels, or null if it is not ready to: it is
 * damaged, or belongs to work that only this device can finish. */
export function outgoing(kind: SyncKind, path: string, text: string): string | null {
	if (kind === "note" || kind === "text" || kind === "ledger") return text;
	let value: unknown;
	try { value = JSON.parse(text); } catch { return null; }
	if (!isObject(value)) return null;
	if (kind === "settings") return write(withoutLocalSettings(value));
	// Another device would start a running job again, and deliver a result twice.
	if (kind === "job" && (value.status === "running" || (isObject(value.delivery) && value.delivery.status === "pending"))) return null;
	if (path.endsWith("/flashcards.json") && JSON.stringify(value.batches ?? []).match(/"status":"(?:queued|running)"/)) return null;
	if (kind === "chat" && text.includes('"antigravityResume"')) return write(withoutResume(value));
	return text;
}

/** The text to save on this device for a version that arrived. */
export function incoming(kind: SyncKind, text: string, current: string | null): string {
	if (current === null || (kind !== "settings" && kind !== "chat")) return text;
	let here: unknown;
	try { here = JSON.parse(current); } catch { return text; }
	if (!isObject(here)) return text;
	const next = JSON.parse(text) as Record<string, unknown>;
	if (kind === "chat") {
		// Same transcript, so this device can still continue its native conversation.
		if (!here.antigravityResume || !equal(here.messages, next.messages)) return text;
		return write({ ...next, antigravityResume: here.antigravityResume });
	}
	for (const key of LOCAL_SECTIONS) if (here[key] !== undefined) next[key] = here[key];
	if (isObject(here.agent) && here.agent.fileAccess !== undefined) next.agent = { ...(isObject(next.agent) ? next.agent : {}), fileAccess: here.agent.fileAccess };
	if (isObject(here.customProvider) && isObject(next.customProvider) && here.customProvider.credentialBindingId !== undefined && here.customProvider.baseUrl === next.customProvider.baseUrl) {
		next.customProvider = { ...next.customProvider, credentialBindingId: here.customProvider.credentialBindingId };
	}
	return write(next);
}

// ─── Joining versions written apart ─────────────────────────────────────────

export interface JoinSide { text: string; hash: string; at: string; by: string }
export interface Joined {
	text: string;
	/** Another record to save beside it: the session as it went on elsewhere. */
	also?: { path: string; text: string };
	/** A version whose words are in none of them, at least not all. */
	lost?: string;
}

export function equal(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => equal(value, b[i]));
	if (!isObject(a) || !isObject(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

/** Parts that only make sense together: one side's, never a mixture. */
const WHOLE = new Set(["model", "schedule"]);

function identity(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (!isObject(value)) return null;
	for (const key of ["id", "requestId", "startedAt"]) if (typeof value[key] === "string") return `${key}:${value[key]}`;
	return null;
}

function joinArrays(base: unknown, a: readonly unknown[], b: readonly unknown[]): unknown[] {
	const index = (list: readonly unknown[]) => {
		const out = new Map<string, unknown>();
		for (const value of list) {
			const id = identity(value);
			if (id === null || out.has(id)) return null;
			out.set(id, value);
		}
		return out;
	};
	const mapA = index(a), mapB = index(b), mapBase = index(Array.isArray(base) ? base : []);
	if (!mapA || !mapB) {
		const [short, long] = a.length <= b.length ? [a, b] : [b, a];
		return [...(short.every((value, i) => equal(value, long[i])) ? long : a)];
	}
	const out: unknown[] = [];
	for (const [id, value] of [...mapA, ...[...mapB].filter(([key]) => !mapA.has(key))]) {
		const other = mapA.has(id) ? mapB.get(id) : undefined;
		const before = mapBase?.get(id);
		if (other !== undefined) out.push(joinValues(before, value, other));
		else if (before === undefined || !equal(before, value)) out.push(value); // else the other side removed it
	}
	return out;
}

/** Three-way join. Where both sides changed one value, `a` wins. `base`
 * undefined means no shared past is known, so nothing counts as removed. */
export function joinValues(base: unknown, a: unknown, b: unknown, key = ""): unknown {
	if (equal(a, b) || (base !== undefined && equal(b, base))) return a;
	if (base !== undefined && equal(a, base)) return b;
	if (WHOLE.has(key)) return a;
	if (Array.isArray(a) && Array.isArray(b)) return joinArrays(base, a, b);
	if (!isObject(a) || !isObject(b)) return a;
	const before = isObject(base) ? base : {};
	const out: Record<string, unknown> = {};
	for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (name === "__proto__") continue;
		const inA = Object.hasOwn(a, name), inB = Object.hasOwn(b, name), past = Object.hasOwn(before, name) ? before[name] : undefined;
		if (inA && inB) out[name] = joinValues(past, a[name], b[name], name);
		else {
			const value = inA ? a[name] : b[name];
			if (past === undefined || !equal(past, value)) out[name] = value;
		}
	}
	return out;
}

function joinLedgers(base: string | null, a: string, b: string): string {
	const lines = (text: string) => text.split("\n").filter((line) => line.trim());
	const past = new Set(lines(base ?? "")), inA = new Set(lines(a)), inB = new Set(lines(b));
	const kept = [
		...lines(a).filter((line) => inB.has(line) || !past.has(line)),
		...lines(b).filter((line) => !inA.has(line) && !past.has(line)),
	];
	return kept.length ? `${kept.join("\n")}\n` : "";
}

interface ChatLike { [key: string]: unknown; id: string; title: string; updatedAt: string; messages: unknown[] }

function joinChats(base: string | null, a: JoinSide, b: JoinSide): Joined {
	const [x, y] = [JSON.parse(a.text) as ChatLike, JSON.parse(b.text) as ChatLike];
	// The session that went on last keeps its name and place.
	const [first, second, other] = (order(x.updatedAt, y.updatedAt) || order(a.hash, b.hash)) >= 0 ? [x, y, b] : [y, x, a];
	const shorter = Math.min(first.messages.length, second.messages.length);
	let shared = 0;
	while (shared < shorter && equal(first.messages[shared], second.messages[shared])) shared++;
	if (shared < shorter) {
		const id = `${second.id}_${other.hash.slice(0, 8)}`;
		return {
			text: write(first),
			also: { path: `chats/${id}.json`, text: write({ ...second, id, title: `${second.title} (from ${other.by})` }) },
		};
	}
	const { messages: _first, ...restFirst } = first;
	const { messages: _second, ...restSecond } = second;
	const past = base === null ? undefined : JSON.parse(base) as ChatLike;
	if (past) delete (past as Partial<ChatLike>).messages;
	const rest = joinValues(past, restFirst, restSecond) as Record<string, unknown>;
	return { text: write({ ...rest, updatedAt: first.updatedAt, messages: first.messages.length >= second.messages.length ? first.messages : second.messages }) };
}

/** A folder one device removed can still hold something another device put in
 * it. The reader refuses such a file, so those entries move to the top. */
function repairOrganization(text: string, fallback: string): string {
	const state = JSON.parse(text) as SourceOrganization;
	const ids = new Set(state.folders.map((folder) => folder.id));
	for (const folder of state.folders) if (!canMoveFolder(state, folder.id, folder.parentId)) folder.parentId = null;
	for (const placement of Object.values(state.placements)) if (placement.folderId !== null && !ids.has(placement.folderId)) placement.folderId = null;
	try { parseSourceOrganization(state); return write(state); } catch { return fallback; }
}

/** Join two versions of one record. `base` is the version both came from, if it is known. */
export function joinRecords(kind: SyncKind, path: string, one: JoinSide, two: JoinSide, base: string | null): Joined {
	if (one.text === two.text) return { text: one.text };
	if (base !== null && one.text === base) return { text: two.text };
	if (base !== null && two.text === base) return { text: one.text };
	if (kind === "chat") return joinChats(base, one, two);
	// The later version comes first, and the hash settles a tie the same way everywhere.
	const [a, b] = (order(one.at, two.at) || order(one.hash, two.hash)) >= 0 ? [one, two] : [two, one];
	if (kind === "ledger") return { text: joinLedgers(base, a.text, b.text) };
	if (kind === "note") {
		if (a.text.includes(b.text)) return { text: a.text };
		if (b.text.includes(a.text)) return { text: b.text };
		return { text: `${a.text.trimEnd()}\n\n---\n\n_From ${b.by}:_\n\n${b.text}` };
	}
	if (kind === "text" || kind === "job") return { text: a.text, lost: b.text };
	const text = write(joinValues(base === null ? undefined : JSON.parse(base), JSON.parse(a.text), JSON.parse(b.text)));
	return { text: path === "graph/source-organization.json" ? repairOrganization(text, a.text) : text, lost: b.text };
}
