/** What the Android app around the server offers it (android/server/shell.cjs).
 * boot.cjs installs it before the server loads. Absent everywhere else. */
export interface AndroidShell {
	/** Ask the app. Rejects when it refuses or does not answer in time. */
	call(method: "busy", params: { on: boolean }): Promise<unknown>;
	call(method: "demo.run", params: { file: string; settleMs: number; probe?: string }, timeoutMs: number): Promise<unknown>;
	/** One step in a folder that the person chose in Android's own screen (store/sync-folder.ts). */
	call(method: "folder", params: { op: "list" | "read" | "write" | "remove"; tree: string; path: string; file?: string }, timeoutMs: number): Promise<unknown>;
	/** Encrypt a record for storage, with a key that Android's Keystore protects. */
	seal(text: string): string;
	/** Throws when the record is damaged or belongs to another phone. */
	open(sealed: string): string;
	renderSvg(svg: string, options: { width: number; background: string }): Promise<Buffer>;
}

export function androidShell(): AndroidShell | undefined {
	return (globalThis as typeof globalThis & { __lhAndroid?: AndroidShell }).__lhAndroid;
}
