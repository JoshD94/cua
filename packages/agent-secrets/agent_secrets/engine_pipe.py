import json
import sys

from . import audit
from .broker import Broker, Refused


def main():
    if sys.stdin.isatty():
        sys.exit("agent-secrets engine is a pipe for fill engines, not for interactive use")
    broker = Broker()
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        rid, op = req.get("id"), req.get("op")
        try:
            if op == "resolve":
                value = broker.resolve(req.get("field"), req.get("target") or {}, req.get("item"),
                                       req.get("context") or {})
                reply = {"id": rid, "ok": True, "value": value}
            elif op == "list":
                reply = {"id": rid, "ok": True, "items": broker.list_credentials(req.get("query"), req.get("url"))}
            elif op == "report":
                ctx = req.get("context") or {}
                audit.record("engine_report", result=str(req.get("result"))[:40],
                             reason=str(req.get("reason") or "")[:200], engine=ctx.get("engine"),
                             app=ctx.get("app"), element=ctx.get("element"), caller=audit.caller())
                reply = {"id": rid, "ok": True}
            else:
                reply = {"id": rid, "ok": False, "refused": "unknown op"}
        except Refused as e:
            reply = {"id": rid, "ok": False, "refused": str(e)}
        except Exception as e:
            reply = {"id": rid, "ok": False, "refused": "error: %s" % type(e).__name__}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()
