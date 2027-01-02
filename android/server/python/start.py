"""Runs the exercise's program inside Pyodide the way `python3` would."""
import atexit
import builtins
import os
import runpy
import sys
import traceback
import types


def _install_subprocess():
    """WebAssembly cannot start processes, so ask Node.js to, and wait for it."""
    import io
    import subprocess

    import _lh_process
    from pyodide.ffi import to_js

    def data(value):
        if value is None:
            return None
        return value.encode() if isinstance(value, str) else bytes(value)

    unfinished = []

    @atexit.register
    def finish():
        for process in list(unfinished):
            process.wait()

    class Popen:
        def __init__(self, args, bufsize=-1, executable=None, stdin=None, stdout=None, stderr=None,
                     preexec_fn=None, close_fds=True, shell=False, cwd=None, env=None,
                     universal_newlines=None, startupinfo=None, creationflags=0, restore_signals=True,
                     start_new_session=False, pass_fds=(), *, text=None, encoding=None, errors=None, **_):
            if isinstance(args, (str, bytes, os.PathLike)):
                args = [args]
            command = [os.fsdecode(part) for part in args]
            if shell:
                command = ["/system/bin/sh" if os.path.exists("/system/bin/sh") else "/bin/sh", "-c", *command]
            self.args = args
            self.returncode = None
            self.pid = -1
            self._command = command
            self._where = os.fspath(cwd) if cwd else os.getcwd()
            self._environment = dict(os.environ if env is None else env)
            self._text = bool(text or universal_newlines or encoding or errors)
            self._encoding = encoding or "utf-8"
            self._errors = errors or "strict"
            self._targets = (stdout, stderr)
            self._results = None
            self._source = None if stdin in (None, subprocess.PIPE, subprocess.DEVNULL) else stdin
            self.stdin = None
            if stdin == subprocess.PIPE:
                self.stdin = io.BytesIO()
                self.stdin.close = lambda: None
                if self._text:
                    self.stdin = io.TextIOWrapper(self.stdin, encoding=self._encoding, write_through=True)
                    self.stdin.close = lambda: None
            self._streams = None
            unfinished.append(self)

        # The program runs when its result is first needed: the caller may
        # still write its input, or give a time limit.
        stdout = property(lambda self: self._stream(0))
        stderr = property(lambda self: self._stream(1))

        def _stream(self, index):
            if self._targets[index] != subprocess.PIPE:
                return None
            self._finish(None)
            if self._streams is None:
                self._streams = [None if part is None else (io.StringIO if self._text else io.BytesIO)(part) for part in self._results]
            return self._streams[index]

        def _finish(self, timeout, extra=b""):
            if self._results is not None:
                return
            if self in unfinished:
                unfinished.remove(self)
            given = b""
            if self.stdin is not None:
                given = (self.stdin.buffer if self._text else self.stdin).getvalue()
            elif self._source is not None:
                given = data(self._source.read())
            outcome = _lh_process.run(to_js(self._command), to_js(given + extra), self._where,
                                      to_js(self._environment, dict_converter=_object), timeout)
            if outcome.missing:
                raise FileNotFoundError(2, "No such file or directory", self._command[0])
            if outcome.expired:
                self.returncode = -9
                self._results = (b"", b"")
                raise subprocess.TimeoutExpired(self.args, timeout)
            self.returncode = outcome.status
            out, err = outcome.stdout.to_bytes(), outcome.stderr.to_bytes()
            if self._targets[1] == subprocess.STDOUT:
                out, err = out + err, b""
            self._results = (self._deliver(out, self._targets[0], sys.stdout), self._deliver(err, self._targets[1], sys.stderr))

        def _deliver(self, content, target, ours):
            if target == subprocess.PIPE:
                if not self._text:
                    return content
                return content.decode(self._encoding, self._errors).replace("\r\n", "\n")
            if target is None:
                ours.flush()
                ours.buffer.write(content)
                ours.flush()
            elif target not in (subprocess.DEVNULL, subprocess.STDOUT):
                if isinstance(target, int):
                    os.write(target, content)
                else:
                    target.flush()
                    getattr(target, "buffer", target).write(content)
                    target.flush()
            return None

        def communicate(self, input=None, timeout=None):
            self._finish(timeout, b"" if input is None else input.encode(self._encoding) if isinstance(input, str) else bytes(input))
            return self._results

        def wait(self, timeout=None):
            self._finish(timeout)
            return self.returncode

        def poll(self):
            return self.wait()

        def kill(self):
            self._results = self._results or (b"", b"")

        terminate = kill

        def send_signal(self, _signal):
            self.kill()

        def __enter__(self):
            return self

        def __exit__(self, *_):
            self._finish(None)

    subprocess.Popen = Popen
    os.system = lambda command: subprocess.call(command, shell=True)


def _run():
    args = _start["args"]
    sys.executable = "python3"
    sys.dont_write_bytecode = True
    sys.path.append(_start["packages"])
    _install_subprocess()
    module = types.ModuleType("__main__")
    sys.modules["__main__"] = module
    main = module.__dict__
    main["__builtins__"] = builtins
    if _start["script"]:
        sys.argv = list(args)
        sys.path.insert(0, os.path.dirname(_start["script"]))
        with open(_start["script"], "rb") as file:
            source = file.read()
        main["__file__"] = _start["script"]
        exec(compile(source, _start["script"], "exec"), main)
    elif args and args[0].endswith("m"):
        sys.argv = list(args[1:])
        sys.path.insert(0, os.getcwd())
        runpy.run_module(args[1], run_name="__main__", alter_sys=True)
    else:
        sys.path.insert(0, "")
        command = bool(args) and args[0].endswith("c")
        sys.argv = ["-c", *args[2:]] if command else ["-", *args[1:]] if args else [""]
        source = args[1] if command else sys.stdin.buffer.read()
        exec(compile(source, "<string>" if command else "<stdin>", "exec"), main)


def _main():
    code = 0
    try:
        _run()
    except SystemExit as leave:
        if leave.code is None:
            code = 0
        elif isinstance(leave.code, int):
            code = leave.code & 0xFF
        else:
            print(leave.code, file=sys.stderr)
            code = 1
    except BaseException as problem:
        # Leave out the lines of this file.
        frames = problem.__traceback__
        while frames and frames.tb_frame.f_code.co_filename in (_main.__code__.co_filename, runpy.__file__):
            frames = frames.tb_next
        traceback.print_exception(type(problem), problem, frames)
        code = 1
    atexit._run_exitfuncs()
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            code = code or 120
    return code


from js import Object

_object = Object.fromEntries
_start = globals().pop("_lh_start")
_main()
