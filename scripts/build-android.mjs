/**
 * build-android.mjs — prepare what the Android app packages, in
 * android/app/generated/:
 *
 *   assets/server.zip    the standalone server (`npm run build` and
 *                        scripts/build-server.mjs must have run), without
 *                        desktop-only files, plus Android native addons
 *   assets/server.id     its hash; the app unpacks again when this changes
 *   jniLibs/<abi>/       Node.js for Android and the executable that starts it
 *
 * Usage: node scripts/build-android.mjs [--abis arm64-v8a,x86_64] [--server-only]
 * The native step needs ANDROID_NDK_HOME.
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
const TRIPLES = { "arm64-v8a": "aarch64-linux-android", x86_64: "x86_64-linux-android" };
const MIN_SDK = 26;

const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const abis = (option("--abis") ?? "arm64-v8a").split(",");
for (const abi of abis) if (!TRIPLES[abi]) throw new Error(`Unknown ABI ${abi}. Known: ${Object.keys(TRIPLES).join(", ")}`);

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

async function buildServer() {
	if (!fs.existsSync(path.join(STANDALONE, ".next", "static"))) throw new Error("Run `npm run build` and `node scripts/build-server.mjs` first.");
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "lh-android-"));
	try {
		const server = path.join(work, "server");
		fs.cpSync(STANDALONE, server, { recursive: true, verbatimSymlinks: true });
		const modules = path.join(server, "node_modules");
		// Native code for this computer, and on-device dictation, which has no Android build.
		for (const name of fs.readdirSync(modules)) if (/^sherpa-onnx-/.test(name)) fs.rmSync(path.join(modules, name), { recursive: true });
		for (const [scope, prefix] of [["@napi-rs", "canvas-"], ["@resvg", "resvg-js-"], ["@img", ""]]) {
			const directory = path.join(modules, scope);
			if (!fs.existsSync(directory)) continue;
			for (const name of fs.readdirSync(directory)) if (name.startsWith(prefix)) fs.rmSync(path.join(directory, name), { recursive: true });
		}
		// PDF pages and diagrams. No Android x86_64 builds exist, so emulators go without.
		if (abis.includes("arm64-v8a")) {
			await installLocked("@napi-rs/canvas-android-arm64", server);
			await installLocked("@resvg/resvg-js-android-arm64", server);
		}
		fs.copyFileSync(path.join(ROOT, "android", "server", "boot.cjs"), path.join(server, "boot.cjs"));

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
	const ndk = process.env.ANDROID_NDK_HOME;
	if (!ndk) throw new Error("Set ANDROID_NDK_HOME to an Android NDK.");
	const prebuilt = path.join(ndk, "toolchains", "llvm", "prebuilt");
	const toolchain = path.join(prebuilt, fs.readdirSync(prebuilt)[0]);
	const archive = await download(NODE.url, "sha256", NODE.sha256, "hex");
	const jni = path.join(OUT, "jniLibs");
	fs.rmSync(jni, { recursive: true, force: true });
	for (const abi of abis) {
		const target = path.join(jni, abi);
		fs.mkdirSync(target, { recursive: true });
		execFileSync("unzip", ["-qoj", archive, `bin/${abi}/libnode.so`, "-d", target]);
		fs.copyFileSync(path.join(toolchain, "sysroot", "usr", "lib", TRIPLES[abi], "libc++_shared.so"), path.join(target, "libc++_shared.so"));
		// Android only unpacks files named lib*.so, so the executable takes that name.
		execFileSync(path.join(toolchain, "bin", "clang++"), [
			`--target=${TRIPLES[abi]}${MIN_SDK}`, "-O2", "-fPIE", "-pie",
			path.join(ROOT, "android", "app", "src", "main", "cpp", "lhnode.cc"),
			"-o", path.join(target, "liblhnode.so"), `-L${target}`, "-lnode",
			"-Wl,-rpath,$ORIGIN", "-Wl,-z,max-page-size=16384", "-s",
		], { stdio: "inherit" });
		console.log(`[build-android] native files ready for ${abi}`);
	}
}

await buildServer();
if (!process.argv.includes("--server-only")) await buildNative();
