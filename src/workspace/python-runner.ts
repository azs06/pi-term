/**
 * What runs a script in the workspace's Python isolate (python.ts). The script's files are copied in at the paths they
 * have in the workspace, since Python opens files without waiting and the workspace answers with a wait; what the script
 * changed goes back after it ends. Runs share the isolate one after another, so each starts from what a new process has.
 */
export const PYTHON_RUNNER = String.raw`
from workers import WorkerEntrypoint
from js import Object
from pyodide.ffi import to_js
import contextlib, io, json, os, runpy, shutil, sys, traceback

PLACES = ("/home/pi", "/tmp")
PIECE = 8 * 1024 * 1024
MODULES = set(sys.modules)
PATH = list(sys.path)
ENVIRON = dict(os.environ)

def data(value):
    return value.to_bytes() if hasattr(value, "to_bytes") else bytes(value)

def asked(reply):
    if not reply.ok:
        raise OSError(reply.error.message)
    return getattr(reply, "value", None)

def walk():
    files, folders = {}, set()
    for place in PLACES:
        for at, names, found in os.walk(place):
            folders.add(at)
            for name in found:
                path = os.path.join(at, name)
                if os.path.islink(path):
                    continue
                info = os.stat(path)
                files[path] = (info.st_size, info.st_mtime_ns)
    return files, folders

def fresh():
    os.chdir("/")
    for place in PLACES:
        shutil.rmtree(place, ignore_errors=True)
        os.makedirs(place, exist_ok=True)
    for name in set(sys.modules) - MODULES:
        file = getattr(sys.modules[name], "__file__", None)
        if file and file.startswith(PLACES):
            del sys.modules[name]
    sys.path[:] = PATH
    os.environ.clear()
    os.environ.update(ENVIRON)

class Output(io.TextIOWrapper):
    """Text, with .buffer for bytes, as a process's own streams have."""
    def __init__(self):
        super().__init__(io.BytesIO(), encoding="utf-8", errors="replace", write_through=True)
    def close(self):
        # A script may close its output; what it wrote is still wanted.
        self.flush()
    def text(self):
        self.flush()
        return self.buffer.getvalue().decode("utf-8", "replace")

class Default(WorkerEntrypoint):
    async def run(self, host, text):
        task = json.loads(text)
        fresh()
        for path in task["folders"]:
            os.makedirs(path, exist_ok=True)
        batch, held = [], 0
        async def load():
            if not batch:
                return
            parts = asked(await host.readMany(to_js([file["blob"] for file in batch])))
            for file, part in zip(batch, parts):
                with open(file["path"], "wb") as out:
                    out.write(data(part))
        for file in task["files"]:
            if file["size"] > PIECE:
                with open(file["path"], "wb") as out:
                    for at in range(0, file["size"], PIECE):
                        out.write(data(asked(await host.read(file["blob"], at, PIECE))))
                continue
            if held + file["size"] > PIECE:
                await load()
                batch, held = [], 0
            batch.append(file)
            held += file["size"]
        await load()
        for file in task["files"]:
            os.utime(file["path"], ns=(file["mtimeMs"] * 1000000,) * 2)
        before, folders = walk()
        code, out, err = self.script(task)
        after, now = walk()
        problems = []
        async def keep(doing, path, call):
            try:
                asked(await call)
            except Exception as error:
                problems.append(f"{doing} {path}: {error}")
        for path in sorted(now - folders):
            await keep("make", path, host.mkdir(path, True))
        for path, info in after.items():
            if before.get(path) == info:
                continue
            with open(path, "rb") as file:
                first = file.read(PIECE)
                await keep("save", path, host.write(path, to_js(first), False))
                while more := file.read(PIECE):
                    await keep("save", path, host.append(path, to_js(more)))
        for path in before:
            if path not in after:
                await keep("delete", path, host.remove(path, False, True))
        for path in sorted(folders - now, reverse=True):
            await keep("delete", path, host.remove(path, True, True))
        if problems:
            err += "".join(f"python3: could not {problem}\n" for problem in problems)
            code = code or 1
        return json.dumps({"exitCode": code, "stdout": out, "stderr": err})

    def script(self, task):
        out, err = Output(), Output()
        args = task["args"]
        os.environ.update(task["env"])
        os.chdir(task["cwd"])
        streams = sys.stdin
        sys.stdin = io.TextIOWrapper(io.BytesIO(task["stdin"].encode()), encoding="utf-8")
        sys.dont_write_bytecode = True
        code = 0
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                if args[0] == "-m":
                    sys.argv = args[1:]
                    sys.path.insert(0, task["cwd"])
                    runpy.run_module(args[1], run_name="__main__", alter_sys=True)
                else:
                    if args[0] == "-c":
                        name, source, sys.argv, folder = "<string>", args[1], ["-c", *args[2:]], task["cwd"]
                    elif args[0] == "-":
                        name, source, sys.argv, folder = "<stdin>", sys.stdin.read(), args, task["cwd"]
                    else:
                        name, sys.argv = args[0], args
                        folder = os.path.dirname(os.path.abspath(name))
                        with open(name, "rb") as file:
                            source = file.read()
                    sys.path.insert(0, folder)
                    exec(compile(source, name, "exec"), {"__name__": "__main__", "__file__": name, "__builtins__": __builtins__})
            except SystemExit as end:
                if isinstance(end.code, str) or not isinstance(end.code, (int, type(None))):
                    print(end.code, file=sys.stderr)
                    code = 1
                else:
                    code = (end.code or 0) & 255
            except BaseException as error:
                code = 1
                # Without this file's own frames, as a process would show it.
                frames = error.__traceback__
                while frames is not None and frames.tb_frame.f_code.co_filename == __file__:
                    frames = frames.tb_next
                traceback.print_exception(type(error), error, frames)
        sys.stdin = streams
        return code, out.text(), err.text()
`;
