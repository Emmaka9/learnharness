/**
 * smoke-android.mjs — drive the installed Android app on a device or emulator.
 *
 * Talks to the app's real page over WebView debugging (debug builds only) and
 * to a synthetic model server on this computer. No provider is called.
 *
 *   node scripts/smoke-android.mjs <debug.apk> [screenshot directory]
 *
 * LH_SMOKE_UPDATE names a newer build of the app to install over the first.
 * It uninstalls the app first and leaves its own synthetic data behind.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

const APP = "ai.learnharness.android";
const [apk, shots = "android-smoke"] = process.argv.slice(2);
if (!apk) throw new Error("Usage: node scripts/smoke-android.mjs <debug.apk> [screenshot directory]");
fs.mkdirSync(shots, { recursive: true });

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 1 << 28, timeout: 300_000 });
const shell = (command) => adb("shell", command).trim();
const quiet = (run) => { try { return run(); } catch { return ""; } };
// Set when the emulator translates another processor's code, which is far slower.
const translated = !!process.env.LH_SMOKE_TRANSLATED;
/** The window in front, as Android names it. */
const front = () => shell("dumpsys window").match(/mCurrentFocus=Window\{.*/g)?.join("\n") ?? "";
let looked = 0, freezes = 0;
/** On a busy emulator Android's own home screen can freeze, and a message about
 *  it then covers this app. Close that app, which Android starts again when it
 *  is needed, but never hide a freeze of this one. */
function uncover() {
	if (Date.now() - looked < 3000) return;
	looked = Date.now();
	const frozen = front().match(/Application Not Responding: ([\w.]+)/)?.[1];
	if (!frozen || frozen === APP) return;
	freezes++;
	console.log(`   ${frozen} froze; closing it`);
	shell(`am force-stop ${frozen}`);
}
async function until(what, check, seconds = 60) {
	const deadline = Date.now() + seconds * (translated ? 4000 : 1000);
	for (let last; ; await delay(500)) {
		try { const value = await check(); if (value) return value; } catch (error) { last = error; }
		quiet(uncover);
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
	}
}
const pass = (what) => console.log(`ok - ${what}`);
let shot = 0;
const screenshot = (name) => fs.writeFileSync(path.join(shots, `${String(++shot).padStart(2, "0")}-${name}.png`),
	execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 28, timeout: 60_000 }));

// ── Synthetic model ──────────────────────────────────────────────────────
const MODEL = "synthetic";
const requests = [];
const textOf = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
const call = (name, input) => ({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(input) } }] });

const html = (script) => `<!doctype html><meta name="viewport" content="width=device-width"><canvas id="c"></canvas><script>${script}</script>`;
const BROKEN_DEMO = html('console.error("a logged problem"); new Image().src = "https://demo.invalid/picture.png"; setTimeout(() => { missingFunction(); }, 50);');
const STUCK_DEMO = html("for (;;);");
const GOOD_DEMO = html("let frames = 0; (function draw() { frames++; document.title = frames; requestAnimationFrame(draw); })(); document.body.append('A working demo');");
const GOOD_PROBE = "new Promise((resolve) => setTimeout(() => resolve({ moving: frames > 20, width: innerWidth, origin: location.origin }), 200))";
const builderSteps = [
	["write_demo", { html: BROKEN_DEMO }], ["run_demo", {}],
	...(translated ? [] : [["write_demo", { html: STUCK_DEMO }], ["run_demo", {}]]),
	["write_demo", { html: GOOD_DEMO }], ["run_demo", { probe: GOOD_PROBE }],
];
const EXERCISE = {
	type: "check", nodeId: "adding", question: "Write add(a, b).",
	payload: {
		language: "python", starterCode: "def add(a, b):\n    return a + b\n", modelSolution: "```python\ndef add(a, b):\n    return a + b\n```",
		tests: { program: "python3", args: ["-"], code: "scope = {}\nexec(open('answer.txt').read(), scope)\nassert scope['add'](2, 3) == 5\nprint('python checked it')\n" },
	},
};

/** What the model says next: text, a tool call, or a slow stream of words. */
function nextTurn({ messages, tools = [] }) {
	const has = (name) => tools.some((tool) => tool.function?.name === name);
	const from = messages.findLastIndex((message) => message.role === "user");
	const said = textOf(messages[from]?.content);
	const results = messages.slice(from + 1).filter((message) => message.role === "tool");
	if (has("run_demo")) {
		const step = builderSteps[results.length];
		return step ? call(...step) : { content: "The demo is ready." };
	}
	if (/photosynthesis/.test(said)) {
		// The query runs in a forked Node process with node:sqlite. Forking a
		// working server hangs under translation, and only there.
		if (!translated && results.length === 0) return call("query_sessions", { sql: "SELECT 41 + 1 AS answer" });
		return { content: `Session query returned ${JSON.stringify(results.at(-1)?.content ?? "nothing").slice(0, 400)}. Photosynthesis turns light into **sugar**: $E = mc^2$.` };
	}
	// Demos and exercises belong to the lesson, which starts once the opening
	// questions are concluded and the plan is drawn.
	const asked = messages.filter((message) => message.role === "user").map((message) => textOf(message.content)).join("\n");
	const called = (name) => messages.some((message) => message.tool_calls?.some((each) => each.function.name === name));
	if (/show a demo|give an exercise/i.test(asked)) {
		if (has("probe_done") && !called("probe_done")) return call("probe_done", { assessment: { strands: [{ strand: "adding", assessment: "Adds reliably." }] } });
		if (has("plan_init") && !called("plan_init")) return call("plan_init", { mermaid: "graph TD\n  adding[Adding] --> functions[Functions]\n" });
		if (/show a demo/i.test(asked) && has("demo") && !called("demo")) return call("demo", { title: "Moving dots", brief: "A moving dot." });
		if (/give an exercise/i.test(asked) && has("coding_question") && !called("coding_question")) return call("coding_question", EXERCISE);
		return { content: "Have a look." };
	}
	if (/talk slowly/i.test(said)) return { slowly: 75 };
	return { content: "Synthetic reply." };
}

