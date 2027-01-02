/**
 * The folder that devices share, as folder sync sees it: list, read, write and
 * remove by relative path. On computers that is an ordinary folder, often kept
 * by Google Drive, Dropbox or Syncthing. Android hands out folders only through
 * its own screen and API, so there the app does the work (SyncFolder.kt).
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { androidShell } from "../core/android-shell.ts";

export interface FolderEntry { name: string; size: number; modified: number; folder: boolean }
export interface SyncFolder {
	/** Null when there is no such folder. */
	list(relative: string): Promise<FolderEntry[] | null>;
	/** Null when there is no such file. */
	read(relative: string): Promise<Buffer | null>;
	/** Replaces the whole file and creates its folders. */
	write(relative: string, bytes: Buffer): Promise<void>;
	remove(relative: string): Promise<void>;
}

/** The folder cannot be used now: a drive that is not connected, say. */
export class FolderUnavailableError extends Error {}

const TIMEOUT_MS = 60_000;
const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const held = (error: unknown) => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");

/** One call at a time, each with a time limit. A network drive that hangs
 * would otherwise take every thread Node has for files and name lookups. */
function oneAtATime(timeoutMs: number) {
	let stuck: Promise<unknown> | null = null;
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const run = tail.then(async () => {
			if (stuck) throw new FolderUnavailableError("The folder does not answer");
			const call = work();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					stuck = call.catch(() => {}).finally(() => { stuck = null; });
					reject(new FolderUnavailableError("The folder does not answer"));
				}, timeoutMs);
			});
			try { return await Promise.race([call, late]); }
			finally { clearTimeout(timer); }
		});
		tail = run.catch(() => {});
		return run;
	};
}

function diskFolder(root: string, timeoutMs: number): SyncFolder {
	const queue = oneAtATime(timeoutMs);
	const at = (relative: string) => path.join(/* turbopackIgnore: true */ root, ...relative.split("/").filter(Boolean));
	return {
		list: (relative) => queue(async () => {
			let entries: fs.Dirent[];
			try { entries = await fs.promises.readdir(at(relative), { withFileTypes: true }); }
			catch (error) { if (absent(error)) return null; throw error; }
			const out: FolderEntry[] = [];
			for (const entry of entries) {
				if (entry.isDirectory()) { out.push({ name: entry.name, size: 0, modified: 0, folder: true }); continue; }
				if (!entry.isFile()) continue;
				try {
					const stat = await fs.promises.stat(path.join(/* turbopackIgnore: true */ at(relative), entry.name));
					out.push({ name: entry.name, size: stat.size, modified: stat.mtimeMs, folder: false });
				} catch (error) { if (!absent(error)) throw error; } // gone since the listing
			}
			return out;
		}),
		read: (relative) => queue(async () => {
			try { return await fs.promises.readFile(at(relative)); }
			catch (error) { if (absent(error)) return null; throw error; }
		}),
		write: (relative, bytes) => queue(async () => {
			const file = at(relative), temp = `${file}.tmp-${randomUUID()}`;
			await fs.promises.mkdir(path.dirname(file), { recursive: true });
			try {
				await fs.promises.writeFile(temp, bytes, { flag: "wx" });
				for (let tries = 0; ; tries++) {
					try { await fs.promises.rename(temp, file); break; }
					catch (error) { if (!held(error) || tries === 5) throw error; }
					await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** tries)); // a scanner or the sync program has it open
				}
			} catch (error) {
				await fs.promises.rm(temp, { force: true }).catch(() => {});
				throw error;
			}
		}),
		remove: (relative) => queue(() => fs.promises.rm(at(relative), { force: true })),
	};
}

/** `exchange`: a private folder where the app and this server pass file contents. */
function androidFolder(tree: string, exchange: string): SyncFolder {
	const shell = androidShell();
	if (!shell) throw new FolderUnavailableError("This folder can only be opened by the Android app");
	const queue = oneAtATime(3 * TIMEOUT_MS);
	const call = (op: "list" | "read" | "write" | "remove", relative: string, file?: string) =>
		shell.call("folder", { op, tree, path: relative, ...(file ? { file } : {}) }, 2 * TIMEOUT_MS);
	const passing = async <T>(use: (file: string) => Promise<T>) => {
		await fs.promises.mkdir(exchange, { recursive: true });
		const file = path.join(/* turbopackIgnore: true */ exchange, randomUUID());
		try { return await use(file); } finally { await fs.promises.rm(file, { force: true }); }
	};
	return {
		list: (relative) => queue(async () => JSON.parse(String(await call("list", relative))) as FolderEntry[] | null),
		read: (relative) => queue(() => passing(async (file) => await call("read", relative, file) === true ? fs.promises.readFile(file) : null)),
		write: (relative, bytes) => queue(() => passing(async (file) => {
			await fs.promises.writeFile(file, bytes);
			await call("write", relative, file);
		})),
		remove: (relative) => queue(async () => { await call("remove", relative); }),
	};
}

export function openSyncFolder(location: string, exchange: string, timeoutMs = TIMEOUT_MS): SyncFolder {
	return location.startsWith("content://") ? androidFolder(location, exchange) : diskFolder(location, timeoutMs);
}
