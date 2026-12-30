/**
 * What runs a script in the workspace's Python isolate (python.ts). The script's files are copied in at the paths they
 * have in the workspace, since Python opens files without waiting and the workspace answers with a wait; what the script
 * changed is sent after it ends, and kept there all together. Runs share the isolate one after another, so each starts
 * from what a new process has, as far as that can be put back.
 */
export const PYTHON_RUNNER = String.raw`
from workers import WorkerEntrypoint
from pyodide.ffi import to_js
import atexit, builtins, contextlib, errno, hashlib, importlib, io, json, logging, os, random, runpy, shutil, sys, traceback

PLACES = ("/home/pi", "/tmp")
PIECE = 8 * 1024 * 1024
MOST_OUTPUT = 8 * 1024 * 1024
MODULES = set(sys.modules)
BUILTINS = dict(vars(builtins))
PATH = list(sys.path)
ENVIRON = dict(os.environ)
# The run going on, for the audit hook, which can't be taken off again.
RUN = {"on": False, "left": set(), "short": set(), "listed": False}

def inside(path):
    return any(path == place or path.startswith(place + "/") for place in PLACES)

def refuse(path):
    if path in RUN["left"]:
        raise OSError(errno.EFBIG, "not given to this script, as its folder holds too much: write the file's whole name in the script (up to 32 MB in all), or use the sandbox", path)

def audit(event, args):
    if not RUN["on"] or event not in ("open", "os.listdir", "os.scandir", "os.mkdir", "os.rename"):
        return
    raw = "." if args[0] is None else args[0]
    if isinstance(raw, int):
        return
    raw = os.fsdecode(raw)
    # Relative to an open folder, a name says nothing of where it is (shutil.rmtree works that way), and os.open
    # doesn't say that it is: such names pass, and what can't be replaced is still kept in the workspace.
    if event == "open" and args[1] is None and not os.path.isabs(raw):
        return
    if event == "os.mkdir" and args[2] != -1:
        return
    path = os.path.realpath(raw)
    if event == "os.rename":
        if args[2] == -1 and args[3] == -1:
            refuse(path)
            refuse(os.path.realpath(os.fsdecode(args[1])))
        return
    writes = event == "os.mkdir"
    if event == "open":
        refuse(path)
        mode, flags = args[1], args[2]
        writes = any(letter in mode for letter in "wax+") if isinstance(mode, str) else bool((flags or 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC))
    elif event != "os.mkdir" and path in RUN["short"]:
        RUN["listed"] = True
    if writes and not inside(path) and not path.startswith("/dev/"):
        raise PermissionError(errno.EACCES, "only the home folder and /tmp can be written", path)

sys.addaudithook(audit)

def data(value):
    return value.to_bytes() if hasattr(value, "to_bytes") else bytes(value)

def asked(reply):
    if not reply.ok:
        raise OSError(reply.error.message)
    return getattr(reply, "value", None)

def digest(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "blake2b").digest()

def walk():
    """What is there: files by content (a rewrite can keep both size and time), folders, and links by target."""
    files, folders, links = {}, set(), {}
    for place in PLACES:
        for at, names, found in os.walk(place):
            folders.add(at)
            for name in names + found:
                path = os.path.join(at, name)
                if os.path.islink(path):
                    links[path] = os.readlink(path)
                elif name in found:
                    files[path] = digest(path)
    return files, folders, links

def fresh():
    os.chdir("/")
    for place in PLACES:
        shutil.rmtree(place, ignore_errors=True)
        os.makedirs(place, exist_ok=True)
    for name in set(sys.modules) - MODULES:
        module = sys.modules[name]
        # A folder without __init__.py is a module with a path and no file.
        if any(isinstance(at, str) and inside(at) for at in [getattr(module, "__file__", None), *getattr(module, "__path__", [])]):
            del sys.modules[name]
    importlib.invalidate_caches()
    sys.path[:] = PATH
    sys.path_importer_cache.clear()
    for name in set(vars(builtins)) - set(BUILTINS):
        delattr(builtins, name)
    vars(builtins).update(BUILTINS)
    atexit._clear()
    os.environ.clear()
    os.environ.update(ENVIRON)
    logging.root.handlers.clear()
    logging.root.setLevel(logging.WARNING)
    random.seed()

class Output(io.TextIOWrapper):
    """Text, with .buffer for bytes, as a process's own streams have."""
    def __init__(self):
        super().__init__(io.BytesIO(), encoding="utf-8", errors="replace", write_through=True)
    def close(self):
        # A script may close its output; what it wrote is still wanted.
        self.flush()
    def text(self):
        self.flush()
        whole = self.buffer.getvalue()
        return whole[:MOST_OUTPUT].decode("utf-8", "replace") + ("\n(output past 8 MB left out)\n" if len(whole) > MOST_OUTPUT else "")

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
        for link in task["links"]:
            os.symlink(link["target"], link["path"])
        files, folders, links = walk()
        code, out, err = self.script(task)
        now_files, now_folders, now_links = walk()
        if task["left"] and (RUN["listed"] or code != 0):
            left = task["left"]
            err += f"python3: {len(left)} file{' was' if len(left) == 1 else 's were'} not given to this script, as its folder holds too much ({', '.join(left[:3])}{', …' if len(left) > 3 else ''}): name a file in the script to include it, or use the sandbox\n"
        elif task["cut"] and (RUN["listed"] or code != 0):
            err += "python3: this folder holds more files than a script is given here: start it in a smaller one, or use the sandbox\n"
        sent, changed = 0, []
        for path, content in now_files.items():
            if files.get(path) == content:
                continue
            pieces = []
            with open(path, "rb") as file:
                while piece := file.read(PIECE):
                    asked(await host.put(sent, to_js(piece)))
                    pieces.append(sent)
                    sent += 1
            changed.append({"path": path, "pieces": pieces})
        return json.dumps({
            "exitCode": code, "stdout": out, "stderr": err,
            "gone": [*(path for path in files if path not in now_files), *(path for path in folders if path not in now_folders), *(path for path, target in links.items() if now_links.get(path) != target)],
            "made": list(now_folders - folders),
            "files": changed,
            "links": [{"path": path, "target": target} for path, target in now_links.items() if links.get(path) != target],
        })

    def script(self, task):
        out, err = Output(), Output()
        args = task["args"]
        os.environ.update(task["env"])
        os.chdir(task["cwd"])
        streams = sys.stdin
        sys.stdin = io.TextIOWrapper(io.BytesIO(task["stdin"].encode()), encoding="utf-8")
        sys.dont_write_bytecode = True
        code = 0
        RUN.update(on=True, left=set(task["left"]), listed=False)
        # A folder's listing is short if anything below it was left out; which, past what was looked at, nobody knows.
        RUN["short"] = {task["cwd"], *(folder for folder in task["folders"])} if task["cut"] else {os.path.dirname(path) for path in task["left"]}
        def shown(error):
            # Without this file's own frames, as a process would show it.
            frames = error.__traceback__
            while frames is not None and frames.tb_frame.f_code.co_filename == __file__:
                frames = frames.tb_next
            traceback.print_exception(type(error), error, frames)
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
                        folder = os.path.dirname(os.path.realpath(name))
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
                shown(error)
            try:
                atexit._run_exitfuncs()
            except BaseException as error:
                shown(error)
        RUN["on"] = False
        sys.stdin = streams
        return code, out.text(), err.text()
`;
