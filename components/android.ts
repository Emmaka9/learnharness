import { useSyncExternalStore } from "react";

/** The Android shell's bridge (android/, MainActivity.Bridge). Absent elsewhere. */
export interface AndroidBridge {
	/** Android's file picker. Copies the choice into the app, then sends ANDROID_FILES_EVENT. */
	attachFiles(): void;
	/** The same for a whole folder. */
	attachFolder(): void;
	/** Android's folder screen, for folder sync. Then sends ANDROID_SYNC_FOLDER_EVENT. */
	chooseSyncFolder?(): void;
	/** Save all learning records as one file, through Android's save dialog. */
	exportRecords(): void;
	/** Pick such a file, confirm, and put its records in place of the current ones. */
	restoreRecords(): void;
	/** Android's save dialog. A WebView cannot download blob: URLs itself. */
	saveFile(name: string, type: string, base64: string): void;
	setAppearance(dark: boolean, background: string): void;
}
declare global {
	interface Window { LHAndroid?: AndroidBridge }
}

const noSubscribe = () => () => {};
/** Whether this page is shown by the Android app. */
export const useAndroid = () => useSyncExternalStore(noSubscribe, () => Boolean(window.LHAndroid), () => false);

/** `detail`: the paths of the attached files, or folder, on the phone. */
export const ANDROID_FILES_EVENT = "lh:android-files";
/** `detail`: the chosen folder's address and its name. */
export const ANDROID_SYNC_FOLDER_EVENT = "lh:android-sync-folder";

/** Save a blob on click: a download, or Android's save dialog in the app. */
export function saveBlob(name: string, blob: Blob): void {
	const android = window.LHAndroid;
	if (android) {
		const reader = new FileReader();
		reader.onload = () => {
			const url = String(reader.result);
			android.saveFile(name, blob.type, url.slice(url.indexOf(",") + 1));
		};
		reader.readAsDataURL(blob);
		return;
	}
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	// Chromium keeps the download alive past the revoke.
	URL.revokeObjectURL(url);
}
