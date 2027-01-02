"use client";
/** Folder sync in Settings: choose the folder that this person's devices share,
 * see how it stands, and leave it. The work is in src/server/folder-sync.ts. */

import { useEffect, useRef, useState } from "react";
import { ANDROID_SYNC_FOLDER_EVENT, useAndroid } from "@/components/android";
import { BrailleSpinner } from "@/components/braille-spinner";
import { useNotifyHub, useServerEvent } from "@/components/server-events";
import { notifySettingsSaved, type SettingsSection } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import type { SyncStatus, UserSettings } from "@/src/core";
import { useAppearance } from "./appearance.tsx";
import { SettingsRow } from "./controls.tsx";

const ABOUT = "Keep sessions, graph and settings the same on your devices, through a folder that Google Drive, Dropbox or another app keeps in step. API keys stay on this device.";
const ANDROID_ABOUT = " If your drive is not in Android's list, use an app that syncs it to a folder on this phone.";

async function post(body: object): Promise<SyncStatus> {
	const response = await fetch("/api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const answer = await response.json().catch(() => null) as SyncStatus & { error?: string } | null;
	if (!response.ok || !answer) throw new Error(answer?.error ?? "Folder sync did not answer. Try again.");
	return answer;
}

function ago(iso: string, now = Date.now()): string {
	const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** What to say about a folder in use, the most pressing first. Exported for tests. */
export function syncLines(status: SyncStatus): string[] {
	const lines = {
		off: [],
		working: ["Syncing…"],
		ok: [`Synced ${status.syncedAt ? ago(status.syncedAt) : ""}`.trim()],
		unavailable: ["The folder can't be reached now. Your changes are kept here and sync when it is back."],
		"update-needed": ["Another device uses a newer LearnHarness. Update this one to get everything."],
		failed: [`Sync stopped: ${status.problem ?? "unknown problem"}`],
	}[status.state] as string[];
	if (status.arriving) lines.push(status.arriving === 1 ? "1 change is still on its way." : `${status.arriving} changes are still on their way.`);
	if (status.afterRestart) lines.push("Restart LearnHarness to get the latest flashcards and plugin settings.");
	const others = status.devices.filter((device) => !device.self);
	if (others.length) lines.push(`Also on: ${others.map((device) => device.name).join(", ")}.`);
	else if (status.state === "ok") lines.push("No other device uses this folder yet.");
	return lines;
}

export function FolderSync() {
	const android = useAndroid();
	const hub = useNotifyHub();
	const [status, setStatus] = useState<SyncStatus | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [typing, setTyping] = useState(false);
	const [typed, setTyped] = useState("");
	const live = useRef(true);
	useEffect(() => {
		live.current = true;
		const read = () => { void fetch("/api/sync").then((response) => response.ok ? response.json() : null).then((next: SyncStatus | null) => { if (live.current && next) setStatus(next); }).catch(() => {}); };
		read();
		const off = hub?.subscribe("sync-changed", read);
		return () => { live.current = false; off?.(); };
	}, [hub]);

	const run = async (body: object) => {
		setBusy(true);
		setError(null);
		try {
			const next = await post(body);
			if (live.current) { setStatus(next); setTyping(false); }
		} catch (problem) { if (live.current) setError((problem as Error).message); }
		finally { if (live.current) setBusy(false); }
	};
	const waiting = useRef<AbortController | null>(null);
	useEffect(() => () => waiting.current?.abort(), []);
	const choose = async () => {
		setError(null);
		if (window.LHAndroid?.chooseSyncFolder) {
			waiting.current?.abort();
			waiting.current = new AbortController();
			window.addEventListener(ANDROID_SYNC_FOLDER_EVENT, (event) => {
				const [folder, name] = (event as CustomEvent<[string, string]>).detail;
				void run({ action: "choose", folder, name });
			}, { once: true, signal: waiting.current.signal });
			window.LHAndroid.chooseSyncFolder();
			return;
		}
		const pick = window.lh?.chooseAttachmentFolder;
		if (!pick) { setTyping(true); return; } // a browser cannot name a folder to the server
		try {
			const folder = await pick();
			if (folder !== null) await run({ action: "choose", folder });
		} catch { setError("Could not open the folder picker. Try again."); }
	};

	const folder = status?.folder;
	const button = "cursor-pointer";
	return (
		<>
			<SettingsRow
				label={folder ? `Sync folder: ${folder.name}` : "Sync folder"}
				testid="row-folder-sync"
				hint={<>
					{status && folder ? syncLines(status).map((line) => <span key={line} className="block" role="status">{line}</span>) : <span className="block">{ABOUT}{android && ANDROID_ABOUT}</span>}
					{error && <span className="block text-destructive" role="alert" data-testid="folder-sync-error">{error}</span>}
				</>}
			>
				<span className="flex shrink-0 gap-2">
					{busy && <BrailleSpinner label="Syncing" />}
					{folder ? <>
						<Button type="button" size="xs" variant="outline" className={button} disabled={busy} data-testid="folder-sync-now" onClick={() => void run({ action: "sync" })}>Sync now</Button>
						<Button type="button" size="xs" variant="outline" className={button} disabled={busy} data-testid="folder-sync-stop" onClick={() => void run({ action: "leave" })}>Stop</Button>
					</> : (
						<Button type="button" size="xs" variant="outline" className={button} disabled={busy || !status} data-testid="folder-sync-choose" onClick={() => void choose()}>Choose folder</Button>
					)}
				</span>
			</SettingsRow>
			{typing && !folder && (
				<form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void run({ action: "choose", folder: typed }); }}>
					<input
						autoFocus
						value={typed}
						onChange={(event) => setTyped(event.target.value)}
						aria-label="Full path of the folder"
						placeholder="/home/you/Google Drive/LearnHarness"
						spellCheck={false}
						data-testid="folder-sync-path"
						className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none"
					/>
					<Button type="submit" size="xs" className={button} disabled={busy || !typed.trim()} data-testid="folder-sync-use">Use folder</Button>
				</form>
			)}
		</>
	);
}

const SECTIONS: readonly SettingsSection[] = ["general", "agent", "models", "appearance", "graph", "compaction", "records"];

/** Mounted once per page: takes in settings that arrive, and syncs when the
 * person comes back to the app, which is when another device's work matters. */
export function FolderSyncListener() {
	const { onAppearanceChange, refreshThemes } = useAppearance();
	useServerEvent("settings-changed", () => {
		void (async () => {
			await refreshThemes();
			const response = await fetch("/api/settings");
			if (!response.ok) return;
			const { settings } = await response.json() as { settings: UserSettings | null };
			onAppearanceChange(settings?.appearance);
			for (const section of SECTIONS) notifySettingsSaved(section);
		})().catch(() => { /* the next page load reads them */ });
	});
	useEffect(() => {
		const look = () => { if (document.visibilityState === "visible") void post({ action: "sync" }).catch(() => {}); };
		document.addEventListener("visibilitychange", look);
		return () => document.removeEventListener("visibilitychange", look);
	}, []);
	return null;
}