const model = http.createServer((request, response) => {
	if (request.url.endsWith("/models")) {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
		return;
	}
	let raw = "";
	request.on("data", (chunk) => { raw += chunk; });
	request.on("end", async () => {
		const body = JSON.parse(raw);
		requests.push(body);
		const turn = nextTurn(body);
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (choice, extra = {}) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [choice], ...extra })}\n\n`);
		if (turn.slowly) {
			send({ index: 0, delta: { role: "assistant", content: "Slowly: " }, finish_reason: null });
			for (let second = 1; second <= turn.slowly && !response.destroyed; second++) {
				await delay(1000);
				send({ index: 0, delta: { content: `word${second} ` }, finish_reason: null });
			}
			send({ index: 0, delta: { content: "finished slowly." }, finish_reason: null });
		} else send({ index: 0, delta: { role: "assistant", ...turn }, finish_reason: null });
		send({ index: 0, delta: {}, finish_reason: turn.tool_calls ? "tool_calls" : "stop" }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
		response.end("data: [DONE]\n\n");
	});
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const modelPort = model.address().port;

// ── The app's page ───────────────────────────────────────────────────────
let socket;
/** How often Android reported that the page's process crashed. */
const pageCrashes = () => quiet(() => adb("logcat", "-d")).match(/Renderer process .* crash detected/g)?.length ?? 0;
async function connect(tries = 3) {
	const crashes = pageCrashes();
	socket?.close();
	const pid = await until("the app process", () => shell(`pidof ${APP}`));
	adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${pid}`);
	const target = await until("the page", async () => {
		const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
		return targets.find((entry) => entry.type === "page" && entry.url.startsWith("http://127.0.0.1:"));
	}, 240);
	socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.onopen = resolve;
		socket.onerror = reject;
		setTimeout(() => reject(new Error("The page's debugger did not answer")), 60_000).unref();
	});
	// The page is listed before it has loaded.
	try { await until("the page to load", () => page(() => location.protocol === "http:" && document.readyState === "complete"), 90); } catch (error) {
		// On Android 16, a thread of Android's own now and then crashes a page's new
		// process. The app then opens another page, which this must connect to.
		if (tries < 2 || pageCrashes() === crashes) throw error;
		console.log("   the page's process crashed while it started; connecting to the next one");
		return connect(tries - 1);
	}
	return new URL(target.url);
}
let nextId = 0;
/** Run an async function in the page and return its result. */
function page(fn, ...args) {
	const id = ++nextId;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("The page did not answer")), 60_000);
		const onMessage = ({ data }) => {
			const message = JSON.parse(data);
			if (message.id !== id) return;
			clearTimeout(timer);
			socket.removeEventListener("message", onMessage);
			const failure = message.error?.message ?? message.result?.exceptionDetails?.exception?.description;
			if (failure) reject(new Error(failure));
			else resolve(message.result.result.value);
		};
		socket.addEventListener("message", onMessage);
		socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true } }));
	});
}
const shown = (text, seconds) => until(`"${text}" on screen`, () => page((value) => document.body.innerText.includes(value), text), seconds);

