import json
import os
import time

from . import config

FORBIDDEN_KEYS = {"value", "password", "secret", "totp_code", "session", "key"}


def caller():
    parts = {}
    for k in ("AGENT_SECRETS_CALLER", "T3_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "SSH_CONNECTION"):
        v = os.environ.get(k)
        if v:
            parts[k.lower()] = v.split()[0] if k == "SSH_CONNECTION" else v
    parts["ppid"] = os.getppid()
    return parts


def log_path():
    return os.path.join(config.ensure_private_dir(config.state_dir()), "audit.jsonl")


def record(action, **fields):
    bad = FORBIDDEN_KEYS & set(fields)
    if bad:
        raise ValueError("audit fields must not carry secrets: %s" % ", ".join(sorted(bad)))
    entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "action": action}
    entry.update(fields)
    fd = os.open(log_path(), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps(entry, sort_keys=True) + "\n")


def recent(n=20):
    try:
        with open(log_path()) as f:
            lines = f.readlines()[-n:]
    except FileNotFoundError:
        return []
    return [json.loads(x) for x in lines]


def count_since(action, seconds):
    cutoff = time.time() - seconds
    n = 0
    for e in recent(200):
        if e.get("action") != action or e.get("result") != "filled":
            continue
        try:
            t = time.mktime(time.strptime(e["time"][:19], "%Y-%m-%dT%H:%M:%S"))
        except (KeyError, ValueError):
            continue
        if t >= cutoff:
            n += 1
    return n
