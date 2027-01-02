/**
 * /api/sync: the folder this device shares its records through (docs/folder-sync.md).
 *
 *   GET  → 200 SyncStatus.
 *   POST { action: "choose", folder, name? } → 200 SyncStatus after the first
 *        sync, or 400 { error } when the folder cannot be used.
 *   POST { action: "sync" } → 200 SyncStatus, after a sync. Nothing without a folder.
 *   POST { action: "leave" } → 200 SyncStatus. Keeps all records.
 */

import { folderSync, SyncSetupError } from "@/src/server";

export const dynamic = "force-dynamic";
const reply = () => Response.json(folderSync.status(), { headers: { "Cache-Control": "no-store" } });

export function GET() {
	return reply();
}

export async function POST(request: Request) {
	const body = (await request.json().catch(() => null)) as { action?: unknown; folder?: unknown; name?: unknown } | null;
	switch (body?.action) {
		case "choose": {
			if (typeof body.folder !== "string" || !body.folder.trim()) return Response.json({ error: "Choose a folder." }, { status: 400 });
			try { await folderSync.choose(body.folder.trim(), typeof body.name === "string" ? body.name.slice(0, 200) : undefined); }
			catch (error) {
				if (error instanceof SyncSetupError) return Response.json({ error: error.message }, { status: 400 });
				throw error;
			}
			return reply();
		}
		case "sync": await folderSync.now(); return reply();
		case "leave": await folderSync.leave(); return reply();
		default: return Response.json({ error: "Unknown action." }, { status: 400 });
	}
}
