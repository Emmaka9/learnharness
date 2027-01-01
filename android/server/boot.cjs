"use strict";
// Starts the LearnHarness server inside the Android app.
const { timingSafeEqual } = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { connect } = require("./shell.cjs");

const port = Number(process.env.PORT);
const secret = Buffer.from(process.env.LH_ACCESS_COOKIE_SECRET ?? "");
delete process.env.LH_ACCESS_COOKIE_SECRET; // no child process needs it
if (secret.length < 64) throw new Error("LH_ACCESS_COOKIE_SECRET is missing");

// The app keeps our stdin open for as long as it lives. When Android kills it,
// this closes, and the server must not outlive it.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));

// Every app on the phone can reach 127.0.0.1. Only our WebView has this
// launch's cookie. Checked here, before Next sees a request, because pages
// hold learning records too and Next's own guard covers only the API.
function allowed(request) {
	const cookie = (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith("lh-access="));
	const supplied = Buffer.from(cookie?.slice("lh-access=".length) ?? "");
	return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}
const emitRequest = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, response, ...rest) {
	if (this.address()?.port === port) {
		if ((event === "request" || event === "checkContinue" || event === "checkExpectation") && !allowed(request)) {
			response.writeHead(403, { "content-type": "text/plain", "cache-control": "no-store", connection: "close" });
			response.end("LearnHarness on this phone can only be opened from its own app.");
			return true;
		}
		if ((event === "upgrade" || event === "connect") && !allowed(request)) {
			response.destroy();
			return true;
		}
	}
	return emitRequest.call(this, event, request, response, ...rest);
};

// Tell the app only once THIS process owns the port. Polling the port from the
// app could reach another app that took it first, and hand it the access cookie.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
	this.once("listening", () => {
		if (this.address()?.port === port) process.stdout.write("LH_ANDROID_READY\n");
	});
	return listen.apply(this, args);
};

connect(process.stdin, process.stdout).then((shell) => {
	globalThis.__lhAndroid = shell; // src/core/android-shell.ts
	return import(pathToFileURL(path.join(__dirname, "server.js")).href);
}).catch((error) => {
	console.error(error);
	process.exit(1);
});
