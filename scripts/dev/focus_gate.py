#!/usr/bin/env python3
import argparse, base64, json, os, re, signal, socket, struct, subprocess, sys, time, urllib.request

HOME = os.path.expanduser("~")
REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OCU = os.environ.get("OCU_BIN", "/Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse")
WATCH = os.path.join(REPO, ".build/dev/focus-watch")
CACHE = os.path.join(HOME, "Library/Caches/open-computer-use")
PROFILE = os.path.join(CACHE, "chrome-test-profile")
FIXTURE = os.path.join(REPO, "scripts/dev/fixtures/gate.html")
PAGE = "file://" + os.path.join(CACHE, "gate.html")
PROFILE_FLAG = "--user-data-dir=" + PROFILE
DEVTOOLS_PORT = 9333
HOST_APP = os.path.join(REPO, ".build/dev/GateHost.app")


def host_pids():
    return [int(p) for p in sh(["pgrep", "-f", HOST_APP + "/Contents/MacOS/GateHost"]).stdout.split()]


def launch_host():
    p = sh(["open", "-g", "-j", "-n", HOST_APP, "--args", PAGE])
    if p.returncode != 0:
        raise SystemExit("open GateHost failed: " + p.stderr)
    deadline = time.time() + 10
    while not host_pids() and time.time() < deadline:
        time.sleep(0.1)
    time.sleep(1.5)


def log(msg):
    print(f"[focus-gate] {msg}", flush=True)


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def chrome_pids():
    out = sh(["pgrep", "-f", PROFILE_FLAG]).stdout.split()
    pids = []
    for p in out:
        cmd = sh(["ps", "-o", "command=", "-p", p]).stdout
        if "/Contents/MacOS/Google Chrome " in cmd and "--type=" not in cmd:
            pids.append(int(p))
    return pids


def idle_seconds():
    out = sh(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4"]).stdout
    m = re.search(r'"HIDIdleTime" = (\d+)', out)
    return int(m.group(1)) // 1_000_000_000 if m else 0


def stage_fixture():
    os.makedirs(CACHE, exist_ok=True)
    with open(FIXTURE, "rb") as src, open(os.path.join(CACHE, "gate.html"), "wb") as dst:
        dst.write(src.read())


def ocu(calls, timeout=120):
    env = dict(os.environ, OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_ENABLED="true")
    t = time.time()
    p = sh([OCU, "call", "--calls", json.dumps(calls)], env=env, timeout=timeout)
    wall = int((time.time() - t) * 1000)
    try:
        out = json.loads(p.stdout)
    except Exception:
        raise SystemExit(f"ocu call failed rc={p.returncode}: {p.stdout[:500]} {p.stderr[:500]}")
    return out, wall


def texts(entry):
    return "\n".join(c.get("text", "") for c in entry["result"].get("content", []) if c.get("type") == "text")


class CDP:
    def __init__(self, ws_url):
        m = re.match(r"ws://([^/:]+):(\d+)(/.*)", ws_url)
        host, port, path = m.group(1), int(m.group(2)), m.group(3)
        self.s = socket.create_connection((host, port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            resp += self.s.recv(4096)
        assert b" 101 " in resp.split(b"\r\n")[0], resp[:200]
        self.buf = resp.split(b"\r\n\r\n", 1)[1]
        self.next_id = 0

    def _send(self, text):
        data = text.encode()
        header = bytearray([0x81])
        n = len(data)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126); header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127); header += struct.pack(">Q", n)
        mask = os.urandom(4)
        self.s.sendall(bytes(header) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise EOFError
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _recv(self):
        b1, b2 = self._read(2)
        n = b2 & 0x7F
        if n == 126:
            n = struct.unpack(">H", self._read(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", self._read(8))[0]
        return self._read(n).decode("utf-8", "replace")

    def call(self, method, **params):
        self.next_id += 1
        self._send(json.dumps({"id": self.next_id, "method": method, "params": params}))
        while True:
            msg = json.loads(self._recv())
            if msg.get("id") == self.next_id:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})


def devtools_version(timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            return json.load(urllib.request.urlopen(f"http://127.0.0.1:{DEVTOOLS_PORT}/json/version", timeout=1))
        except Exception:
            time.sleep(0.2)
    raise SystemExit("DevTools endpoint did not come up")


def launch_hidden_chrome():
    os.makedirs(PROFILE, exist_ok=True)
    p = sh(["open", "-g", "-j", "-n", "-a", "Google Chrome", "--args", PROFILE_FLAG, "--no-first-run",
            "--no-default-browser-check", "--no-startup-window", f"--remote-debugging-port={DEVTOOLS_PORT}",
            "--disable-features=DialMediaRouteProvider", "--silent-debugger-extension-api"])
    if p.returncode != 0:
        raise SystemExit("open failed: " + p.stderr)
    version = devtools_version()
    cdp = CDP(version["webSocketDebuggerUrl"])
    target = cdp.call("Target.createTarget", url=PAGE, newWindow=True, background=True)
    log(f"created background target {target.get('targetId', '?')[:8]}")
    time.sleep(1.0)
    return cdp


class GateError(Exception):
    pass


class MCP:

    def __init__(self):
        env = dict(os.environ, OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_ENABLED="true")
        self.p = subprocess.Popen([OCU, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env, bufsize=1)
        self.next_id = 0
        self.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "focus-gate", "version": "1"}})
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")

    def request(self, method, params):
        self.next_id += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}) + "\n")
        self.p.stdin.flush()
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise GateError("ocu mcp exited")
            msg = json.loads(line)
            if msg.get("id") == self.next_id:
                if "error" in msg:
                    raise GateError(f"{method}: {msg['error']}")
                return msg["result"]

    def call(self, tool, arguments):
        t = time.time()
        result = self.request("tools/call", {"name": tool, "arguments": arguments})
        ms = int((time.time() - t) * 1000)
        text = "\n".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")
        return text, bool(result.get("isError")), ms

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(timeout=15)
        except Exception:
            self.p.kill()


