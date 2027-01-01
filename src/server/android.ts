/** Keeps the phone awake while work runs: tells the Android app when a reply,
 * a helper job, note extraction or the speech model's download starts, and when
 * the last one ends. */
import { androidShell } from "../core/android-shell.ts";
import { subscribe } from "../core/events.ts";
import { localSttDownloading } from "./local-stt/http.ts";
import { activityFeed } from "./observability.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The app holds the phone awake for 10 minutes at a time, in case we die. */
const RENEW_MS = 5 * 60_000;

export function connectAndroidShell(running = () => {
	const { jobs, pluginWorkers, extractions } = activityFeed();
	return jobs.length + pluginWorkers.length + extractions.length > 0 || localSttDownloading();
}): void {
	const shell = androidShell();
	if (!shell) return; // not process.platform: the build replaces that with its own
	const turns = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sentAt = 0; // 0: the app believes nothing runs
	const check = () => {
		const busy = [...turns].some(isTurnRunning) || running();
		if (busy ? Date.now() - sentAt > RENEW_MS : sentAt > 0) {
			sentAt = busy ? Date.now() : 0;
			shell.call("busy", { on: busy }).catch((error) => console.error("[android]", error));
		}
		// Work can also end without an event, so look again while any runs.
		timer = busy ? setTimeout(check, 30_000) : undefined;
	};
	subscribe((event) => {
		if (event.type === "turn-started") turns.add(event.chatId);
		else if (event.type === "turn-settled") turns.delete(event.chatId);
		else if (event.type !== "jobs-changed" && event.type !== "activity-changed") return;
		clearTimeout(timer);
		timer = setTimeout(check, 250);
	});
}
