#!/usr/bin/env python3

import os
import secrets
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, HERE)

import fill_flow
from agent_secrets import targets, totp
from agent_secrets.broker import Broker, Refused

SESSION = "agent-secrets-e2e"
RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append(bool(ok))
    print("%s %s%s" % ("PASS" if ok else "FAIL", name, (" (%s)" % detail) if detail else ""), flush=True)


def main():
    port = fill_flow.PORT
    srv = fill_flow.http.server.ThreadingHTTPServer(("127.0.0.1", port), fill_flow.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    broker = Broker()
    eng = targets.backend(broker.cfg, "tabs")
    broker._tabs_engine = eng
    tabs = eng._tabs({"session": SESSION})
    item_id = tab = None
    try:
        tsecret = __import__("base64").b32encode(os.urandom(20)).decode().rstrip("=")
        password = "fake-" + secrets.token_urlsafe(18)
        item_id = broker.vault.create_login_item("agent-test", "agent-test-user", password,
                                                 ["http://127.0.0.1:%d" % port], totp=tsecret,
                                                 notes="agent-secrets e2e dummy; safe to delete")
        opened = tabs.open("http://127.0.0.1:%d/login" % port)
        tab = opened.get("tabId") or opened.get("id") or (opened.get("tab") or {}).get("id")
        check("background tab opened in the agent group", tab is not None)
        snap = fill_flow.wait_for(lambda: (lambda s: s if len(s.get("elements") or []) >= 3 else None)(
            tabs.snapshot(tab, limit=50)), 20)
        els = snap["elements"]
        user = next(e["index"] for e in els if e.get("id") == "u")
        pw = next(e["index"] for e in els if e.get("id") == "p")
        otp = next(e["index"] for e in els if e.get("id") == "o")
        t = dict(tab=tab, session=SESSION)

        check("fill username -> 'filled'", broker.fill("username", element=user, **t) == "filled")
        check("page received the username", fill_flow.wait_for(lambda: fill_flow.REPORTS.get("u") == "agent-test-user", 10))
        check("fill password -> 'filled'", broker.fill("password", element=pw, **t) == "filled")
        check("page received the password", fill_flow.wait_for(lambda: fill_flow.REPORTS.get("p") == password, 10))
        check("get_totp -> 'filled'", broker.fill("totp", element=otp, **t) == "filled")
        check("page received the current TOTP", fill_flow.wait_for(lambda: fill_flow.REPORTS.get("o") in (
            totp.code(tsecret), totp.code(tsecret, at=time.time() - 30)), 10))
        try:
            broker.fill("password", element=user, **t)
            check("password into plain text field refused", False)
        except Refused as e:
            check("password into plain text field refused", "masked" in str(e), str(e))

        fill_flow.REPORTS.clear()
        tabs.navigate(tab, "http://localhost:%d/login" % port)
        try:
            broker.fill("password", element=pw, item="agent-test", **t)
            check("fill on another origin (localhost) refused", False)
        except Refused as e:
            check("fill on another origin (localhost) refused", "phishing guard" in str(e), str(e))
        check("other origin never received a value", "p" not in fill_flow.REPORTS)
    except Exception as e:
        check("tab flow ran", False, "%s: %s" % (type(e).__name__, str(e)[:200]))
    finally:
        try:
            tabs.finalize()
            check("agent tab closed", True)
        except Exception as e:
            check("agent tab closed", False, type(e).__name__)
        if item_id:
            broker.vault.delete_item(item_id)
            check("dummy item deleted", not any(i["id"] == item_id for i in broker.vault.items(refresh=True)))
        srv.shutdown()
        print("SUMMARY %d/%d passed" % (sum(RESULTS), len(RESULTS)))
    return 0 if all(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
