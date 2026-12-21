import json
import os
import re
import socket

TREE_LINE = re.compile(r"^(?:[~+] )?(?P<tabs>\t*)(?P<id>\d+) (?P<rest>.*)$")
HEADER = re.compile(r"^App: .* \((?P<bundle>[^,()]+), pid (?P<pid>\d+)\)")
URL_EXTRA = re.compile(r", URL: (?P<url>\S+)")

SECURE_ROLES = ("secure text field",)
TEXT_ROLES = ("text field", "search text field", "text entry area", "combo box", "text area", "search field")
WEB_AREA = "HTML content"


class TargetError(Exception):
    pass


def _kind(rest):
    for r in SECURE_ROLES:
        if rest.startswith(r):
            return "secure"
    if rest.startswith(WEB_AREA):
        return "web_area"
    for r in TEXT_ROLES:
        if rest.startswith(r):
            return "text"
    return "other"


def parse_tree(text):
    lines = text.splitlines()
    info = {"bundle_id": None, "pid": None}
    nodes = []
    for line in lines:
        h = HEADER.match(line)
        if h and info["bundle_id"] is None:
            info["bundle_id"] = h.group("bundle").strip()
            info["pid"] = int(h.group("pid"))
            continue
        m = TREE_LINE.match(line)
        if not m:
            continue
        rest = m.group("rest")
        kind = _kind(rest)
        url = None
        if kind == "web_area":
            u = URL_EXTRA.search(rest)
            url = u.group("url") if u else None
        flags = re.match(r"^[^(,]*\((?P<f>[^)]*)\)", rest)
        nodes.append({
            "id": int(m.group("id")), "depth": len(m.group("tabs")), "kind": kind, "url": url,
            "settable": bool(flags and "settable" in flags.group("f")),
        })
    return info, nodes


def locate(nodes, element_id):
    for i, n in enumerate(nodes):
        if n["id"] != element_id:
            continue
        if n["kind"] == "web_area":
            return n, n["url"]
        depth = n["depth"]
        for j in range(i - 1, -1, -1):
            a = nodes[j]
            if a["depth"] < depth:
                if a["kind"] == "web_area":
                    return n, a["url"]
                depth = a["depth"]
        return n, None
    return None, None


def normalize_hands_url(url):
    if not url:
        return None, False
    truncated = url.endswith("…")
    url = url.rstrip("…")
    if "://" not in url:
        url = "https://" + url
    return url, truncated


class HandsBackend:
    name = "hands"
    lossy_urls = True

    def __init__(self, cfg):
        if not cfg.get("hands_socket"):
            raise TargetError("the hands engine needs hands_socket in the agent-secrets config")
        self.sock = os.path.expanduser(cfg["hands_socket"])

    def _call(self, method, params):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(60)
        try:
            s.connect(self.sock)
        except OSError as e:
            raise TargetError("Agent Hands is not running (%s)" % e.strerror)
        try:
            s.sendall((json.dumps({"id": 1, "method": method, "params": params}) + "\n").encode())
            buf = b""
            while not buf.endswith(b"\n"):
                chunk = s.recv(1 << 20)
                if not chunk:
                    break
                buf += chunk
        finally:
            s.close()
        reply = json.loads(buf.decode() or "{}")
        if "error" in reply:
            raise TargetError(str(reply["error"])[:300])
        return reply.get("result", {})

    def inspect(self, target):
        params = {"app": target["app"], "full": True, "max_elements": 6000}
        if target.get("window") is not None:
            params["window"] = target["window"]
        text = self._call("get_app_state", params).get("text", "")
        info, nodes = parse_tree(text)
        node, url = locate(nodes, int(target["element"]))
        if node is None:
            raise TargetError("element %s is not in that window's tree; read the state again or pass window"
                              % target["element"])
        url, truncated = normalize_hands_url(url)
        return {"app_id": info["bundle_id"], "pid": info["pid"], "url": url, "url_truncated": truncated,
                "url_lossy": True, "element_kind": node["kind"], "settable": node["settable"]}

    def fill(self, target, value, kind):
        base = {"app": target["app"], "element": int(target["element"])}
        if target.get("window") is not None:
            base["window"] = target["window"]
        res = self._call("set_value", dict(base, value=value))
        msg = res.get("message", "")
        if "it now reads" not in msg:
            return "set_value"
        now = msg.split("it now reads '", 1)[1].rsplit("'", 1)[0] if "it now reads '" in msg else ""
        if kind == "secure" and now and len(now) == len(value) and set(now) <= set("•●*·"):
            return "set_value"
        self._call("set_value", dict(base, value=""))
        self._call("type_text", dict(base, text=value))
        return "type_text"


TEXT_INPUT_TYPES = {"", "text", "email", "tel", "number", "search", "url"}


class TabsBackend:
    name = "tabs"

    def __init__(self, cfg):
        import importlib.util
        path = os.path.expanduser(cfg.get("agent_tabs_path") or "~/.local/share/open-browser-use/agent_tabs.py")
        if not os.path.exists(path):
            raise TargetError("agent-tabs SDK not found at %s" % path)
        spec = importlib.util.spec_from_file_location("agent_tabs", path)
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)
        self._clients = {}

    def _tabs(self, target):
        session = target.get("session") or "agent-secrets"
        if session not in self._clients:
            try:
                self._clients[session] = self.mod.Tabs(session=session)
            except Exception as e:
                raise TargetError("browser extension not reachable: %s" % str(e)[:200])
        return self._clients[session]

    def inspect(self, target):
        try:
            snap = self._tabs(target).snapshot(int(target["tab"]), limit=500)
        except Exception as e:
            raise TargetError("tab snapshot failed: %s" % str(e)[:200])
        idx = int(target["element"])
        el = next((e for e in snap.get("elements") or [] if e.get("index") == idx), None)
        if el is None:
            raise TargetError("element %s is not in tab %s; take a new snapshot" % (idx, target["tab"]))
        tag, typ = el.get("tag"), (el.get("type") or "").lower()
        if tag == "input" and typ == "password":
            kind = "secure"
        elif (tag == "input" and typ in TEXT_INPUT_TYPES) or tag == "textarea":
            kind = "text"
        else:
            kind = "other"
        return {"app_id": None, "url": snap.get("url"), "url_lossy": False, "url_truncated": False,
                "element_kind": kind}

    def fill(self, target, value, kind):
        try:
            self._tabs(target).fill(int(target["tab"]), int(target["element"]), value)
        except Exception as e:
            raise TargetError("tab fill failed: %s" % type(e).__name__)
        return "tab_fill"


BACKENDS = {"hands": HandsBackend, "tabs": TabsBackend}


def backend(cfg, name=None):
    name = name or cfg.get("fill_backend", "hands")
    if name not in BACKENDS:
        raise TargetError("unknown fill_backend %r (have: %s)" % (name, ", ".join(BACKENDS)))
    return BACKENDS[name](cfg)
