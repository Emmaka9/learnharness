"use strict";
// Starts the LearnHarness server inside the Android app.
const net = require("node:net");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const port = Number(process.env.PORT);

// The app keeps our stdin open for as long as it lives. When Android kills it,
// this closes, and the server must not outlive it.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));

// Tell the app only once THIS process owns the port. Polling the port from the
// app could reach another app that took it first, and hand it the access cookie.
const emit = net.Server.prototype.emit;
net.Server.prototype.emit = function (event, ...args) {
	const result = emit.call(this, event, ...args);
	if (event === "listening" && this.address()?.port === port) {
		net.Server.prototype.emit = emit;
		process.stdout.write("LH_ANDROID_READY\n");
	}
	return result;
};

import(pathToFileURL(path.join(__dirname, "server.js")).href).catch((error) => {
	console.error(error);
	process.exit(1);
});
