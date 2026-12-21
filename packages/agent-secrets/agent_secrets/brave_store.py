import ctypes
import hashlib
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from . import store, uri_match

DEFAULT_MAC_DB = "~/Library/Application Support/BraveSoftware/Brave-Browser/Default/Login Data"
KCC_DECRYPT = 1
KCC_ALG_AES128 = 0
KCC_OPT_PKCS7 = 1


class BraveStoreError(Exception):
    pass


def db_path(cfg=None):
    cfg = cfg or {}
    if cfg.get("brave_login_data_path"):
        return os.path.expanduser(cfg["brave_login_data_path"])
    if sys.platform == "darwin":
        return os.path.expanduser(DEFAULT_MAC_DB)
    return None


def _item_id(origin, username):
    digest = hashlib.sha256(("%s\0%s" % (origin or "", username or "")).encode("utf-8")).hexdigest()[:12]
    return "brave:" + digest


def _label(origin, username):
    parsed = uri_match.parse(origin) if origin else None
    host = parsed["host"] if parsed else (origin or "unknown")
    if username:
        return "%s (%s) [Brave]" % (host, username)
    return "%s [Brave]" % host


def list_items(cfg=None):
    cfg = cfg or {}
    if not cfg.get("brave_passwords", True):
        return []
    path = db_path(cfg)
    if not path or not os.path.exists(path):
        return []
    fd, tmp = tempfile.mkstemp(prefix="agent-secrets-brave-", suffix=".sqlite")
    os.close(fd)
    os.chmod(tmp, 0o600)
    try:
        shutil.copy2(path, tmp)
        conn = sqlite3.connect(tmp)
        try:
            rows = conn.execute(
                "SELECT origin_url, action_url, username_value, password_value "
                "FROM logins WHERE blacklisted_by_user = 0 AND length(password_value) > 0 "
                "ORDER BY times_used DESC, date_last_used DESC"
            ).fetchall()
        finally:
            conn.close()
    except (OSError, sqlite3.Error):
        return []
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    items = []
    seen = set()
    for origin, action, username, blob in rows:
        uris = []
        for u in (origin, action):
            if u and u not in uris:
                uris.append(u)
        if not uris:
            continue
        iid = _item_id(uris[0], username or "")
        if iid in seen:
            continue
        seen.add(iid)
        items.append({
            "id": iid,
            "type": 1,
            "name": _label(uris[0], username or ""),
            "folderId": None,
            "_vault": "brave",
            "_brave_blob": bytes(blob),
            "login": {
                "username": username or "",
                "password": None,
                "totp": None,
                "uris": [{"uri": u, "match": None} for u in uris],
            },
        })
    return items


def _safe_storage_key():
    if store.has("brave-safe-storage"):
        return store.get("brave-safe-storage")
    if sys.platform != "darwin":
        raise BraveStoreError("Brave saved passwords require macOS Keychain or stored brave-safe-storage secret")
    try:
        r = subprocess.run(
            ["/usr/bin/security", "find-generic-password", "-w", "-s", "Brave Safe Storage", "-a", "Brave"],
            capture_output=True,
            text=True,
            timeout=8,
        )
    except subprocess.TimeoutExpired:
        raise BraveStoreError("macOS Keychain timed out waiting for Brave Safe Storage approval; click Always Allow once on Mac or store brave-safe-storage")
    if r.returncode != 0 or not r.stdout.strip():
        raise BraveStoreError("macOS Keychain denied Brave Safe Storage; click Always Allow once on Mac or run agent-secrets store-secret brave-safe-storage --stdin")
    return r.stdout.rstrip("\r\n")


def _aes_cbc_decrypt_mac(key_bytes, ciphertext):
    cc = ctypes.CDLL("/usr/lib/system/libcommonCrypto.dylib")
    cc.CCCrypt.argtypes = [
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32,
        ctypes.c_void_p, ctypes.c_size_t,
        ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_size_t,
        ctypes.c_void_p, ctypes.c_size_t,
        ctypes.POINTER(ctypes.c_size_t),
    ]
    cc.CCCrypt.restype = ctypes.c_int32
    iv = b" " * 16
    out_buf = ctypes.create_string_buffer(len(ciphertext) + 32)
    out_len = ctypes.c_size_t(0)
    status = cc.CCCrypt(
        KCC_DECRYPT, KCC_ALG_AES128, KCC_OPT_PKCS7,
        key_bytes, len(key_bytes),
        iv,
        ciphertext, len(ciphertext),
        out_buf, len(out_buf),
        ctypes.byref(out_len),
    )
    if status != 0:
        raise BraveStoreError("CommonCrypto AES decrypt failed with status %d" % status)
    return out_buf.raw[:out_len.value]


def decrypt_password(blob, key_secret=None):
    if not blob:
        raise BraveStoreError("empty Brave password blob")
    data = bytes(blob)
    if not data.startswith(b"v10"):
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError:
            raise BraveStoreError("unsupported Brave password format")
    secret = key_secret if key_secret is not None else _safe_storage_key()
    derived = hashlib.pbkdf2_hmac("sha1", secret.encode("utf-8"), b"saltysalt", 1003, 16)
    plain = _aes_cbc_decrypt_mac(derived, data[3:])
    try:
        return plain.decode("utf-8")
    except UnicodeDecodeError:
        if len(plain) > 32:
            return plain[32:].decode("utf-8")
        raise BraveStoreError("decrypted Brave password is not valid UTF-8")


def status(cfg=None):
    cfg = cfg or {}
    enabled = bool(cfg.get("brave_passwords", True))
    path = db_path(cfg)
    available = bool(enabled and path and os.path.exists(path))
    count = len(list_items(cfg)) if available else 0
    return {
        "enabled": enabled,
        "available": available,
        "items": count,
        "key_cached": store.has("brave-safe-storage"),
    }
