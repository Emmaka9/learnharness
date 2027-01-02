# Folder sync

Use the same sessions, knowledge graph and settings on several devices, through a folder that Google Drive, Dropbox, Syncthing or anything else keeps the same on all of them.

## Set it up

1. On each computer, have the folder on disk: [Google Drive for desktop](https://support.google.com/drive/answer/10838124), another sync program, or a mounted drive such as one from `rclone mount`.
2. In LearnHarness, open **Settings → General → Sync folder** and choose it. On a device without a provider yet, **Use a sync folder** under the home page leads there too.
3. Choose the same folder on the next device, once the first has finished and the folder has arrived there.
4. Add your API keys on each device. They do not travel.

In the web version, type the folder's full path instead.

If the folder already holds a copy of a LearnHarness data folder, either directly or in `data/`, its records are imported when the first device chooses it. That copy itself is only read, and later changes to it are not picked up. If you kept it up to date with a script of your own, stop using the script: two programs that replace the same records work against each other.

### On Android

**Choose folder** opens Android's own screen, which lists the phone's storage and the cloud apps that offer their folders to other apps. Whether the Google Drive app does depends on its version. If your drive is not there, let an app that syncs Google Drive with a folder on the phone do that part, and choose that folder.

## What syncs

| Syncs | Stays on the device |
| --- | --- |
| Sessions, with their plans, side questions and usage | API keys and sign-ins |
| Finished background work and its results | Work that is still running |
| The knowledge graph, imported notes, folders and layout | The files that notes and sessions point to |
| Models, tools, appearance, graph and other settings | File access, dictation, Claude Code and Antigravity settings |
| Themes and changed prompts | Shortcuts and window layout |
| Session notes, flashcards, and the settings of the drawing pad and rich code blocks | Which plugins are on, and community plugins with their data |

A device syncs a few seconds after a change, when you return to the app, and every minute (every five on a phone) for news from others. How fast a change then reaches another device is up to the program that carries the folder.

Flashcards and the two plugin settings take effect when LearnHarness starts the next time. Those plugins read their file only once.

## When two devices change the same thing

- **A session that went on in two places** is kept twice. The one that went on last keeps its place, and the other appears beside it as "Title (from laptop)".
- **The graph** gets what either device added, without what either removed.
- **Settings** join one by one. Where both changed the same one, the later change wins.
- **A session note** keeps both texts, one below the other.
- **A deleted session** is deleted everywhere, unless another device went on with it meanwhile.

A device that joins with records of its own adds them. For settings that both have, the folder's count.

A version that a sync replaced and that exists nowhere else stays for 30 days in `folder-sync/set-aside/`, beside the app's `auth.json`.

## When something is missing

- **The folder is not there**, offline, or empty because its drive is not mounted: nothing changes. The app works on, and syncs when the folder is back.
- **A file has not arrived, or only in part**: that one record waits.
- **Another device has a newer LearnHarness** whose records this one cannot read: they wait for an update, and are left as they are.
- **You restore an export on Android** while a folder is set: the next sync joins the restored records with the folder's, so newer work comes back.

**Stop** ends syncing on this device. All records stay, here and in the folder.

Anyone who can open the folder can read your sessions. They are not encrypted.

## How it works

No device works inside the shared folder. Each keeps its own data folder, and they exchange versions through `learnharness-sync/` in the chosen one:

| File | Content | Written by |
| --- | --- | --- |
| `folder.json` | The folder's id and format. Without it the folder counts as not there. | The first device |
| `devices/<id>.json` | What one device has: for each record its hash, its version, and where that came from | Only that device |
| `files/<sha256>.gz` | One version of one record. Never changed. | Whoever has it first |

So no two devices write the same file, and the programs that carry the folder have no conflicts to solve. A file's name is the hash of its content, and a device's list starts with its own hash, which is how half a file is noticed.

A version is a [version vector](https://en.wikipedia.org/wiki/Version_vector): how far each device's changes are included. It tells a newer version from one made apart. Versions made apart are joined three ways, from the last version both had. Both devices compute the same result.

`src/core/folder-sync.ts` has the list of records, versions and joins. `src/server/folder-sync.ts` is the engine, and `folder-sync-host.ts` ties it to the app: it leaves a session alone during a turn, compaction or note extraction. `src/store/sync-folder.ts` reads and writes the folder, on Android through `SyncFolder.kt`. What a device has synced is in `folder-sync/` beside `LH_AUTH_FILE`, not in the data folder, so copying the records does not copy it.

A record kind syncs only if it is listed in `RULES`. Add a new one there, and to the table above.

`tests/folder-sync.test.ts` runs devices against each other on separate folders, including three that work at random over a slow, unordered cloud. `LH_SYNC_SEEDS=200` runs more of those.
