"use client";

import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls.tsx";

const noSubscribe = () => () => {};

/** Android app only: learning records as one file the person keeps. Android's
 * own backup stops at 25 MB, and removing the app deletes its records. */
export function AndroidRecords() {
	const android = useSyncExternalStore(noSubscribe, () => Boolean(window.LHAndroid), () => false);
	if (!android) return null;
	return (
		<SettingsRow
			label="Learning records"
			testid="row-records"
			hint="Export your lessons, graph, settings and attached files as one file, or restore them from one. API keys are not included."
		>
			<span className="flex shrink-0 gap-2">
				<Button type="button" size="xs" variant="outline" className="cursor-pointer" data-testid="records-export" onClick={() => window.LHAndroid?.exportRecords()}>Export</Button>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer" data-testid="records-restore" onClick={() => window.LHAndroid?.restoreRecords()}>Restore</Button>
			</span>
		</SettingsRow>
	);
}
