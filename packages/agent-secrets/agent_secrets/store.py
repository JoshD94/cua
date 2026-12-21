import os
import re
import stat
import tempfile

from . import config

KNOWN = {
    "bw-master-password": "Bitwarden master password (vault unlock)",
    "bw-client-id": "Bitwarden personal API key client_id (login without 2FA prompt)",
    "bw-client-secret": "Bitwarden personal API key client_secret",
    "macos-login-password": "macOS account password (sudo askpass, keychain unlock)",
    "brave-safe-storage": "macOS Brave Safe Storage key (optional cache for saved passwords)",
}

VAULT_SECRET_RE = re.compile(r"^bw-[a-z0-9][a-z0-9_-]{0,31}-(master-password|client-id|client-secret)$")


class StoreError(Exception):
    pass


def is_known(name):
    return name in KNOWN or bool(VAULT_SECRET_RE.match(name or ""))


def _path(name):
    if not is_known(name):
        raise StoreError("unknown secret name %r; known: %s or bw-<vault>-{client-id,client-secret,master-password}"
                         % (name, ", ".join(sorted(KNOWN))))
    return os.path.join(config.secrets_dir(), name)


def has(name):
    return os.path.exists(_path(name))


def get(name):
    p = _path(name)
    try:
        st = os.stat(p)
    except FileNotFoundError:
        raise StoreError("secret %r is not stored; run: agent-secrets store-secret %s --stdin" % (name, name))
    if stat.S_IMODE(st.st_mode) & 0o077 or st.st_uid != os.getuid():
        raise StoreError("refusing %s: must be owned by you with mode 0600" % p)
    with open(p) as f:
        value = f.read()
    value = value[:-1] if value.endswith("\n") else value
    if not value:
        raise StoreError("secret %r is empty" % name)
    return value


def put(name, value):
    if not value:
        raise StoreError("empty value")
    d = config.ensure_private_dir(config.secrets_dir())
    config.ensure_private_dir(config.home())
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(value)
        os.replace(tmp, _path(name))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def delete(name):
    try:
        os.unlink(_path(name))
        return True
    except FileNotFoundError:
        return False


def status(extra_vault_names=()):
    out = {n: has(n) for n in sorted(KNOWN)}
    for vname in sorted(set(extra_vault_names)):
        for suffix in ("client-id", "client-secret", "master-password"):
            key = "bw-%s-%s" % (vname, suffix)
            out[key] = has(key)
    return out
