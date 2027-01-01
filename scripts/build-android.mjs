/**
 * build-android.mjs — prepare what the Android app packages, in
 * android/app/generated/:
 *
 *   assets/server.zip    the standalone server (`npm run build` and
 *                        scripts/build-server.mjs must have run), without
 *                        desktop-only files, plus android/server, Android
 *                        native addons and Python for coding exercises
 *   assets/server.id     its hash; the app unpacks again when this changes
 *   jniLibs/<abi>/       Node.js for Android and the executable that starts it
 *
 * Usage: node scripts/build-android.mjs [--abis arm64-v8a,x86_64]
 * ANDROID_NDK_HOME must name an Android NDK.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const STANDALONE = path.join(ROOT, ".next", "standalone");
const OUT = path.join(ROOT, "android", "app", "generated");
const CACHE = path.join(ROOT, "android", "build", "downloads");

// Node 24 LTS built for Android, with node:sqlite and 16 KB page support.
const NODE = {
	url: "https://github.com/digidem/nodejs-mobile/releases/download/v24.24.0-0/nodejs-mobile-android-24.24.0-0.zip",
	sha256: "8d563b4b51c3308a5ae97553294c890725b0bd71d7a2d24a2ba77d74115dbbc7",
};
// Diagrams. The native package has no build for phones with 16 KB pages.
const RESVG = { url: "https://registry.npmjs.org/@resvg/resvg-wasm/-/resvg-wasm-2.6.2.tgz", sha512: "FqALmHI8D4o6lk/LRWDnhw95z5eO+eAa6ORjVg09YRR7BkcM6oPHU9uyC0gtQG5vpFLvgpeU4+zEAz2H8APHNw==" };
// On-device dictation: the libraries the sherpa-onnx project builds for
// Android, and its Node.js wrapper, which it does not build for Android. Keep
// both at the version of sherpa-onnx-node in package-lock.json.
const SHERPA = {
	version: "2.0.1",
	libraries: {
		url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.1/sherpa-onnx-v2.0.1-android.tar.bz2",
		sha256: "39003753ec293425ed56723ea9b972b98841a490af3311670c3060548d654330",
	},
	repository: "https://github.com/k2-fsa/sherpa-onnx",
	commit: "af2d8d81dbfa61c4cea4c568da78f3982edca005",
	wrapper: "harmony-os/SherpaOnnxHar/sherpa_onnx/src/main/cpp", // scripts/node-addon-api/src links here
	headers: { url: "https://registry.npmjs.org/node-addon-api/-/node-addon-api-8.9.2.tgz", sha512: "VijLXbi3UACN69I0JVXJsX4tjACjNoQDgv2gTF6sx2wWEi8tkSg2eX8p5gSIFi8z2+DL3oHmY6OyKce38SDolg==" },
};
// Python for coding exercises: CPython compiled to WebAssembly, and packages
// at the versions and checksums in its own pyodide-lock.json.
const PYODIDE = {
	url: "https://registry.npmjs.org/pyodide/-/pyodide-314.0.8.tgz",
	sha512: "74Wq1kXOC+CCEzAfxuRAO701nAcCMLjf8NrwvWpu8S41dVMXwXmLQ05dYB+F4e46AdnGo0oq7YHSVUpHsoarLQ==",
	packages: "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/",
	wanted: ["numpy", "sympy", "mpmath"],
};
const ARCHES = { "arm64-v8a": "arm64", x86_64: "x64" };
const TRIPLES = { "arm64-v8a": "aarch64-linux-android", x86_64: "x86_64-linux-android" };
const MIN_SDK = 26;

const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const abis = (option("--abis") ?? "arm64-v8a").split(",");
for (const abi of abis) if (!TRIPLES[abi]) throw new Error(`Unknown ABI ${abi}. Known: ${Object.keys(TRIPLES).join(", ")}`);

const ndk = process.env.ANDROID_NDK_HOME;
if (!ndk) throw new Error("Set ANDROID_NDK_HOME to an Android NDK.");
const prebuilt = path.join(ndk, "toolchains", "llvm", "prebuilt");
const toolchain = path.join(prebuilt, fs.readdirSync(prebuilt)[0]);
function compile(abi, args) {
	execFileSync(path.join(toolchain, "bin", "clang++"), [`--target=${TRIPLES[abi]}${MIN_SDK}`, "-O2", "-Wl,-z,max-page-size=16384", "-s", ...args], { stdio: "inherit" });
}

async function download(url, algorithm, expected, encoding) {
	fs.mkdirSync(CACHE, { recursive: true });
	const file = path.join(CACHE, path.basename(new URL(url).pathname));
	if (!fs.existsSync(file)) {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
		fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
	}
	const actual = createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);
	if (actual !== expected) { fs.rmSync(file); throw new Error(`${url}: checksum mismatch (${actual})`); }
	return file;
}

/** Unpack a pinned npm package, or the named files of it, into `target`. */
async function unpack({ url, sha512 }, target, files = []) {
	const archive = await download(url, "sha512", sha512, "base64");
	fs.mkdirSync(target, { recursive: true });
	execFileSync("tar", ["-xzf", archive, "-C", target, "--strip-components=1", ...files.map((name) => `package/${name}`)]);
}