class CuaMCP:

    def __init__(self, app):
        env = dict(os.environ, OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_ENABLED="true")
        self.p = subprocess.Popen([os.environ.get("CUA_MCP", os.path.expanduser("~/.local/bin/cua-mcp"))], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env, bufsize=1)
        self.next_id = 0
        self.app = app
        self.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "focus-gate", "version": "1"}})
        self.run(f"var app = await cua.getApp({json.dumps(app)}, {{ initialState: false }}); 'bound'")

    request = MCP.request

    def run(self, code):
        result = self.request("tools/call", {"name": "cua", "arguments": {"code": code, "timeout_ms": 60000}})
        text = "\n".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")
        return text, bool(result.get("isError"))

    def call(self, tool, arguments):
        a = {k: v for k, v in arguments.items() if k != "app"}
        if tool == "get_app_state":
            opts = {"full": True, "emit": False, "screenshot": bool(a.get("include_screenshot"))}
            if a.get("window_placement"):
                opts["windowPlacement"] = a["window_placement"]
            if a.get("text_limit"):
                opts["textLimit"] = a["text_limit"]
            code = f"var __t = Date.now(); var __s = await app.getAXState({json.dumps(opts)}); var __ms = Date.now() - __t;"
        else:
            i = int(a["element_index"]) if "element_index" in a else None
            act = {
                "type_text": lambda: f"await app.typeText({json.dumps(a['text'])}, {{ element: {i} }});",
                "set_value": lambda: f"await app.setValue({i}, {json.dumps(a['value'])});",
                "click": lambda: f"await app.click({i});",
            }[tool]()
            code = f"var __t = Date.now(); {act} var __ms = Date.now() - __t; var __s = await app.getAXState({{ full: true, emit: false }});"
        code += " nodeRepl.write('MS ' + __ms + String.fromCharCode(10) + __s)"
        t = time.time()
        text, is_error = self.run(code)
        total = int((time.time() - t) * 1000)
        m = re.match(r"MS (\d+)\n", text)
        ms = int(m.group(1)) if m else total
        return (text[m.end():] if m else text), is_error, ms

    def close(self):
        MCP.close(self)


