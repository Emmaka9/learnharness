# LearnHarness for Android

The app runs the ordinary LearnHarness server on the phone and shows its page. No computer or hosted server is involved; only calls to your model provider leave the phone.

## How it works

| Part | What it does |
| --- | --- |
| `ServerService` | Unpacks the server from the APK, then runs it as a separate Node.js process on `127.0.0.1`. A foreground service, so a lesson keeps going when the screen is off. |
| `MainActivity` | A WebView showing that server, plus what a page cannot do itself: attach and save files, open links and sign-ins in the browser, ask for the microphone, handle Back. |
| `server/boot.cjs` | Starts `server.js`, reports when it owns its port, and stops with the app. |
| `scripts/build-android.mjs` | Turns the standalone server into the APK's `server.zip` and adds Node.js for Android. |

Other apps on the phone can reach `127.0.0.1` too. The app therefore starts the server with a new `LH_ACCESS_COOKIE_SECRET` each time and gives only its own WebView the matching cookie. Every page and API request without it gets 403.

Learning records are in the app's private storage and in Android's backup. API keys and sign-ins are excluded from backup. Uninstalling the app deletes both.

## Differences from the desktop app

- Interactive demos are not made. They must be tested in a second browser, which a phone cannot provide.
- On-device dictation, Claude Code and Antigravity are not available.
- Coding questions cannot run code, because a phone has no compilers.
- Attached files are copied into the app. Folders cannot be attached.

## Build

You need the repository's normal setup, Gradle 8.14, JDK 17 or newer, and the Android SDK (platform 35) and NDK.

```sh
npm ci && npm run plugins:setup
npm run build && node scripts/build-server.mjs
ANDROID_NDK_HOME=/path/to/ndk node scripts/build-android.mjs
gradle -p android assembleDebug        # or assembleRelease, then sign it
```

Android installs an update only if it has the same signature as the installed app, so keep one key.

The Android workflow builds both variants and runs `scripts/smoke-android.mjs` on an emulator. The emulator is x86_64, for which two native packages do not exist: reading PDF pages as images and drawing diagrams are only testable on a real phone.
