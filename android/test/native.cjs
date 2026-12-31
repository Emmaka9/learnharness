"use strict";
// Runs under Node.js for Android: the native packages the server needs there.
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
console.log(`Node ${process.version} on ${process.platform}/${process.arch}`);
assert.equal(new DatabaseSync(":memory:").prepare("SELECT 42 AS n").get().n, 42);

const { createCanvas } = require("@napi-rs/canvas");
const canvas = createCanvas(40, 40);
const context = canvas.getContext("2d");
context.fillStyle = "red";
context.fillRect(0, 0, 40, 40);
assert.deepEqual([...context.getImageData(5, 5, 1, 1).data], [255, 0, 0, 255]);
assert.ok(canvas.toBuffer("image/png").subarray(0, 4).equals(PNG));

const { Resvg } = require("@resvg/resvg-js");
const image = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="15" fill="blue"/></svg>').render().asPng();
assert.ok(image.subarray(0, 4).equals(PNG));
console.log("ok - sqlite, canvas and resvg work");
