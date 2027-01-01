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
	canvas() {
		const { createCanvas } = require("@napi-rs/canvas");
		const canvas = createCanvas(40, 40);
		const context = canvas.getContext("2d");
		context.fillStyle = "red";
		context.fillRect(0, 0, 40, 40);
		assert.deepEqual([...context.getImageData(5, 5, 1, 1).data], [255, 0, 0, 255]);
		assert.ok(canvas.toBuffer("image/png").subarray(0, 4).equals(PNG));
	},
	resvg() {
		const { Resvg } = require("@resvg/resvg-js");
		const image = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="15" fill="blue"/></svg>').render().asPng();
		assert.ok(image.subarray(0, 4).equals(PNG));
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