/** Where Android's own screens, such as its file picker, show a text. */
function onScreen(text) {
	shell("uiautomator dump /sdcard/ui.xml");
	const nodes = shell("cat /sdcard/ui.xml").match(/<node [^>]*>/g) ?? [];
	const node = nodes.find((entry) => new RegExp(`(text|content-desc)="(${text})"`, "i").test(entry));
	return node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
}
async function tap(text, seconds = 30) {
	tapAt(await until(`"${text}" in Android's own screens`, () => onScreen(text), seconds));
}
function tapAt(bounds) {
	const [left, top, right, bottom] = bounds.slice(1).map(Number);
	shell(`input tap ${Math.round((left + right) / 2)} ${Math.round((top + bottom) / 2)}`);
}
const keyboardShown = () => /mInputShown=true/.test(shell("dumpsys input_method"));
/** Tap keys of Android's own keyboard, on a 1080 x 2400 screen. "<" is Delete. */
function tapKeys(keys) {
	const rows = [["qwertyuiop", 60, 1715], ["asdfghjkl", 113, 1865], ["zxcvbnm", 220, 2015], [" ", 595, 2175], ["<", 997, 2015]];
	for (const key of keys) {
		const [row, x, y] = rows.find(([letters]) => letters.includes(key));
		shell(`input tap ${x + row.indexOf(key) * 107} ${y}`);
	}
}
const composer = '[data-testid="composer"] [data-file-path-input]';
const typed = () => page((field) => document.querySelector(field).innerText.replace(/\s+/g, " ").trim(), composer);
async function type(text) {
	// As a connected keyboard would, without touching the screen first.
	await until("the app in front", () => front().includes(`${APP}/`), 30);
	await page((field) => {
		const root = document.querySelector(field), start = performance.now();
		window.typing = [`focused ${document.hasFocus()} ${document.activeElement === root}`];
		for (const type of ["focus", "blur", "keydown", "beforeinput", "input", "compositionstart", "compositionend"]) {
			document.addEventListener(type, (event) => window.typing.push(`${Math.round(performance.now() - start)} ${type} ${event.key ?? event.data ?? ""}${event.repeat ? " (repeat)" : ""}${root.isConnected ? "" : " (replaced)"}`), true);
		}
		root.focus();
	}, composer);
	// While it starts, the phone's keyboard misses letters and then corrects the
	// rest of the word. Nobody can tap its keys before it is there.
	// After another app froze, Android can leave it closed until the field is tapped.
	let looks = 0;
	await until("the keyboard", () => {
		if (keyboardShown()) return true;
		if (++looks % 10) return false;
		const bounds = onScreen("What do you want to learn\\?.*|Ask, answer.*");
		if (bounds) tapAt(bounds);
		return false;
	}, 45);
	await delay(1000);
	adb("shell", "input", "text", text.replaceAll(" ", "%s"));
	await until("typed text", async () => (await typed()).endsWith(text.split(" ").at(-1)));
}
const press = () => page(() => document.querySelector('[data-testid="composer"] button[aria-label="Send"], button[aria-label="Start session"]').click());
async function newLesson(text, send = true, tries = 3) {
	await page(() => { location.href = "/chat/new"; });
	await until("the composer", () => page((field) => location.pathname === "/chat/new" && document.readyState === "complete" && !document.querySelector('[data-testid^="setup-cta"]')
		// The server sends the field before React takes it over.
		&& Object.keys(document.querySelector(field) ?? {}).some((key) => key.startsWith("__reactProps")), composer));
	if (send) await delay(1500);
	const before = freezes;
	try { await type(text); } catch (error) {
		// The message about the frozen app took the keys.
		if (tries > 1 && freezes > before) return newLesson(text, send, tries - 1);
		throw error;
	}
	// The phone's keyboard may capitalize the first word.
	const arrived = (await typed()).toLowerCase();
	if (arrived !== text) {
		const keys = await page(() => window.typing);
		// Android gives its keyboard 2.5 seconds for a key. After that the app
		// gets the key directly, by its name, and the keyboard still types it
		// later. On a busy emulator that says nothing about the app: try again.
		if (tries > 1 && (freezes > before || keys.some((key) => /^\d+ keydown \S$/.test(key)))) {
			console.log(`   Android's keyboard was too slow: "${arrived}"`);
			return newLesson(text, send, tries - 1);
		}
		console.error(keys.join("\n"));
	}
	assert.equal(arrived, text, "no typed letter may be lost");
	if (send) await press();
}
const inApp = (command) => shell(`run-as ${APP} sh -c '${command}'`);
const launch = () => adb("shell", "am", "start", "-W", "-n", `${APP}/.MainActivity`);
const memory = (name) => Number(shell(`dumpsys meminfo ${name}`).match(/TOTAL PSS:\s+(\d+)/)?.[1] ?? 0) / 1024;

// Next renames its process.
const serverPids = () => shell("ps -A -o PID,ARGS").split("\n").filter((line) => /liblhnode\.so|next-server/.test(line)).map((line) => line.trim().split(/\s+/)[0]);

/** What the phone and the scripted model were doing when a check failed. */
function explain(error) {
	process.exitCode = 1;
	console.error(error);
	quiet(() => screenshot("failure"));
	console.error(`On screen: ${quiet(() => { onScreen("-"); return [...shell("cat /sdcard/ui.xml").matchAll(/(?:text|content-desc)="([^"]+)"/g)].map((match) => match[1]).join(" | ").slice(0, 1500); })}`);
	console.error("The last model requests:");
	for (const { messages, tools = [] } of requests.slice(-4)) {
		const last = messages.at(-1);
		console.error(`   ${messages.length} messages, ${tools.length} tools; last ${last.role}: ${textOf(last.content).replace(/\s+/g, " ").slice(-200)}`);
	}
	// A page whose process crashed no longer answers, which looks like a slow one.
	const crash = quiet(() => adb("logcat", "-d", "-b", "crash", "-v", "raw")).trim();
	if (crash) console.error(`The last crash:\n${crash.slice(crash.lastIndexOf("*** ***")).split("\n").slice(0, 50).map((line) => line.slice(0, 200)).join("\n")}`);
	console.error(quiet(() => adb("logcat", "-d", "-v", "time")).split("\n")
		.filter((line) => /LearnHarness|:demo|cr_|chromium|E.AndroidRuntime/.test(line) && !/simple_(file|index)/.test(line)).slice(-60).map((line) => line.slice(0, 300)).join("\n"));
}
/** One feature. When it fails, the next ones are still tried. */
async function feature(name, run) {
	try { await run(); pass(name); } catch (error) {
		console.error(`FAILED - ${name}`);
		explain(error);
		quiet(() => shell("dumpsys deviceidle unforce; dumpsys battery reset; input keyevent WAKEUP; wm dismiss-keyguard"));
		launch();
		await connect();
	}
}

