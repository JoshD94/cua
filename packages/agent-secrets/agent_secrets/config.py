import json
import os
import re
import stat
import tempfile

DEFAULTS = {
    "server_url": None,
    "extra_ca_file": None,
    "extra_vaults": [],
    "work_vault": None,
    "work_domains": [],
    "brave_passwords": True,
    "brave_login_data_path": None,
    "bw_path": None,
    "fill_backend": "tabs",
    "hands_socket": None,
    "agent_tabs_path": "~/.local/share/open-browser-use/agent_tabs.py",
    "lock_after_minutes": 30,
    "sync_every_minutes": 60,
    "default_match": "domain",
    "allowed_folders": None,
    "denied_items": [],
    "max_fills_per_minute": 20,
    "allow_password_in_plain_field": False,
    "list_show_usernames": False,
}

VAULT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")


def home():
    return os.path.expanduser(os.environ.get("AGENT_SECRETS_HOME", "~/.config/agent-secrets"))


def state_dir():
    return os.path.expanduser(os.environ.get("AGENT_SECRETS_STATE", "~/.local/state/agent-secrets"))


def secrets_dir():
    return os.path.join(home(), "secrets")


def bw_data_dir(name=None):
    if not name:
        return os.path.join(home(), "bw")
    if not VAULT_NAME_RE.match(name):
        raise ValueError("invalid vault name %r" % name)
    return os.path.join(home(), "bw-" + name)


def config_path():
    return os.path.join(home(), "config.json")


def ensure_private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.stat(path)
    if stat.S_IMODE(st.st_mode) & 0o077:
        os.chmod(path, 0o700)
    return path


def load():
    cfg = dict(DEFAULTS)
    p = config_path()
    if os.path.exists(p):
        with open(p) as f:
            user = json.load(f)
        unknown = set(user) - set(DEFAULTS) - {"_comment"}
        if unknown:
            raise ValueError("unknown config keys in %s: %s" % (p, ", ".join(sorted(unknown))))
        cfg.update(user)
    return cfg


def save_user(updates):
    d = ensure_private_dir(home())
    p = config_path()
    current = {}
    if os.path.exists(p):
        with open(p) as f:
            current = json.load(f)
    current.update(updates)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".config-")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(current, f, indent=2)
            f.write("\n")
        os.replace(tmp, p)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