def find_indices(tree):
    want = {
        "name": r"^\s*(\d+) text field .*\bName\b",
        "notes": r"^\s*(\d+) text entry area .*\bNotes\b",
        "agree": r"^\s*(\d+) checkbox .*I agree",
        "rich": r"^\s*(\d+) text entry area .*Rich editor",
        "submit": r"^\s*(\d+) button Submit test",
        "far": r"^\s*(\d+) button Far button",
    }
    found = {}
    for key, pattern in want.items():
        m = re.search(pattern, tree, re.M)
        if m:
            found[key] = int(m.group(1))
    missing = sorted(set(want) - set(found))
    return found, missing


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", choices=["host", "chrome"], default="host",
                    help="host: GateHost (WebKit, never visible, no idle needed); chrome: throwaway Chrome")
    ap.add_argument("--launch", action="store_true", help="chrome: launch the throwaway Chrome (needs idle)")
    ap.add_argument("--min-idle", type=int, default=600)
    ap.add_argument("--keep-chrome", action="store_true")
    ap.add_argument("--bench", type=int, default=0, help="after the gate, time N extra type_text calls and 3 restore/park cycles")
    ap.add_argument("--via", choices=["ocu", "cua"], default="ocu", help="drive OCU directly or through the unified cua server")
    ap.add_argument("--out", default=os.path.join(CACHE, "gate", time.strftime("%Y%m%d-%H%M%S")))
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    stage_fixture()
    failures, evidence = [], {"out": args.out}

    pids = chrome_pids() if args.target == "chrome" else []
    if args.target == "chrome" and not pids:
        if not args.launch:
            log("SKIP: no throwaway Chrome running and --launch not given")
            return 3
        idle = idle_seconds()
        if idle < args.min_idle:
            log(f"SKIP: user active (idle {idle}s < {args.min_idle}s); not launching")
            return 4
    watch_log = os.path.join(args.out, "focus-watch.log")
    watcher = subprocess.Popen([WATCH, "900"], stdout=open(watch_log, "w"), stderr=subprocess.STDOUT)
    time.sleep(0.3)
    launched = False
    try:
        if args.target == "host":
            for stale in host_pids():
                os.kill(stale, signal.SIGTERM)
            launch_host()
            launched = True
            pids = host_pids()
            for p in pids:
                visible = sh([WATCH, "--windows", str(p)]).stdout.strip()
                evidence["onscreen_after_launch"] = visible
                if visible:
                    failures.append("GateHost window visible after launch: " + visible.replace("\n", "; "))
        elif not pids:
            launch_hidden_chrome()
            launched = True
            pids = chrome_pids()
            for p in pids:
                visible = sh([WATCH, "--windows", str(p)]).stdout.strip()
                evidence["onscreen_after_launch"] = visible
                if visible:
                    failures.append("throwaway Chrome window visible after hidden launch: " + visible.replace("\n", "; "))
        if len(pids) != 1:
            raise SystemExit(f"expected one {args.target} process, found {pids}")
        pid = pids[0]
        app = f"pid:{pid}"
        evidence["target"] = args.target
        evidence["pid"] = pid

        if failures:
            raise SystemExit("aborting before OCU: " + "; ".join(failures))
        mcp = CuaMCP(app) if args.via == "cua" else MCP()
        evidence["via"] = args.via
        steps = []

        def step(tool, **kw):
            text, is_error, ms = mcp.call(tool, dict(app=app, **kw))
            steps.append({"tool": tool, "args": kw, "ms": ms, "error": is_error, "text": text})
            for note in re.findall(r"focus (?:guard reverted|warning)[^\n]*", text):
                failures.append(f"{tool}: {note}")
            if is_error:
                raise GateError(f"{tool} {kw} error: {text[:300]}")
            return text

        try:
            tree = step("get_app_state", window_placement="agent_display", include_screenshot=False)
            for _ in range(20):
                if not find_indices(tree)[1]:
                    break
                time.sleep(0.5)
                tree = step("get_app_state", include_screenshot=False)
            m = re.search(r"window_id=(\d+)", tree)
            evidence["window_id"] = int(m.group(1)) if m else None

            def index(key, tree):
                found, missing = find_indices(tree)
                if missing and key in missing:
                    raise GateError(f"tree lacks {key}")
                return str(found[key])

            if args.target == "chrome":
                tree = step("set_value", element_index=index("name", tree), value="Gate Tester")
            else:
                tree = step("type_text", element_index=index("name", tree), text="Gate Tester")
            tree = step("type_text", element_index=index("notes", tree), text="typed by ocu")
            tree = step("type_text", element_index=index("rich", tree), text="rich ok")
            tree = step("click", element_index=index("agree", tree))
            tree = step("click", element_index=index("submit", tree))
            if "Submitted: Gate Tester / Free / agree=true" not in tree:
                failures.append("submit result missing: " + (re.findall(r"(?:Submitted|Not submitted)[^\n]*", tree) or ["?"])[0])
            tree = step("click", element_index=index("far", tree))
            final = step("get_app_state", include_screenshot=True, text_limit="max")
            if "Far button pressed" not in final:
                failures.append("far button result missing")
            if not re.search(r"text entry area[^\n]*Notes[^\n]*typed by ocu", final):
                failures.append("notes textarea does not hold the typed text")
            if "rich ok" not in final:
                failures.append("rich editor does not hold the typed text")
            log_lines = re.findall(r"\d\d:\d\d:\d\d\.\d+ [a-z]+ on \w+ trusted=\w+ docFocus=\w+", final)
            evidence["event_log"] = log_lines
            for needed in ["input on name", "input on notes", "input on rich", "click on agree", "click on go", "click on far"]:
                if not any(needed in l for l in log_lines):
                    failures.append(f"event log lacks '{needed}'")
            focused = [l for l in log_lines if "docFocus=true" in l and not re.search(r" (?:focus|keydown|input) on (?:name|notes|rich) ", l)]
            if focused:
                failures.append("page saw document focus outside typing: " + "; ".join(focused))
            evidence["typing_doc_focus"] = sum("docFocus=true" in l for l in log_lines)
            if any("trusted=false" in l for l in log_lines):
                evidence["untrusted_events"] = [l for l in log_lines if "trusted=false" in l]
            if args.bench:
                bench = {"type_text": [], "restore": [], "park": []}
                for k in range(args.bench):
                    final = step("type_text", element_index=index("notes", final), text=f" b{k}")
                    bench["type_text"].append(steps[-1]["ms"])
                for _ in range(3):
                    step("get_app_state", window_placement="restore", include_screenshot=False)
                    bench["restore"].append(steps[-1]["ms"])
                    final = step("get_app_state", window_placement="agent_display", include_screenshot=False)
                    bench["park"].append(steps[-1]["ms"])
                evidence["bench"] = bench
        except GateError as error:
            failures.append(str(error))
        finally:
            try:
                step("get_app_state", window_placement="restore", include_screenshot=False)
            except Exception as error:
                failures.append(f"restore: {error}")
            mcp.close()
            json.dump(steps, open(os.path.join(args.out, "steps.json"), "w"), indent=1)
            evidence["latency_ms"] = [(st["tool"], st["ms"]) for st in steps]
        if launched:
            visible = sh([WATCH, "--windows", str(pid)]).stdout.strip()
            if visible:
                failures.append("target window on the user's screen after restore: " + visible.replace("\n", "; "))
    finally:
        if launched and not args.keep_chrome:
            alive = host_pids if args.target == "host" else chrome_pids
            for p in alive():
                os.kill(p, signal.SIGTERM)
            deadline = time.time() + 10
            while alive() and time.time() < deadline:
                time.sleep(0.2)
        time.sleep(0.5)
        watcher.terminate()
        watcher.wait()

    lines = [l.strip() for l in open(watch_log) if l.strip()]
    evidence["focus_watch"] = lines
    fronts = [re.search(r"front=(\S+)", l).group(1) for l in lines]
    displays = [re.search(r"displays=(-?\d+)", l).group(1) for l in lines]
    ours = re.compile(r"dev\.ocu\.|com\.google\.Chrome|opencomputeruse|com\.apple\.(UserNotificationCenter|SecurityAgent|finder|coreservices)", re.I)
    changed = list(dict.fromkeys(fronts))
    if len(changed) > 1:
        culprits = [f for f in changed[1:] if ours.search(f) or (evidence.get("pid") and f"({evidence['pid']})" in f)]
        if culprits:
            failures.append("front app changed to " + ", ".join(culprits) + " (" + " -> ".join(changed) + ")")
        else:
            evidence["user_front_switches"] = changed
    final_state = ""
    deadline = time.time() + 8
    while time.time() < deadline:
        final_state = sh([WATCH, "--once"]).stdout.strip()
        if displays and f"displays={displays[0]}" in final_state:
            break
        time.sleep(0.5)
    evidence["final_state"] = final_state
    if displays and re.search(r"displays=(\d+)", final_state).group(1) != displays[0]:
        failures.append(f"display count did not return to {displays[0]}: {final_state}")
    if launched and not args.keep_chrome and (host_pids() if args.target == "host" else chrome_pids()):
        failures.append(f"{args.target} still running")
    evidence["failures"] = failures
    json.dump(evidence, open(os.path.join(args.out, "evidence.json"), "w"), indent=1)
    for f in failures:
        log("FAIL " + f)
    log(("PASS" if not failures else "FAILED") + f" evidence: {args.out}/evidence.json")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
