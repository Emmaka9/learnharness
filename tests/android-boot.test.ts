/** android/server/boot.cjs around a stand-in server: who may connect, and when it ends. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const secret = "a".repeat(64);

async function start(t: { after(fn: () => void): void }, env: Record<string, string>) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-android-boot-"));
	fs.copyFileSync(path.join(import.meta.dirname, "../android/server/boot.cjs"), path.join(directory, "boot.cjs"));
	fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
	fs.writeFileSync(path.join(directory, "server.js"), `import http from "node:http";
http.createServer((request, response) => response.end("page " + ("LH_ACCESS_COOKIE_SECRET" in process.env))).listen(Number(process.env.PORT), "127.0.0.1");`);
	const free = net.createServer().listen(0, "127.0.0.1");
	await once(free, "listening");
	const { port } = free.address() as net.AddressInfo;
	await new Promise((resolve) => free.close(resolve));
	const child = spawn(process.execPath, [path.join(directory, "boot.cjs")], { env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port), ...env }, stdio: ["pipe", "pipe", "ignore"] });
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
