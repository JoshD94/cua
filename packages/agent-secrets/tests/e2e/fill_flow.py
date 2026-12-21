#!/usr/bin/env python3

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, PKG)

from agent_secrets import targets, totp
from agent_secrets.broker import Broker, Refused

PORT = int(os.environ.get("FILL_E2E_PORT", "18300"))
BROWSER = os.environ.get("FILL_E2E_BROWSER", "/Applications/Brave Browser.app")
REPORTS = {}
RESULTS = []

LOGIN = """<!doctype html><title>e2e login</title>
<form onsubmit="return false">
<label>Email <input id=u name=username autocomplete=username></label>
<label>Password <input id=p type=password name=password autocomplete=current-password></label>
<label>Code <input id=o name=otp autocomplete=one-time-code></label>
</form>
<iframe src="http://localhost:%d/frame" width=400 height=120 title="other origin"></iframe>
<script>
for (const id of ["u","p","o"]) {
  const el = document.getElementById(id);
  for (const ev of ["input","change"]) el.addEventListener(ev, () =>
    fetch("/report", {method: "POST", body: JSON.stringify({id, value: el.value})}));
}
</script>""" % PORT
FRAME = """<!doctype html><title>frame</title><label>Frame password <input id=fp type=password></label>
<script>document.getElementById("fp").addEventListener("input", e =>
  fetch("/report", {method: "POST", body: JSON.stringify({id: "fp", value: e.target.value})}));</script>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = (FRAME if self.path.startswith("/frame") else LOGIN).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        REPORTS[data.get("id")] = data.get("value")
        self.send_response(204)
        self.end_headers()


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print("%s %s%s" % ("PASS" if ok else "FAIL", name, (" (%s)" % detail) if detail else ""), flush=True)


def wait_for(fn, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.5)
    return None


def main():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    profile = tempfile.mkdtemp(prefix="agent-secrets-e2e-brave-")
    broker = Broker()
    item_id = proc = None
    try:
        tsecret = __import__("base64").b32encode(os.urandom(20)).decode().rstrip("=")
        password = "fake-" + __import__("secrets").token_urlsafe(18)
        item_id = broker.vault.create_login_item("agent-test", "agent-test-user", password,
                                                 ["http://127.0.0.1:%d" % PORT], totp=tsecret)
        subprocess.run(["/usr/bin/open", "-g", "-n", "-a", BROWSER, "--args", "--user-data-dir=" + profile,
                        "--no-first-run", "--no-default-browser-check", "--disable-sync", "--window-size=900,700",
                        "http://127.0.0.1:%d/login" % PORT], check=True)

        def main_pid():
            out = subprocess.run(["/usr/bin/pgrep", "-f", "user-data-dir=" + profile], capture_output=True,
                                 text=True).stdout.split()
            for pid in out:
                cmd = subprocess.run(["/bin/ps", "-o", "command=", "-p", pid], capture_output=True, text=True).stdout
                if "--type=" not in cmd:
                    return int(pid)
            return None
        proc = wait_for(main_pid, 20)
        if not proc:
            check("isolated Brave started", False)
            return 1
        app = "pid:%d" % proc
        eng = targets.backend(broker.cfg)

        def ids():
            try:
                text = eng._call("get_app_state", {"app": app, "full": True, "max_elements": 3000}).get("text", "")
            except targets.TargetError:
                return None
            _, nodes = targets.parse_tree(text)
            fields = [(n["id"], n["kind"], targets.locate(nodes, n["id"])[1]) for n in nodes
                      if n["kind"] in ("text", "secure")]
            web = [f for f in fields if f[2]]
            return (web, text) if len(web) >= 4 else None

        got = wait_for(ids, 40)
        check("isolated Brave shows the login page and iframe fields", got)
        if not got:
            return 1
        web, _ = got
        main_fields = [f for f in web if f[2].startswith("127.0.0.1")]
        frame_fields = [f for f in web if f[2].startswith("localhost")]
        user = next(f[0] for f in main_fields if f[1] == "text")
        pw = next(f[0] for f in main_fields if f[1] == "secure")
        otp = [f[0] for f in main_fields if f[1] == "text"][1]
        fpw = next(f[0] for f in frame_fields if f[1] == "secure")

        check("fill username -> 'filled'", broker.fill("username", app, user) == "filled")
        check("page received the username", wait_for(lambda: REPORTS.get("u") == "agent-test-user", 10))
        check("fill password -> 'filled'", broker.fill("password", app, pw) == "filled")
        check("page received the password", wait_for(lambda: REPORTS.get("p") == password, 10))
        check("get_totp -> 'filled'", broker.fill("totp", app, otp) == "filled")
        check("page received the current TOTP", wait_for(
            lambda: REPORTS.get("o") in (totp.code(tsecret), totp.code(tsecret, at=time.time() - 30)), 10))

        try:
            broker.fill("password", app, fpw, item="agent-test")
            check("password into cross-origin iframe refused", False)
        except Refused as e:
            check("password into cross-origin iframe refused", "phishing guard" in str(e), str(e))
        check("iframe never received a value", "fp" not in REPORTS)
        try:
            broker.fill("password", app, user)
            check("password into plain text field refused", False)
        except Refused as e:
            check("password into plain text field refused", "masked" in str(e), str(e))

        text = eng._call("get_app_state", {"app": app, "full": True, "max_elements": 3000}).get("text", "")
        check("accessibility tree after fill does not contain the password", password not in text)
        return 0 if all(RESULTS) else 1
    finally:
        if proc:
            os.kill(proc, 15)
            if wait_for(lambda: subprocess.run(["/bin/kill", "-0", str(proc)], capture_output=True).returncode != 0, 10) is None:
                os.kill(proc, 9)
        shutil.rmtree(profile, ignore_errors=True)
        if item_id:
            broker.vault.delete_item(item_id)
            check("dummy item deleted", not any(i["id"] == item_id for i in broker.vault.items(refresh=True)))
        srv.shutdown()
        print("SUMMARY %d/%d passed" % (sum(RESULTS), len(RESULTS)))


if __name__ == "__main__":
    sys.exit(main())
