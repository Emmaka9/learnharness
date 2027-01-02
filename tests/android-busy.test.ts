/** The Android app is told when work starts and ends, so it keeps the phone awake. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { emit } from "../src/core/events.ts";
import { connectAndroidShell } from "../src/server/android.ts";
import { beginTurn, endTurn } from "../src/server/turn-liveness.ts";

test("busy starts with the first work and ends after the last", async () => {
	const said: boolean[] = [];
	let job = false;
	(globalThis as { __lhAndroid?: unknown }).__lhAndroid = { call: async (method: string, { on }: { on: boolean }) => { assert.equal(method, "busy"); said.push(on); } };
	try {
		connectAndroidShell(() => job);
	} finally {
		delete (globalThis as { __lhAndroid?: unknown }).__lhAndroid;
	}
	emit("chats-changed", {});
	await delay(300);
	assert.deepEqual(said, [], "an idle app is left alone");
	beginTurn("chat_busy");
	await delay(300);
	assert.deepEqual(said, [true]);
	job = true;
	emit("jobs-changed", {});
	endTurn("chat_busy");
	await delay(300);
	assert.deepEqual(said, [true], "a helper job outlives the reply that started it");
	job = false;
	emit("jobs-changed", {});
	await delay(300);
	assert.deepEqual(said, [true, false]);
});
