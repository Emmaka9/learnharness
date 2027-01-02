# LearnHarness for Android

The app runs the ordinary LearnHarness server on the phone and shows its page. No computer or hosted server is involved; only calls to your model provider leave the phone.

## How it works

| Part | What it does |
| --- | --- |
| `ServerService` | Unpacks the server from the APK, then runs it as a separate Node.js process on `127.0.0.1`, and starts it again if it dies. A foreground service, so a lesson keeps going when the screen is off. |
| `MainActivity` | A WebView showing that server, plus what a page cannot do itself: attach files and folders, save files, open links and sign-ins in the browser, ask for the microphone, handle Back. |
| `DemoService` | Tries out a demo in a WebView that nobody sees, in a process of its own, before the learner gets it. |
| `Vault` | Keeps the key that encrypts saved API keys and sign-ins, itself encrypted by Android's Keystore. |
| `Records` | Exports all learning records as one file, and restores them from one. |
| `SyncFolder` | Lists, reads and writes the folder chosen for [folder sync](../docs/folder-sync.md), for the server. |
| `server/boot.cjs` | Starts `server.js`, reports when it owns its port, and stops with the app. |
| `server/shell.cjs` | The server's line to the app: calls such as "try this demo" go out on stdout, answers and the storage key come in on stdin. `src/core/android-shell.ts` is its type. |
| `server/svg.cjs` | Draws diagrams with Android's fonts. |
| `server/python/` | `python3` for coding exercises: CPython compiled to WebAssembly (Pyodide), with numpy and sympy. |
| `cpp/lhnode.cc` | The `node` executable, which is also `python3`. |
| `scripts/build-android.mjs` | Turns the standalone server into the APK's `server.zip`, and adds Node.js, Python and the speech engine for Android. |

Other apps on the phone can reach `127.0.0.1` too. Each launch therefore makes a new secret and gives only the app's own WebView the matching cookie. `boot.cjs` answers every request without it with 403.

Learning records are in the app's private storage. Android's own backup includes them up to its limit of 25 MB; Settings, General exports them without a limit. API keys and sign-ins are in neither. Uninstalling the app deletes everything.

While a reply, a helper job or note extraction runs, the app keeps the phone awake. Otherwise the phone may sleep.

## Differences from the desktop app

- Claude Code and Antigravity are not available: they are programs for a computer.
- Coding exercises run JavaScript, TypeScript, Python and shell scripts. A phone has no compilers, so the teacher is told not to set exercises that need one. Python has no threads and no sockets, and only numpy and sympy beyond its standard library.
- Attached files and folders are copied into the app.

## Build

You need the repository's normal setup, Gradle 8.14, JDK 17 or newer, and the Android SDK (platform 35) and NDK.

```sh
npm ci && npm run plugins:setup
npm run build && node scripts/build-server.mjs
ANDROID_NDK_HOME=/path/to/ndk node scripts/build-android.mjs
gradle -p android assembleDebug        # or assembleRelease, then sign it
```

Android installs an update only if it has the same signature as the installed app, so keep one key.

The Android workflow builds both variants and runs two tests on an emulator:

- `android/test/native.cjs` checks the native parts on their own: SQLite, child processes, images, fonts, Python, and dictation with the real speech model.
- `scripts/smoke-android.mjs` drives the app itself with a scripted model.

The same native checks also run from the arm64 variant on a real arm64 processor, in Termux's image of Android's system libraries. `smoke-android.mjs` runs on Android 15, and on Android 16 with 16 KB memory pages.

The emulator is x86_64 and translates the arm64 variant. Translation is slow, and a Node.js process that starts another while it is busy hangs under it, so the arm64 run leaves those checks to the x86_64 one. The package for PDF pages as images exists only for arm64.

## Included software

Node.js from [nodejs-mobile](https://github.com/digidem/nodejs-mobile), [Pyodide](https://github.com/pyodide/pyodide) (MPL-2.0) with numpy (BSD), sympy (BSD) and mpmath (BSD), [resvg](https://github.com/thx/resvg-js) (MPL-2.0), and [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0) with ONNX Runtime (MIT). `scripts/build-android.mjs` pins each by checksum.
