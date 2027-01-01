"use strict";
// Runs under Node.js for Android: the native packages the server needs there.
// `native.cjs <part>` runs one part, so a crash in one does not hide the others.
const assert = require("node:assert/strict");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const parts = {
	sqlite() {
		const { DatabaseSync } = require("node:sqlite");
		assert.equal(new DatabaseSync(":memory:").prepare("SELECT 42 AS n").get().n, 42);
	},
	// The server starts workers this way, with an empty environment.
	async fork() {
		const started = Date.now();
		const child = require("node:child_process").fork(__filename, ["child"], { env: {}, serialization: "advanced" });
		const [answer] = await require("node:events").once(child, "message");
		child.kill();
		assert.deepEqual(answer, { answer: 42, preload: undefined });
		console.log(`fork took ${Date.now() - started} ms`);
	},
	child() {
		process.send({ answer: 42, preload: process.env.LD_PRELOAD });
	},
	// The server forks while its other threads are working. That hangs under
	// the emulator's translation of arm64 code, so run it on native code.
	async forkbusy() {
		const { Worker } = require("node:worker_threads");
		const busy = Array.from({ length: 3 }, () => new Worker("for (;;) { const a = []; for (let i = 0; i < 1e4; i++) a.push({ i }); JSON.stringify(a); }", { eval: true }));
		const reading = setInterval(() => { for (let i = 0; i < 8; i++) require("node:fs").readFile(process.execPath, () => {}); }, 20);
		let slowest = 0;
		for (let round = 0; round < 25; round++) {
			const started = Date.now();
			const child = require("node:child_process").fork(__filename, ["child"], { env: {}, serialization: "advanced" });
			await require("node:events").once(child, "message");
			child.kill();
			slowest = Math.max(slowest, Date.now() - started);
		}
		clearInterval(reading);
		await Promise.all(busy.map((worker) => worker.terminate()));
		console.log(`25 forks under load, slowest ${slowest} ms`);
	},
	canvas() {
		const { createCanvas } = require("@napi-rs/canvas");
		const canvas = createCanvas(40, 40);
		const context = canvas.getContext("2d");
		context.fillStyle = "red";
		context.fillRect(0, 0, 40, 40);
		assert.deepEqual([...context.getImageData(5, 5, 1, 1).data], [255, 0, 0, 255]);
		assert.ok(canvas.toBuffer("image/png").subarray(0, 4).equals(PNG));
	},
	async svg() {
		const { renderSvg } = require("./svg.cjs");
		const draw = (text) => renderSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="40"><text x="5" y="28" font-family="Arial, sans-serif" font-size="20">${text}</text></svg>`, { width: 200, background: "#ffffff" });
		const empty = await draw("");
		assert.ok(empty.subarray(0, 4).equals(PNG));
		const drawn = [];
		for (const text of ["Light \u2192 sugar", "\u03c0 \u2211 \u222b \u2264", "\u65e5\u672c\u8a9e", "\u0939\u093f"]) {
			const image = await draw(text);
			assert.ok(image.length > empty.length + 100, `no glyphs for ${text}`);
			drawn.push(image.length);
		}
		console.log(`text drawn: ${drawn} bytes, empty ${empty.length}`);
	},
	python() {
		const run = (args, input) => {
			const started = Date.now();
			const result = require("node:child_process").spawnSync("./python3", args, { input, encoding: "utf8", env: { ...process.env, PATH: `${__dirname}:${process.env.PATH}`, LH_ANDROID_SERVER: __dirname, TMPDIR: __dirname } });
			if (result.error) throw result.error;
			console.log(`python3 ${args[0]}: ${Date.now() - started} ms`);
			return result;
		};
		const nested = run(["-"], "import subprocess, sys\nprint(subprocess.run([sys.executable, '-c', 'print(input()[::-1])'], input='abc', capture_output=True, text=True).stdout)");
		assert.deepEqual([nested.status, nested.stdout.trim()], [0, "cba"], nested.stderr);
		const failed = run(["-c", "assert 1 == 2, 'wrong'"]);
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /AssertionError: wrong/);
		const numpy = run(["-c", "import numpy; print(numpy.arange(6).reshape(2, 3).sum(axis=0))"]);
		assert.equal(numpy.stdout.trim(), "[3 5 7]", numpy.stderr);
		const sympy = run(["-c", "import sympy; x = sympy.Symbol('x'); print(sympy.diff(x**3, x))"]);
		assert.equal(sympy.stdout.trim(), "3*x**2", sympy.stderr);
	},
	speech() {
		const addon = require("sherpa-onnx-node/addon.js");
		console.log(`sherpa-onnx ${addon.getVersionStr?.() ?? Object.keys(addon).length + " functions"}`);
		assert.equal(typeof addon.createOfflineRecognizer, "function");
	},
	// The server's own speech worker, with the real model (670 MB) and a recording.
	async dictation() {
		const fs = require("node:fs");
		const wav = fs.readFileSync("model/speech.wav");
		const rate = wav.readUInt32LE(24);
		assert.deepEqual([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt16LE(34)], [1, 1, 16], "16-bit mono is expected");
		const data = wav.indexOf("data") + 8;
		const count = Math.floor((wav.length - data) / 2);
		const pcm = Buffer.alloc(Math.floor((count * 16000) / rate) * 2);
		for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(wav.readInt16LE(data + Math.floor((i * rate) / 16000) * 2), i * 2);
		const child = require("node:child_process").fork("./src/server/local-stt/worker.cjs", [], { env: {}, serialization: "advanced" });
		for (const round of ["first", "second"]) {
			const started = Date.now();
			child.send({ id: 1, type: "transcribe", dir: `${__dirname}/model`, pcm: new Uint8Array(pcm) });
			const [answer] = await require("node:events").once(child, "message");
			assert.ok(answer.text?.split(" ").length > 3, JSON.stringify(answer));
			const memory = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, "utf8"))[1]) / 1024;
			console.log(`${round} clip, ${(pcm.length / 32000).toFixed(1)} s of speech: ${Date.now() - started} ms, ${memory.toFixed(0)} MB: ${answer.text}`);
		}
		child.kill();
	},
};
const part = process.argv[2];
(async () => parts[part]())().then(() => {
	if (part !== "child") console.log(`ok - ${part} on ${process.platform}/${process.arch}, Node ${process.version}`);
}, (error) => {
	// Node.js writes uncaught errors to the Android log, so print this one here.
	for (let cause = error; cause; cause = cause.cause) console.log(cause.stack ?? cause);
	process.exit(1);
});