/** Install a package at the version and checksum the lockfile already pins. */
async function installLocked(name, server) {
	const entry = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8")).packages[`node_modules/${name}`];
	if (!entry) throw new Error(`${name} is not in package-lock.json`);
	const [algorithm, digest] = entry.integrity.split(/-(.*)/s);
	const archive = await download(entry.resolved, algorithm, digest, "base64");
	const target = path.join(server, "node_modules", name);
	fs.mkdirSync(target, { recursive: true });
	execFileSync("tar", ["-xzf", archive, "-C", target, "--strip-components=1"]);
}

/** Files and links, without entering linked folders. */
function walk(directory) {
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = path.join(directory, entry.name);
		return entry.isDirectory() ? walk(file) : [{ file, entry }];
	});
}

/** The Node.js wrapper of sherpa-onnx, where sherpa-onnx-node looks for it. */
async function buildSpeech(server, work) {
	const installed = JSON.parse(fs.readFileSync(path.join(server, "node_modules", "sherpa-onnx-node", "package.json"), "utf8")).version;
	if (installed !== SHERPA.version) throw new Error(`sherpa-onnx-node is ${installed}; update SHERPA to match`);
	const libraries = path.join(work, "sherpa-libraries"), source = path.join(work, "sherpa"), headers = path.join(work, "node-addon-api"), node = path.join(work, "node");
	fs.mkdirSync(libraries);
	execFileSync("tar", ["-xjf", await download(SHERPA.libraries.url, "sha256", SHERPA.libraries.sha256, "hex"), "-C", libraries]);
	await unpack(SHERPA.headers, headers);
	execFileSync("unzip", ["-qo", await download(NODE.url, "sha256", NODE.sha256, "hex"), "include/*", "-d", node]);
	const git = (...args) => execFileSync("git", ["-C", source, ...args], { stdio: "inherit" });
	fs.mkdirSync(source);
	git("init", "-q");
	git("sparse-checkout", "set", SHERPA.wrapper, "sherpa-onnx/c-api"); // its header is a link to there
	git("fetch", "-q", "--depth", "1", "--filter=blob:none", SHERPA.repository, SHERPA.commit);
	git("checkout", "-q", "FETCH_HEAD");
	const wrapper = path.join(source, SHERPA.wrapper);
	for (const abi of abis) {
		const from = path.join(libraries, "jniLibs", abi);
		const target = path.join(server, "node_modules", `sherpa-onnx-android-${ARCHES[abi]}`);
		fs.mkdirSync(target);
		for (const name of ["libonnxruntime.so", "libsherpa-onnx-c-api.so"]) fs.copyFileSync(path.join(from, name), path.join(target, name));
		compile(abi, [
			"-std=c++17", "-fPIC", "-shared", "-I", wrapper, "-I", path.join(wrapper, "include"), "-I", headers, "-I", path.join(node, "include", "node"),
			// utils.cc reads files from a HarmonyOS app.
			...fs.readdirSync(wrapper).filter((name) => name.endsWith(".cc") && name !== "utils.cc").map((name) => path.join(wrapper, name)),
			"-o", path.join(target, "sherpa-onnx.node"), "-L", from, "-lsherpa-onnx-c-api", "-lonnxruntime", "-Wl,-rpath,$ORIGIN",
		]);
	}
	console.log("[build-android] speech engine ready");
}