// A run that gets nowhere must still say where it stood.
setTimeout(() => {
	explain(new Error("The whole test took too long"));
	process.exit();
}, 20 * 60_000).unref();

try {
	quiet(() => adb("uninstall", APP));
	adb("install", apk);
	adb("reverse", `tcp:${modelPort}`, `tcp:${modelPort}`);
	quiet(() => adb("logcat", "-c"));
	// Android is still busy for a while after it says that it has started.
	for (let time = 0; time < 24 && Number(shell("cat /proc/loadavg").split(" ")[0]) > 4; time++) await delay(5000);
	console.log(`   load: ${shell("cat /proc/loadavg")}`);

	let started = Date.now();
	launch();
	screenshot("first-start");
	let url = await connect();
	await until("the home page", () => page(() => document.readyState === "complete" && !!document.querySelector("[data-file-path-input]")), 180);
	pass(`first start, including unpacking: ${Math.round((Date.now() - started) / 1000)} s`);
	await delay(5000);
	screenshot("home");

	const runtime = await page(() => ({ width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, agent: navigator.userAgent }));
	console.log(`   ${runtime.agent}`);
	assert.equal(runtime.overflow, 0, "the page must fit the phone's width");
	pass(`the page fits the screen (${runtime.width} px wide)`);

	// What any other app on the phone would see.
	adb("forward", "tcp:9334", `tcp:${url.port}`);
	for (const route of ["/", "/api/chats", "/api/keys"]) assert.equal((await fetch(`http://127.0.0.1:9334${route}`)).status, 403, route);
	pass("other apps on the phone are refused");

	await page(async (baseUrl, model) => {
		const send = async (route, method, body, headers = {}) => {
			const response = await fetch(route, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
			if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
		};
		const etag = (await fetch("/api/custom-provider")).headers.get("etag");
		await send("/api/custom-provider", "POST", { baseUrl, authMode: "keyless" }, { "if-match": etag });
		const slot = { model: { provider: "custom", id: model } };
		await send("/api/settings/models", "PUT", { strong: slot, cheap: slot, vision: slot });
	}, `http://127.0.0.1:${modelPort}/v1`, MODEL);
	await page(async () => {
		const response = await fetch("/api/keys/DEEPGRAM_API_KEY", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "synthetic-secret-0123456789abcdef0123456789" }) });
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
	});
	const stored = inApp("cat no_backup/auth/auth.json");
	assert.match(stored, /^lh1\.[A-Za-z0-9+/=]+$/, "saved keys must be sealed");
	pass("API keys are stored encrypted");

	for (let time = 0; time < 10; time++) await newLesson("nothing may get lost", false);
	await newLesson("teach me photosynthesis");
	pass("typed text arrives complete");
	started = Date.now();
	// Tells a slow server (its CPU time grows) from a stuck one.
	const progress = setInterval(() => console.log(`   ${Math.round((Date.now() - started) / 1000)} s: ${requests.length} model requests, server ${quiet(() => shell("ps -A -o PID,TIME,ARGS").split("\n").filter((line) => /liblhnode\.so|next-server/.test(line)).map((line) => line.trim()).join("; "))}`), 15_000);
	try { await shown("Photosynthesis turns light into", 90); } finally { clearInterval(progress); }
	console.log(`   the lesson took ${Math.round((Date.now() - started) / 1000)} s`);
	const reply = await page(() => document.body.innerText);
	if (translated) pass("a lesson streams from a model");
	else {
		assert.ok(requests.length >= 2, "the model must be called again after its tool result");
		assert.match(reply, /42/, "the forked session query must return its answer");
		pass("a lesson streams from a model, and its tool runs a forked query with node:sqlite");
	}
	await delay(1000);
	screenshot("lesson");
	const chat = await page(() => location.pathname);

	await page(() => document.querySelector('[aria-label="Open sidebar"]').click());
	await until("the drawer", () => page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width > 250));
	await delay(600);
	screenshot("drawer");
	// The keyboard takes the first Back press while it is open.
	if (keyboardShown()) { adb("shell", "input", "keyevent", "BACK"); await delay(500); }
	adb("shell", "input", "keyevent", "BACK");
	await until("Back to close the drawer", () => page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width === 0));
	assert.equal(await page(() => location.pathname), chat);
	pass("Back closes the drawer and stays in the lesson");

	await feature("the text field stays above the keyboard, and its keys type and delete", async () => {
		await tap("Ask, answer.*");
		await until("the keyboard", keyboardShown, 30);
		const room = () => page((field) => ({ height: innerHeight, bottom: document.querySelector(field).closest('[data-testid="composer"]').getBoundingClientRect().bottom, top: document.querySelector(field).getBoundingClientRect().top }), composer);
		await until("room for the keyboard", async () => (await room()).height < 600, 15);
		await delay(1500);
		screenshot("keyboard");
		const { height, bottom, top } = await room();
		assert.ok(top > 0 && bottom <= height, `the field is at ${top} to ${bottom} of ${height}`);
		// Typing on the screen composes, suggests and corrects whole words.
		tapKeys("teach me light ");
		await until("the tapped words", async () => (await typed()).toLowerCase() === "teach me light", 20).catch(async (error) => { throw new Error(`typed "${await typed()}"\n${await page(() => window.typing?.join("\n"))}`, { cause: error }); });
		tapKeys("<<<<<<");
		await until("Delete to remove the last word", async () => (await typed()).toLowerCase() === "teach me", 20).catch(async (error) => { throw new Error(`left "${await typed()}"`, { cause: error }); });
		for (let time = 0; time < 30 && await typed(); time++) tapKeys("<");
		await until("an empty field", async () => (await typed()) === "", 20).catch(async (error) => { throw new Error(`left "${await typed()}"`, { cause: error }); });
		adb("shell", "input", "keyevent", "BACK");
		await until("the keyboard to close", async () => (await room()).height > 700, 15);
	});

	await feature("every settings page fits the screen", async () => {
		await page(() => document.querySelector('[aria-label="Open sidebar"]').click());
		await until("the way to Settings", () => page(() => { const button = [...document.querySelectorAll('[data-lh-panel="sidebar"] button')].find((entry) => entry.innerText.trim().toLowerCase() === "settings"); button?.click(); return !!button; }), 10);
		const sections = () => page(() => [...document.querySelectorAll('[data-testid="settings-nav"] button')].map((button) => button.dataset.testid));
		await until("the settings", async () => (await sections()).length > 3, 60);
		const crowded = [];
		for (const id of await sections()) {
			const name = id.replace("settings-nav-", "");
			await page((testid) => document.querySelector(`[data-testid="${testid}"]`).click(), id);
			await delay(1200);
			screenshot(`settings-${name}`);
			const wide = await page(() => {
				const dialog = document.querySelector('[data-testid="settings-dialog"]');
				const sideways = [...dialog.querySelectorAll("*")].filter((element) => element.dataset.testid !== "settings-nav" && /auto|scroll/.test(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth + 1);
				const spills = [...dialog.querySelectorAll("button, [data-testid^=row-]")].filter((element) => element.getBoundingClientRect().width && getComputedStyle(element).overflowX === "visible" && element.scrollWidth > element.clientWidth + 2);
				if (sideways.length || spills.length) return [...sideways, ...spills].map((element) => {
					const edge = element.getBoundingClientRect().left + element.clientWidth;
					const widest = [...element.querySelectorAll("*")].map((inner) => [inner.getBoundingClientRect().right - edge, inner]).sort((a, b) => b[0] - a[0])[0];
					return `${element.dataset.testid || element.tagName} by ${element.scrollWidth - element.clientWidth}: ${widest?.[1].outerHTML.slice(0, 260)} (${widest?.[0]})`;
				}).slice(0, 5);
				const current = dialog.querySelector('[data-testid="settings-nav"] [aria-current=true]').getBoundingClientRect();
				if (current.left < 0 || current.right > innerWidth) return ["the open section's own button"];
				const scrolls = (element) => { for (let parent = element.parentElement; parent; parent = parent.parentElement) if (/auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth + 1 && parent.clientWidth < innerWidth) return true; return false; };
				return [...document.querySelectorAll("button, input, select, textarea, p, h1, h2, h3, label")].filter((element) => {
					const box = element.getBoundingClientRect();
					return box.width && box.height && getComputedStyle(element).visibility !== "hidden" && (box.right > innerWidth + 1 || box.left < -1) && !scrolls(element);
				}).map((element) => (element.innerText || element.ariaLabel || element.tagName).slice(0, 40)).slice(0, 5);
			});
			if (wide.length) console.error(`   ${name}: off the screen: ${wide.join(" | ")}`);
			if (wide.length) crowded.push(name);
		}
		assert.deepEqual(crowded, []);
		adb("shell", "input", "keyevent", "BACK");
		await until("Back to close Settings", () => page(() => !document.querySelector('[data-testid="settings-nav"]')), 15);
		if (await page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width > 0)) adb("shell", "input", "keyevent", "BACK");
		assert.equal(await page(() => location.pathname), chat);
	});

	// The browser engine of the Android 15 image once crashed here one time in three.
	await feature("Settings opens and closes ten times without a crash", async () => {
		assert.equal(await page(() => getComputedStyle(document.querySelector(".lh-composer-fit")).containerType), await page(() => CSS.supports("interpolate-size", "allow-keywords")) ? "inline-size" : "normal");
		const before = pageCrashes();
		for (let time = 0; time < 10; time++) {
			await page(() => document.querySelector('[aria-label="Open sidebar"]')?.click());
			await until("the way to Settings", () => page(() => { const button = [...document.querySelectorAll('[data-lh-panel="sidebar"] button')].find((entry) => entry.innerText.trim().toLowerCase() === "settings"); button?.click(); return !!button; }), 10);
			await until("the settings", () => page(() => document.querySelectorAll('[data-testid="settings-nav"] button').length > 3), 20);
			for (let section = 0; section < 4; section++) {
				await page((section) => document.querySelectorAll('[data-testid="settings-nav"] button')[section].click(), section);
				await delay(150);
			}
			adb("shell", "input", "keyevent", "BACK");
			await until("Back to close Settings", () => page(() => !document.querySelector('[data-testid="settings-nav"]')), 15);
			await delay(800);
			if (await page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width > 0)) { adb("shell", "input", "keyevent", "BACK"); await delay(500); }
		}
		assert.equal(pageCrashes(), before);
		assert.equal(await page(() => location.pathname), chat);
	});

	await feature("a folder is attached with everything in it", async () => {
		// A folder with a file in a folder, chosen in Android's own picker.
		shell("mkdir -p /sdcard/Download/Notes/deep && echo one > /sdcard/Download/Notes/a.txt && echo two > /sdcard/Download/Notes/deep/b.txt");
		await page((field) => document.querySelector(field).focus(), composer);
		await page(() => document.querySelector('[data-testid="attach-files"]').click());
		await page(() => [...document.querySelectorAll('[data-testid="attachment-popup"] button')].find((button) => button.textContent === "Folder").click());
		await delay(3000);
		if (!onScreen("Notes")) {
			await tap("Download");
		}
		await tap("Notes");
		await tap("Use this folder");
		await tap("Allow");
		await until("the folder in the message", async () => (await page((field) => document.querySelector(field).innerHTML, composer)).includes("Notes"));
		screenshot("folder");
		assert.equal(inApp("cat files/home/Attachments/Notes/a.txt files/home/Attachments/Notes/deep/b.txt").replace(/\s+/g, " "), "one two");
	});

	// This computer plays a laptop: the same sync code, with a folder that adb
	// carries to the phone and back as a cloud drive would.
	if (!translated) await feature("a folder keeps the phone and another device in step", async () => {
		const { createFolderSync } = await import("../src/server/folder-sync.ts");
		const work = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-")), drive = path.join(work, "LHSync"), data = path.join(work, "data");
		fs.mkdirSync(path.join(data, "chats"), { recursive: true });
		fs.mkdirSync(drive);
		const laptop = createFolderSync({ dataDirectory: data, stateDirectory: path.join(work, "state"), deviceName: "laptop", appVersion: "0" });
		const at = new Date().toISOString();
		const session = { id: "chat_laptop", title: "From the laptop", createdAt: at, updatedAt: at, version: 2, messages: [{ role: "user", content: "Written on the laptop.", timestamp: Date.now() }] };
		fs.writeFileSync(path.join(data, "chats/chat_laptop.json"), JSON.stringify(session));
		await laptop.choose(drive);
		shell("rm -rf /sdcard/Documents/LHSync && mkdir -p /sdcard/Documents");
		adb("push", drive, "/sdcard/Documents/LHSync");

		await page(() => document.querySelector('[aria-label="Open sidebar"]')?.click());
		await until("the way to Settings", () => page(() => { const button = [...document.querySelectorAll('[data-lh-panel="sidebar"] button')].find((entry) => entry.innerText.trim().toLowerCase() === "settings"); button?.click(); return !!button; }), 10);
		await until("the settings", () => page(() => document.querySelectorAll('[data-testid="settings-nav"] button').length > 3), 20);
		await page(() => [...document.querySelectorAll('[data-testid="settings-nav"] button')].find((entry) => entry.innerText.trim().toLowerCase() === "general").click());
		await until("the sync row", () => page(() => { const button = document.querySelector('[data-testid="folder-sync-choose"]:not([disabled])'); button?.scrollIntoView({ block: "center" }); return !!button; }), 20);
		await delay(500);
		screenshot("sync-before");
		await page(() => document.querySelector('[data-testid="folder-sync-choose"]').click());
		await delay(3000);
		for (let time = 0; time < 4 && !onScreen("LHSync"); time++) {
			quiet(() => screenshot("sync-picker"));
			if (onScreen("Documents")) await tap("Documents");
			else { await page(() => 0).catch(() => {}); adb("shell", "input", "keyevent", "BACK"); }
			await delay(2000);
		}
		await tap("LHSync");
		await delay(1500);
		await tap("Use this folder");
		await tap("Allow");
		await until("the laptop's session on the phone", () => page(async () => JSON.stringify(await (await fetch("/api/chats")).json()).includes("From the laptop")), 60);
		await until("the folder in Settings", () => page(() => document.querySelector('[data-testid="row-folder-sync"]').innerText.includes("Also on: laptop")), 20);
		screenshot("sync-after");

		const mine = chat.split("/").at(-1);
		const back = async () => { fs.rmSync(drive, { recursive: true }); adb("pull", "/sdcard/Documents/LHSync", drive); await laptop.sync(); return laptop.status(); };
		assert.equal((await back()).state, "ok");
		assert.ok(fs.existsSync(path.join(data, `chats/${mine}.json`)), "the phone's session must reach the laptop");
		for (const name of fs.readdirSync(path.join(drive, "learnharness-sync/files"))) {
			assert.ok(!gunzipSync(fs.readFileSync(path.join(drive, "learnharness-sync/files", name))).includes("synthetic-secret"), "no key may travel");
		}

		// The laptop goes on with its session. The phone replaces files it already has in the folder.
		session.messages.push({ role: "user", content: "And some more.", timestamp: Date.now() });
		fs.writeFileSync(path.join(data, "chats/chat_laptop.json"), JSON.stringify({ ...session, updatedAt: new Date().toISOString() }));
		await laptop.sync();
		adb("push", `${drive}/.`, "/sdcard/Documents/LHSync/");
		await page(() => document.querySelector('[data-testid="folder-sync-now"]').click());
		await until("the laptop's new message", () => JSON.parse(inApp("cat files/data/chats/chat_laptop.json")).messages.length === 2, 60);
		adb("shell", "input", "keyevent", "BACK");
		await until("Back to close Settings", () => page(() => !document.querySelector('[data-testid="settings-nav"]')), 15);
		await delay(800);
		if (await page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width > 0)) { adb("shell", "input", "keyevent", "BACK"); await delay(500); }
		await page(async () => { await fetch("/api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"leave"}' }); });
	});

	await feature("a demo is tested in a hidden page and then shown", async () => {
		await newLesson("show a demo");
		const ran = () => requests.filter((body) => body.tools?.some((tool) => tool.function?.name === "run_demo")).at(-1)?.messages.filter((message) => message.role === "tool").map((message) => textOf(message.content)) ?? [];
		await until("the demo to be built", () => ran().length === builderSteps.length, 150);
		const runs = ran().filter((_, step) => builderSteps[step][0] === "run_demo");
		console.log(runs.map((run) => `   ${run.replaceAll("\n", " | ").slice(0, 400)}`).join("\n"));
		assert.match(runs[0], /FAILED/);
		for (const problem of [/a logged problem/, /missingFunction is not defined/, /demo\.invalid/]) assert.match(runs[0], problem);
		if (!translated) assert.match(runs[1], /did not finish loading/, "an endless loop must be reported");
		assert.match(runs.at(-1), /PASSED/);
		assert.match(runs.at(-1), /"moving":\s*true/, "animations must run during the test");
		assert.match(runs.at(-1), /"origin":\s*"null"/, "a demo must not share the app's origin");
		await until("the demo in the lesson", () => page(() => { const open = document.querySelector('[data-testid="demo-preview"]:not([disabled])'); open?.click(); return !!open; }), 60);
		const width = await until("the demo on screen", () => page(() => document.querySelector('[data-testid="demo-iframe"]')?.getBoundingClientRect().width), 30);
		assert.ok(width > 300, `the demo is only ${width} px wide`);
		await delay(2000);
		screenshot("demo");
		adb("shell", "input", "keyevent", "BACK");
		await until("Back to close the demo", () => page(() => document.querySelector("[data-right-panel]").hidden), 15);
	});

	if (!translated) await feature("a Python exercise is checked on the phone", async () => {
		await page(async () => {
			const response = await fetch("/api/plugins/coding-questions", { method: "PUT", headers: { "content-type": "application/json" }, body: '{"enabled":true}' });
			if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		});
		await newLesson("give an exercise");
		await until("the exercise's announcement", () => page(() => { const button = document.querySelector('[data-testid="teach-check-reveal"]'); button?.click(); return !!button; }), 60);
		await until("the exercise", () => page(() => !!document.querySelector('[data-testid="plugin-question-dock"] [aria-label="Code answer"]')), 60);
		await delay(1500);
		screenshot("exercise");
		started = Date.now();
		await until("the answer to be sent", () => page(() => {
			const button = [...document.querySelectorAll('[data-testid="plugin-question-dock"] button[type=submit]')].at(-1);
			if (!button || button.disabled) return false;
			button.click();
			return true;
		}));
		const checked = () => requests.some((body) => JSON.stringify(body.messages).includes("python checked it"));
		await until("Python to check the answer", checked, 90);
		await delay(1500);
		screenshot("exercise-checked");
		console.log(`   ${Math.round((Date.now() - started) / 1000)} s`);
	});

	await feature("a long reply finishes with the screen off and the phone asleep, and then lets it sleep", async () => {
		// A long reply, with the screen off and the phone told to sleep.
		await newLesson("talk slowly");
		await shown("word2 ", 60);
		const slowLesson = await page(() => location.pathname);
		assert.ok(/^\s*PARTIAL_WAKE_LOCK\s+'LearnHarness:work'/m.test(shell("dumpsys power")), "the phone must stay awake for a reply");
		adb("shell", "input", "keyevent", "HOME");
		adb("shell", "input", "keyevent", "SLEEP");
		shell("dumpsys battery unplug");
		console.log(`   ${shell("dumpsys deviceidle force-idle")}`);
		await delay(75_000);
		assert.equal(serverPids().length, 1, "the server must keep running");
		shell("dumpsys deviceidle unforce");
		shell("dumpsys battery reset");
		adb("shell", "input", "keyevent", "WAKEUP");
		quiet(() => shell("wm dismiss-keyguard"));
		launch();
		url = await connect();
		assert.equal(await page(() => location.pathname), slowLesson);
		await shown("finished slowly.", 60);
		await until("the wake lock to go", () => !/^\s*PARTIAL_WAKE_LOCK\s+'LearnHarness:work'/m.test(shell("dumpsys power")), 45);
	});
	console.log(`   memory: app ${memory(APP).toFixed(0)} MB, server ${memory(serverPids()[0]).toFixed(0)} MB`);

	const crash = async () => {
		const [pid] = serverPids();
		inApp(`kill -9 ${pid}`);
		await until("the server to die", () => !serverPids().includes(pid), 20);
	};
	await feature("after a server crash the page carries on, with its unsent text", async () => {
		// The server dies. The page stays, with what was typed, and works again.
		await page((route) => { location.href = route; }, chat);
		await shown("Photosynthesis turns light into", 60);
		await type("unsent words");
		await page(() => { window.samePage = true; });
		started = Date.now();
		await crash();
		await until("the server to come back", () => page(async () => (await fetch("/api/chats")).ok), 60);
		console.log(`   back after ${((Date.now() - started) / 1000).toFixed(1)} s`);
		assert.ok(await page(() => window.samePage), "the page must not be reloaded");
		assert.equal((await typed()).toLowerCase(), "unsent words");
		await press();
		await shown("Synthetic reply.", 60);
	});

	if (process.env.LH_SMOKE_UPDATE) {
		const version = () => shell(`dumpsys package ${APP}`).match(/versionCode=(\d+)/)[1];
		const before = version();
		adb("install", "-r", process.env.LH_SMOKE_UPDATE);
		assert.ok(Number(version()) > Number(before), "the update must be newer");
		pass(`build ${version()} installs over ${before}`);
	}
	adb("shell", "am", "force-stop", APP);
	await until("the server to end with the app", () => serverPids().length === 0, 20);
	pass("closing the app ends the server");

	started = Date.now();
	launch();
	const again = await connect();
	assert.equal(again.port, url.port, "the address must stay the same, or saved preferences are lost");
	url = again;
	await page((route) => { location.href = route; }, chat);
	await shown("Photosynthesis turns light into", 90);
	assert.equal(inApp("cat no_backup/auth/auth.json"), stored, "sealed keys must survive");
	assert.ok(await page(async () => (await (await fetch("/api/keys")).json()).keys.some((key) => key.id === "DEEPGRAM_API_KEY" && JSON.stringify(key).includes("true"))), "and must open again");
	pass(`the lesson and keys are still there after a restart (${Math.round((Date.now() - started) / 1000)} s)`);
	await delay(1000);
	screenshot("after-restart");

	await feature("exported records come back after the app was erased", async () => {
		// Keep the records, erase the app, and bring them back.
		await page(() => window.LHAndroid.exportRecords());
		await tap("save");
		await delay(3000);
		shell(`pm clear ${APP}`);
		launch();
		url = await connect();
		await until("an empty app", () => page(async () => !(JSON.stringify(await (await fetch("/api/chats")).json()).includes("chat_"))), 60);
		await page(() => window.LHAndroid.restoreRecords());
		await delay(2000); // the list settles
		for (let time = 0; time < 4 && !onScreen("Replace"); time++) {
			quiet(() => screenshot("restore"));
			await tap("LearnHarness [0-9-]+\\.zip");
			await delay(2500);
		}
		await tap("Replace");
		await delay(3000);
		await connect();
		await page((route) => { location.href = route; }, chat);
		await shown("Photosynthesis turns light into", 90);
	});

	// A server that keeps dying must be reported, not leave a dead page.
	for (let time = 1; time <= 4; time++) {
		await crash();
		if (time < 4) await until("the server to come back", () => serverPids().length === 1 && page(async () => (await fetch("/api/chats")).ok), 60);
	}
	await until("the failure screen", () => onScreen("Start again"), 60);
	screenshot("server-crashed");
	pass("repeated server crashes show a message and a way to start again");
	if (!process.exitCode) console.log("All Android checks passed.");
} catch (error) {
	explain(error);
} finally {
	quiet(() => fs.writeFileSync(path.join(shots, "logcat.txt"), adb("logcat", "-d", "-v", "time")));
	socket?.close();
	model.closeAllConnections();
	model.close();
}
