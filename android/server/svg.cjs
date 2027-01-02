"use strict";
// Diagrams to PNG with resvg as WebAssembly. Its native Android build neither
// loads on phones with 16 KB memory pages nor finds Android's fonts.
const fs = require("node:fs");
const path = require("node:path");

const FONTS = process.env.LH_ANDROID_FONTS ?? "/system/fonts";
// Text in Latin, Greek and Cyrillic, plus arrows and mathematical signs.
const COMMON = /^(Roboto|NotoSerif|DroidSansMono|CutiveMono|NotoSansSymbols|NotoSansMath)[^/]*\.[ot]t[fc]$/;
const OTHER_SCRIPTS = /^Noto[^/]*-(Regular|VF)[^/]*\.[ot]t[fc]$/;
const COMMON_TEXT = /^[\u0000-\u024f\u0300-\u052f\u1e00-\u2bff\ufb00-\ufb06\ufe00-\ufe0f]*$/;

let library;
const cache = new Map();
function fonts(pattern) {
	if (!cache.has(pattern)) {
		let names = [];
		try { names = fs.readdirSync(FONTS).filter((name) => pattern.test(name)).sort(); } catch { /* text is left out */ }
		cache.set(pattern, names.map((name) => fs.readFileSync(path.join(FONTS, name))));
	}
	return cache.get(pattern);
}

async function renderSvg(svg, { width, background }) {
	library ??= (async () => {
		const resvg = require("./resvg/index.js");
		await resvg.initWasm(fs.readFileSync(path.join(__dirname, "resvg", "index_bg.wasm")));
		return resvg;
	})();
	const { Resvg } = await library;
	// The other scripts take far more memory, so load them only for text that needs them.
	const written = svg.replace(/&#(x?)([0-9a-f]+);/gi, (entity, hex, code) => {
		const point = parseInt(code, hex ? 16 : 10);
		return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
	});
	const fontBuffers = COMMON_TEXT.test(written) ? fonts(COMMON) : [...fonts(COMMON), ...fonts(OTHER_SCRIPTS)];
	const image = new Resvg(svg, {
		fitTo: { mode: "width", value: width },
		font: { fontBuffers, defaultFontFamily: "Roboto", sansSerifFamily: "Roboto", serifFamily: "Noto Serif", monospaceFamily: "Droid Sans Mono" },
		background,
	});
	try {
		const rendered = image.render();
		try { return Buffer.from(rendered.asPng()); } finally { rendered.free(); }
	} finally { image.free(); }
}

module.exports = { renderSvg };