async function addPython(server) {
	const home = path.join(server, "python");
	fs.cpSync(path.join(ROOT, "android", "server", "python"), home, { recursive: true });
	const runtime = path.join(home, "pyodide");
	await unpack(PYODIDE, runtime, ["package.json", "pyodide.js", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"]);
	const { packages } = JSON.parse(fs.readFileSync(path.join(runtime, "pyodide-lock.json"), "utf8"));
	const site = path.join(home, "site-packages");
	fs.mkdirSync(site);
	for (const name of PYODIDE.wanted) {
		for (const needed of packages[name].depends) if (!PYODIDE.wanted.includes(needed)) throw new Error(`${name} needs ${needed}`);
		execFileSync("unzip", ["-qo", await download(PYODIDE.packages + packages[name].file_name, "sha256", packages[name].sha256, "hex"), "-d", site]);
	}
	for (const entry of fs.readdirSync(site, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory() && entry.name === "tests") fs.rmSync(path.join(entry.parentPath, entry.name), { recursive: true, force: true });
	}
	// Importing sympy takes more than twice as long without compiled files.
	execFileSync(process.execPath, [path.join(home, "run.cjs"), "-m", "compileall", "-q", "--invalidation-mode", "unchecked-hash", "site-packages"], { cwd: home, stdio: "inherit" });
}

async function buildServer() {
	if (!fs.existsSync(path.join(STANDALONE, ".next", "static"))) throw new Error("Run `npm run build` and `node scripts/build-server.mjs` first.");
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "lh-android-"));
	try {
		const server = path.join(work, "server");
		fs.cpSync(STANDALONE, server, { recursive: true, verbatimSymlinks: true });
		const modules = path.join(server, "node_modules");
		// Native code for this computer.
		for (const name of fs.readdirSync(modules)) if (/^sherpa-onnx-/.test(name) && name !== "sherpa-onnx-node") fs.rmSync(path.join(modules, name), { recursive: true });
		for (const [scope, prefix] of [["@napi-rs", "canvas-"], ["@resvg", "resvg-js-"], ["@img", ""]]) {
			const directory = path.join(modules, scope);
			if (!fs.existsSync(directory)) continue;
			for (const name of fs.readdirSync(directory)) if (name.startsWith(prefix)) fs.rmSync(path.join(directory, name), { recursive: true });
		}
		// PDF pages. No Android x86_64 build exists, so emulators go without.
		if (abis.includes("arm64-v8a")) await installLocked("@napi-rs/canvas-android-arm64", server);
		for (const name of ["boot.cjs", "shell.cjs", "svg.cjs"]) fs.copyFileSync(path.join(ROOT, "android", "server", name), path.join(server, name));
		await unpack(RESVG, path.join(server, "resvg"), ["package.json", "index.js", "index_bg.wasm"]);
		await addPython(server);
		await buildSpeech(server, work);

		// Java cannot read links from a zip. List them for the app to recreate.
		const links = [];
		for (const { file, entry } of walk(server)) {
			if (entry.isSymbolicLink()) {
				const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
				if (!target.startsWith(server + path.sep)) throw new Error(`Link leaves the server: ${file}`);
				links.push(`${path.relative(server, file)}\t${path.relative(path.dirname(file), target)}`);
				fs.unlinkSync(file);
			} else if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(entry.name)) fs.rmSync(file);
			else if (entry.name.endsWith(".node") && !file.includes("-android-")) throw new Error(`Native addon for another system: ${file}`);
		}
		fs.writeFileSync(path.join(server, "links.txt"), links.sort().join("\n") + "\n");

		const assets = path.join(OUT, "assets");
		fs.rmSync(assets, { recursive: true, force: true });
		fs.mkdirSync(assets, { recursive: true });
		const zip = path.join(assets, "server.zip");
		execFileSync("zip", ["-qrX", zip, "."], { cwd: server });
		fs.writeFileSync(path.join(assets, "server.id"), createHash("sha256").update(fs.readFileSync(zip)).digest("hex"));
		console.log(`[build-android] server.zip: ${(fs.statSync(zip).size / 1e6).toFixed(1)} MB, ${links.length} links`);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

async function buildNative() {
	const archive = await download(NODE.url, "sha256", NODE.sha256, "hex");
	const jni = path.join(OUT, "jniLibs");
	fs.rmSync(jni, { recursive: true, force: true });
	for (const abi of abis) {
		const target = path.join(jni, abi);
		fs.mkdirSync(target, { recursive: true });
		execFileSync("unzip", ["-qoj", archive, `bin/${abi}/libnode.so`, "-d", target]);
		fs.copyFileSync(path.join(toolchain, "sysroot", "usr", "lib", TRIPLES[abi], "libc++_shared.so"), path.join(target, "libc++_shared.so"));
		// Android only unpacks files named lib*.so, so the executable takes that name.
		compile(abi, [
			"-fPIE", "-pie", path.join(ROOT, "android", "app", "src", "main", "cpp", "lhnode.cc"),
			"-o", path.join(target, "liblhnode.so"), "-static-libstdc++", "-ldl",
		]);
		console.log(`[build-android] native files ready for ${abi}`);
	}
}

await buildServer();
await buildNative();
