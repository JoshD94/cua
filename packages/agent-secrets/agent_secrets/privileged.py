import ctypes
import ctypes.util
import os
import subprocess
import sys

from . import audit, store

HERE = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
ASKPASS = os.path.join(HERE, "bin", "agent-secrets-askpass")


def _parent_command(pid):
    try:
        out = subprocess.run(["/bin/ps", "-o", "comm=", "-p", str(pid)], capture_output=True, text=True,
                             timeout=5).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return os.path.basename(out)


def askpass_main():
    parent = _parent_command(os.getppid())
    if parent != "sudo":
        audit.record("askpass", result="refused", reason="parent is %r, not sudo" % parent,
                     caller=audit.caller())
        sys.stderr.write("agent-secrets-askpass: only sudo may call this helper\n")
        return 1
    try:
        pw = store.get("macos-login-password")
    except store.StoreError as e:
        sys.stderr.write("agent-secrets-askpass: %s\n" % e)
        return 1
    audit.record("askpass", result="answered", caller=audit.caller())
    sys.stdout.write(pw + "\n")
    return 0


def sudo(argv, timeout=None):
    if not argv:
        raise ValueError("no command")
    env = dict(os.environ, SUDO_ASKPASS=ASKPASS)
    audit.record("sudo", command=argv[:1], argc=len(argv), caller=audit.caller())
    return subprocess.run(["/usr/bin/sudo", "-A", "--"] + list(argv), env=env, timeout=timeout)


def unlock_keychain(path=None):
    path = os.path.expanduser(path or "~/Library/Keychains/login.keychain-db")
    sec = ctypes.cdll.LoadLibrary(ctypes.util.find_library("Security"))
    kc = ctypes.c_void_p()
    rc = sec.SecKeychainOpen(path.encode(), ctypes.byref(kc))
    if rc != 0:
        raise OSError("SecKeychainOpen failed: %d" % rc)
    pw = store.get("macos-login-password").encode()
    rc = sec.SecKeychainUnlock(kc, ctypes.c_uint32(len(pw)), ctypes.c_char_p(pw), ctypes.c_bool(True))
    audit.record("keychain_unlock", keychain=os.path.basename(path), result="ok" if rc == 0 else "error %d" % rc,
                 caller=audit.caller())
    if rc != 0:
        raise OSError("SecKeychainUnlock failed: %d (wrong password?)" % rc)
    return "unlocked"
