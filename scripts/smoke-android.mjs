/**
 * smoke-android.mjs — drive the installed Android app on a device or emulator.
 *
 * Talks to the app's real page over WebView debugging (debug builds only) and
 * to a synthetic model server on this computer. No provider is called.
 *
 *   node scripts/smoke-android.mjs <debug.apk> [screenshot directory]
 *
 * It uninstalls the app first and leaves its own synthetic data behind.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const APP = "ai.learnharness.android";
const [apk, shots = "android-smoke"] = process.argv.slice(2);
if (!apk) throw new Error("Usage: node scripts/smoke-android.mjs <debug.apk> [screenshot directory]");
fs.mkdirSync(shots, { recursive: true });

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 1 << 28, timeout: 300_000 });
const shell = (command) => adb("shell", command).trim();
const quiet = (run) => { try { return run(); } catch { return ""; } };
// Set when the emulator translates another processor's code, which is far slower.
const translated = !!process.env.LH_SMOKE_TRANSLATED;
async function until(what, check, seconds = 60) {
	const deadline = Date.now() + seconds * (translated ? 4000 : 1000);
	for (let last; ; await delay(500)) {
		try { const value = await check(); if (value) return value; } catch (error) { last = error; }
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
	}
}
const pass = (what) => console.log(`ok - ${what}`);
let shot = 0;
const screenshot = (name) => fs.writeFileSync(path.join(shots, `${String(++shot).padStart(2, "0")}-${name}.png`),
	execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 28 }));

// ── Synthetic model ──────────────────────────────────────────────────────
const MODEL = "synthetic";
const requests = [];
const model = http.createServer((request, response) => {
	if (request.url.endsWith("/models")) {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
		return;
	}
	let raw = "";
	request.on("data", (chunk) => { raw += chunk; });
	request.on("end", () => {
		const body = JSON.parse(raw);
		requests.push(body);
		const last = body.messages.at(-1);
		const canQuery = body.tools?.some((tool) => tool.function?.name === "query_sessions");
		// The query runs in a forked Node process with node:sqlite.
		const delta = canQuery && last.role !== "tool"
			? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "query_sessions", arguments: JSON.stringify({ sql: "SELECT 41 + 1 AS answer" }) } }] }
			: { content: last.role === "tool" ? `Session query returned ${JSON.stringify(last.content).slice(0, 400)}. Photosynthesis turns light into **sugar**: $E = mc^2$.` : "Synthetic reply." };
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (choice, extra = {}) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [choice], ...extra })}\n\n`);
		send({ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null });
		send({ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
		response.end("data: [DONE]\n\n");
	});
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const modelPort = model.address().port;

// ── The app's page ───────────────────────────────────────────────────────
let socket;
async function connect() {
	socket?.close();
	const pid = await until("the app process", () => shell(`pidof ${APP}`));
	adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${pid}`);
	const target = await until("the page", async () => {
		const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
		return targets.find((entry) => entry.type === "page" && entry.url.startsWith("http://127.0.0.1:"));
	}, 240);
	socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
	// The page is listed before it has loaded.
	await until("the page to load", () => page(() => location.protocol === "http:" && document.readyState === "complete"), 90);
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

// Next renames its process.
const serverPids = () => shell("ps -A -o PID,ARGS").split("\n").filter((line) => /liblhnode\.so|next-server/.test(line)).map((line) => line.trim().split(/\s+/)[0]);

try {
	quiet(() => adb("uninstall", APP));
	adb("install", apk);
	adb("reverse", `tcp:${modelPort}`, `tcp:${modelPort}`);
	quiet(() => adb("logcat", "-c"));

	let started = Date.now();
	adb("shell", "am", "start", "-W", "-n", `${APP}/.MainActivity`);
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
	await page(() => { location.href = "/chat/new"; });
	await until("the composer", () => page(() => location.pathname === "/chat/new" && !!document.querySelector('[data-testid="composer"] [data-file-path-input]') && !document.querySelector('[data-testid^="setup-cta"]')));
	await delay(1000);

	// Type as a connected keyboard would, without touching the screen first.
	const prompt = "teach me photosynthesis";
	await page(() => document.querySelector('[data-testid="composer"] [data-file-path-input]').focus());
	adb("shell", "input", "text", prompt.replaceAll(" ", "%s"));
	const typed = () => page(() => document.querySelector('[data-testid="composer"] [data-file-path-input]').innerText.replace(/\s+/g, " ").trim());
	await until("typed text", async () => (await typed()).endsWith("photosynthesis"));
	assert.equal(await typed(), prompt, "no typed letter may be lost");
	pass("typed text arrives complete");
	await page(() => document.querySelector('[data-testid="composer"] button[aria-label="Send"], button[aria-label="Start session"]').click());
	started = Date.now();
	// Tells a slow server (its CPU time grows) from a stuck one.
	const progress = setInterval(() => console.log(`   ${Math.round((Date.now() - started) / 1000)} s: ${requests.length} model requests, server ${quiet(() => shell("ps -A -o PID,TIME,ARGS").split("\n").filter((line) => /liblhnode\.so|next-server/.test(line)).map((line) => line.trim()).join("; "))}`), 15_000);
	try { await shown("Photosynthesis turns light into", 90); } finally { clearInterval(progress); }
	console.log(`   the lesson took ${Math.round((Date.now() - started) / 1000)} s`);
	assert.ok(requests.length >= 2, "the model must be called again after its tool result");
	const reply = await page(() => document.body.innerText);
	// Translating another processor's code can take longer than the query's 5 s limit.
	if (translated && reply.includes("Session query timed out")) pass("a lesson streams from a model (the forked query was too slow under translation)");
	else {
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
	if (/mInputShown=true/.test(shell("dumpsys input_method"))) { adb("shell", "input", "keyevent", "BACK"); await delay(500); }
	adb("shell", "input", "keyevent", "BACK");
	await until("Back to close the drawer", () => page(() => document.querySelector('[data-lh-panel="sidebar"]').getBoundingClientRect().width === 0));
	assert.equal(await page(() => location.pathname), chat);
	pass("Back closes the drawer and stays in the lesson");

	// The lesson must keep running with the app in the background.
	adb("shell", "input", "keyevent", "HOME");
	await delay(3000);
	assert.equal(serverPids().length, 1);
	pass("the server keeps running in the background");

	adb("shell", "am", "force-stop", APP);
	await until("the server to end with the app", () => serverPids().length === 0, 20);
	pass("closing the app ends the server");

	started = Date.now();
	adb("shell", "am", "start", "-W", "-n", `${APP}/.MainActivity`);
	const again = await connect();
	assert.equal(again.port, url.port, "the address must stay the same, or saved preferences are lost");
	url = again;
	await page((route) => { location.href = route; }, chat);
	await shown("Photosynthesis turns light into", 90);
	pass(`the lesson is still there after a restart (${Math.round((Date.now() - started) / 1000)} s)`);
	await delay(1000);
	screenshot("after-restart");

	// A server crash must be reported, not leave a dead page.
	quiet(() => shell(`run-as ${APP} kill -9 ${serverPids()[0]}`));
	await until("the failure screen", () => {
		shell("uiautomator dump /sdcard/ui.xml");
		return /Start again/i.test(shell("cat /sdcard/ui.xml"));
	}, 60);
	screenshot("server-crashed");
	pass("a server crash shows a message and a way to start again");
	console.log("All Android checks passed.");
} catch (error) {
	quiet(() => screenshot("failure"));
	console.error(error);
	process.exitCode = 1;
} finally {
	quiet(() => fs.writeFileSync(path.join(shots, "logcat.txt"), adb("logcat", "-d", "-v", "time")));
	if (process.exitCode) console.error(quiet(() => adb("logcat", "-d", "-s", "LearnHarness:*", "AndroidRuntime:E", "chromium:E", "linker:*")).split("\n").slice(-80).join("\n"));
	socket?.close();
	model.closeAllConnections();
	model.close();
}
