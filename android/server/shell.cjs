"use strict";
// The server's line to the Android app around it. The app writes one JSON
// object per line to our stdin; we write marked lines to stdout, which also
// carries the log. Anything larger than a line goes through a file.
const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { createInterface } = require("node:readline");

/**
 * Resolves once the app has sent its greeting, `{ key, mark }`:
 * `key` encrypts saved keys and sign-ins and is itself kept by Android's
 * Keystore; `mark` starts our calls, so text in the log cannot make one.
 */
async function connect(input, output) {
	const lines = createInterface({ input });
	const waiting = new Map();
	let nextId = 0;
	const greeting = await new Promise((resolve, reject) => {
		lines.once("line", (line) => {
			try { resolve(JSON.parse(line)); } catch { reject(new Error("The app's greeting is unreadable")); }
		});
	});
	const key = Buffer.from(greeting.key ?? "", "base64");
	if (key.length !== 32 || !/^[0-9a-f]{32,}$/.test(greeting.mark ?? "")) throw new Error("The app's greeting is incomplete");

	lines.on("line", (line) => {
		const { id, result, error } = JSON.parse(line);
		const call = waiting.get(id);
		if (!call) return; // it ran out of time
		waiting.delete(id);
		clearTimeout(call.timer);
		if (error === undefined) call.resolve(result);
		else call.reject(new Error(error));
	});

	return {
		call(method, params = {}, timeoutMs = 60_000) {
			return new Promise((resolve, reject) => {
				const id = ++nextId;
				const timer = setTimeout(() => {
					waiting.delete(id);
					reject(new Error(`Android did not answer (${method})`));
				}, timeoutMs);
				waiting.set(id, { resolve, reject, timer });
				output.write(`${greeting.mark} ${JSON.stringify({ id, method, params })}\n`);
			});
		},
		seal(text) {
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
			return `lh1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}\n`;
		},
		/** Throws when the text was not sealed with this phone's key. */
		open(sealed) {
			const match = /^lh1\.([A-Za-z0-9+/=]+)\s*$/.exec(sealed);
			if (!match) throw new Error("Not a sealed record");
			const bytes = Buffer.from(match[1], "base64");
			const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
			decipher.setAuthTag(bytes.subarray(12, 28));
			return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
		},
		renderSvg: (...args) => require("./svg.cjs").renderSvg(...args),
	};
}

module.exports = { connect };
