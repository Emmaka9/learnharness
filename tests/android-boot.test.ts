/** android/server/boot.cjs around a stand-in server: who may connect, and when it ends. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";

const secret = "a".repeat(64);
const mark = "c".repeat(32);
const greeting = { key: Buffer.alloc(32, 7).toString("base64"), mark };

async function start(t: { after(fn: () => void): void }, env: Record<string, string>) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-android-boot-"));
	for (const name of ["boot.cjs", "shell.cjs"]) fs.copyFileSync(path.join(import.meta.dirname, "../android/server", name), path.join(directory, name));
	fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
	fs.writeFileSync(path.join(directory, "server.js"), `import http from "node:http";
const shell = globalThis.__lhAndroid;
http.createServer(async (request, response) => {
	if (request.url === "/call") return response.end(await shell.call("demo.run", { file: "x\\ny" }, 2000).then(JSON.stringify, (error) => "failed: " + error.message));
	response.end("page " + ("LH_ACCESS_COOKIE_SECRET" in process.env));
}).listen(Number(process.env.PORT), "127.0.0.1");`);
	const free = net.createServer().listen(0, "127.0.0.1");
	await once(free, "listening");
	const { port } = free.address() as net.AddressInfo;
	await new Promise((resolve) => free.close(resolve));
	const child = spawn(process.execPath, [path.join(directory, "boot.cjs")], { env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port), ...env }, stdio: ["pipe", "pipe", "ignore"] });
	child.stdin!.write(`${JSON.stringify(greeting)}\n`);
	t.after(() => { child.kill("SIGKILL"); fs.rmSync(directory, { recursive: true, force: true }); });
	return { child, origin: `http://127.0.0.1:${port}` };
}

test("only the holder of the launch cookie reaches pages or the API", async (t) => {
	const { child, origin } = await start(t, { LH_ACCESS_COOKIE_SECRET: secret });
	const [line] = await once(child.stdout!, "data");
	assert.equal(String(line), "LH_ANDROID_READY\n");
	for (const route of ["/", "/chat/chat_1", "/api/keys", "/_next/static/x.js"]) {
		for (const cookie of ["", "lh-access=", `lh-access=${"b".repeat(64)}`, `other=${secret}`]) {
			assert.equal((await fetch(origin + route, { headers: { cookie } })).status, 403, `${route} ${cookie}`);
		}
	}
	const page = await fetch(origin + "/", { headers: { cookie: `theme=dark; lh-access=${secret}` } });
	assert.equal(await page.text(), "page false", "allowed, and the secret is gone from the environment");
});

test("the server ends when the app does", async (t) => {
	const { child } = await start(t, { LH_ACCESS_COOKIE_SECRET: secret });
	await once(child.stdout!, "data");
	child.stdin!.end();
	assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("it refuses to start without a secret", async (t) => {
	const { child } = await start(t, {});
	const [code] = await once(child, "exit");
	assert.equal(code, 1);
});

test("the server can call the app, and only marked lines are calls", async (t) => {
	const { child, origin } = await start(t, { LH_ACCESS_COOKIE_SECRET: secret });
	await once(child.stdout!, "data");
	const ask = () => fetch(origin + "/call", { headers: { cookie: `lh-access=${secret}` } }).then((response) => response.text());
	const answer = async (reply: object) => {
		const asked = ask();
		const [line] = await once(child.stdout!, "data");
		assert.ok(String(line).startsWith(`${mark} {`) && String(line).split("\n").length === 2, "one line, whatever it holds");
		const call = JSON.parse(String(line).slice(mark.length));
		assert.deepEqual([call.method, call.params], ["demo.run", { file: "x\ny" }]);
		child.stdin!.write(`${JSON.stringify({ id: call.id, ...reply })}\n`);
		return asked;
	};
	assert.equal(await answer({ result: { ok: true } }), '{"ok":true}');
	assert.equal(await answer({ error: "no" }), "failed: no");
	assert.match(await ask(), /^failed: Android did not answer/, "a silent app does not hang the server");
});

test("records are sealed with this phone's key", async () => {
	const { connect } = createRequire(import.meta.url)("../android/server/shell.cjs");
	const shell = (key: number) => connect(Readable.from([`${JSON.stringify({ ...greeting, key: Buffer.alloc(32, key).toString("base64") })}\n`]), new PassThrough());
	const [mine, other] = [await shell(1), await shell(2)];
	const record = '{"OPENROUTER_API_KEY":"sk-ü"}';
	const sealed = mine.seal(record);
	assert.ok(!sealed.includes("OPENROUTER") && sealed !== mine.seal(record));
	assert.equal(mine.open(sealed), record);
	assert.throws(() => other.open(sealed));
	assert.throws(() => mine.open(record), "a plain record is not taken for a sealed one");
	assert.throws(() => mine.open(sealed.replace(/^lh1\..{8}/, "lh1.AAAAAAAA")));
});
