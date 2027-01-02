"use strict";
// `python3` for coding exercises: CPython compiled to WebAssembly (Pyodide).
// lhnode.cc starts this file when it is called as python3. It takes the same
// arguments as Python for what an exercise needs: a file, `-`, `-c` or `-m`.
// The program sees the phone's files only under its own working folder, the
// folder of its script and the temporary folder.
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const inside = (folder, parent) => folder === parent || folder.startsWith(parent + path.sep);

async function main(args) {
	// Flags such as -u, -B and -I change nothing that an exercise can see.
	while (/^-[a-zA-Z]+$/.test(args[0] ?? "") && !/[cm]$/.test(args[0])) {
		if (/V/.test(args[0])) return console.log("Python 3.14.2 (Pyodide)"), 0;
		args.shift();
	}
	if (args[0] === "--version") return console.log("Python 3.14.2 (Pyodide)"), 0;

	const cwd = fs.realpathSync(process.cwd());
	const temporary = fs.realpathSync(os.tmpdir());
	const script = args[0] && !args[0].startsWith("-") ? path.resolve(cwd, args[0]) : undefined;
	const folders = [cwd, temporary];
	if (script) {
		if (!fs.existsSync(script)) return console.error(`python3: can't open file '${script}': No such file`), 2;
		folders.push(path.dirname(fs.realpathSync(script)));
	}
	const packages = path.join(__dirname, "site-packages");

	const { loadPyodide } = require("./pyodide/pyodide.js");
	const python = await loadPyodide({
		indexURL: path.join(__dirname, "pyodide") + path.sep,
		packages: [],
		env: { ...process.env, HOME: cwd, TMPDIR: temporary, PYTHONDONTWRITEBYTECODE: "1", MPLBACKEND: "agg" },
		stdLibURL: path.join(__dirname, "pyodide", "python_stdlib.zip"),
	});
	python.setStdout({ write: (bytes) => writeAll(1, bytes), isatty: false });
	python.setStderr({ write: (bytes) => writeAll(2, bytes), isatty: false });
	python.setStdin({ read: (buffer) => readSome(buffer), isatty: false });

	const mounted = [];
	for (const folder of [packages, ...folders].sort()) {
		if (mounted.some((parent) => inside(folder, parent)) || !fs.existsSync(folder)) continue;
		python.FS.mkdirTree(folder);
		python.FS.mount(python.FS.filesystems.NODEFS, { root: folder }, folder);
		mounted.push(folder);
	}
	python.FS.chdir(cwd);

	python.registerJsModule("_lh_process", {
		run(command, input, folder, environment, seconds) {
			const result = childProcess.spawnSync(command[0], command.slice(1), {
				input, cwd: folder, env: environment, maxBuffer: 1 << 26, timeout: seconds ? Math.ceil(seconds * 1000) : undefined, killSignal: "SIGKILL",
			});
			return {
				missing: result.error?.code === "ENOENT" || result.error?.code === "EACCES",
				expired: result.error?.code === "ETIMEDOUT",
				status: result.signal ? -os.constants.signals[result.signal] : result.status,
				stdout: new Uint8Array(result.stdout ?? []), stderr: new Uint8Array(result.stderr ?? []),
			};
		},
	});
	python.globals.set("_lh_start", python.toPy({ args, script: script ?? null, packages }));
	return python.runPython(fs.readFileSync(path.join(__dirname, "start.py"), "utf8"));
}

function writeAll(descriptor, bytes) {
	for (let at = 0; at < bytes.length; ) {
		try { at += fs.writeSync(descriptor, bytes, at); } catch (error) {
			if (error.code !== "EAGAIN") throw error;
		}
	}
	return bytes.length;
}

function readSome(buffer) {
	for (;;) {
		try { return fs.readSync(0, buffer); } catch (error) {
			if (error.code === "EOF") return 0;
			if (error.code !== "EAGAIN") throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
}

main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
	console.error(error);
	process.exit(1);
});
