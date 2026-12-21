import argparse
import json
import os
import plistlib
import secrets as pysecrets
import subprocess
import sys

from . import __version__, audit, config, privileged, store
from .broker import Broker, Refused
from .vault import Vault, VaultError, VaultPool

LABEL = "org.open-computer-use.agent-secrets.maintain"


def _out(obj):
    print(obj if isinstance(obj, str) else json.dumps(obj, indent=1))


def cmd_store_secret(a):
    if not store.is_known(a.name):
        sys.exit("unknown secret name %r" % a.name)
    if a.stdin:
        value = sys.stdin.read()
    elif a.from_file:
        with open(os.path.expanduser(a.from_file)) as f:
            value = f.read()
    else:
        sys.exit("use --stdin or --from-file PATH")
    value = value.rstrip("\r\n")
    store.put(a.name, value)
    if a.from_file and a.remove_source:
        os.unlink(os.path.expanduser(a.from_file))
    audit.record("store_secret", name=a.name, caller=audit.caller())
    _out("stored %s" % a.name)


def cmd_add_vault(a):
    if not config.VAULT_NAME_RE.match(a.name) or a.name in ("personal", "brave"):
        sys.exit("invalid vault name %r" % a.name)
    cfg = config.load()
    vaults = [v for v in (cfg.get("extra_vaults") or []) if v.get("name") != a.name]
    entry = {"name": a.name, "server_url": a.server_url}
    if a.extra_ca_file:
        entry["extra_ca_file"] = a.extra_ca_file
    vaults.append(entry)
    config.save_user({"extra_vaults": vaults})
    audit.record("add_vault", name=a.name, server_url=a.server_url, caller=audit.caller())
    _out({"added": entry, "required_secrets": [
        "bw-%s-client-id" % a.name,
        "bw-%s-client-secret" % a.name,
        "bw-%s-master-password" % a.name,
    ]})


def cmd_test_item(a):
    v = Vault()
    if a.action == "create":
        totp_secret = None
        if a.totp:
            import base64
            totp_secret = base64.b32encode(pysecrets.token_bytes(20)).decode().rstrip("=")
        item_id = v.create_login_item(a.name, "agent-test-user", "fake-" + pysecrets.token_urlsafe(18),
                                      a.uri or [], totp=totp_secret, notes="agent-secrets dummy item; safe to delete")
        audit.record("test_item_create", item_id=item_id, item_name=a.name, caller=audit.caller())
        _out({"created": item_id, "name": a.name, "uris": a.uri or []})
    else:
        v.delete_item(a.id)
        audit.record("test_item_delete", item_id=a.id, caller=audit.caller())
        _out("deleted %s" % a.id)


def cmd_launchd(a):
    plist_path = os.path.expanduser("~/Library/LaunchAgents/%s.plist" % LABEL)
    domain = "gui/%d" % os.getuid()
    subprocess.run(["/bin/launchctl", "bootout", domain + "/" + LABEL], capture_output=True)
    if a.action == "uninstall":
        if os.path.exists(plist_path):
            os.unlink(plist_path)
        _out("removed %s" % LABEL)
        return
    exe = os.path.realpath(os.path.join(os.path.dirname(os.path.dirname(__file__)), "bin", "agent-secrets"))
    log = os.path.join(config.ensure_private_dir(config.state_dir()), "maintain.log")
    plist = {
        "Label": LABEL, "ProgramArguments": ["/usr/bin/python3", exe, "maintain"],
        "StartInterval": int(a.interval), "RunAtLoad": True, "ProcessType": "Background",
        "LowPriorityIO": True, "StandardOutPath": log, "StandardErrorPath": log,
    }
    os.makedirs(os.path.dirname(plist_path), exist_ok=True)
    with open(plist_path, "wb") as f:
        plistlib.dump(plist, f)
    r = subprocess.run(["/bin/launchctl", "bootstrap", domain, plist_path], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit("launchctl bootstrap failed: %s" % r.stderr.strip())
    _out("installed %s (every %ss)" % (LABEL, a.interval))


def main(argv=None):
    p = argparse.ArgumentParser(prog="agent-secrets", description=__doc__)
    p.add_argument("--version", action="version", version=__version__)
    sp = p.add_subparsers(dest="cmd", required=True)

    sp.add_parser("status", help="vault state and which local credentials are stored")
    s = sp.add_parser("store-secret", help="store a local credential (master password, API key, macOS password)")
    s.add_argument("name")
    s.add_argument("--stdin", action="store_true")
    s.add_argument("--from-file")
    s.add_argument("--remove-source", action="store_true")
    s = sp.add_parser("forget-secret")
    s.add_argument("name")
    s = sp.add_parser("add-vault", help="register an extra Bitwarden vault (e.g. work)")
    s.add_argument("name")
    s.add_argument("server_url")
    s.add_argument("--extra-ca-file")
    for c in ("unlock", "lock", "sync", "maintain", "mcp", "engine"):
        sp.add_parser(c)
    s = sp.add_parser("list", help="item names, ids and URIs")
    s.add_argument("query", nargs="?")
    s.add_argument("--url")
    s = sp.add_parser("fill", help="fill a field (same guards as the MCP tool)")
    s.add_argument("--app")
    s.add_argument("--tab", type=int)
    s.add_argument("--session")
    s.add_argument("--element", required=True, type=int)
    s.add_argument("--field", default="password")
    s.add_argument("--item")
    s.add_argument("--window")
    s = sp.add_parser("audit", help="recent audit entries (no secret values are ever logged)")
    s.add_argument("-n", type=int, default=20)
    s = sp.add_parser("sudo", help="run a command as root via sudo -A and the stored macOS password")
    s.add_argument("command", nargs=argparse.REMAINDER)
    s = sp.add_parser("unlock-keychain", help="unlock a keychain (default login) with the stored macOS password")
    s.add_argument("path", nargs="?")
    s = sp.add_parser("test-item", help="create/delete a dummy login item for tests")
    s.add_argument("action", choices=["create", "delete"])
    s.add_argument("--name", default="agent-test")
    s.add_argument("--uri", action="append")
    s.add_argument("--totp", action="store_true")
    s.add_argument("--id")
    s = sp.add_parser("launchd", help="install or remove the lock/sync LaunchAgent")
    s.add_argument("action", choices=["install", "uninstall"])
    s.add_argument("--interval", default=300)

    a = p.parse_args(argv)
    try:
        if a.cmd == "status":
            try:
                _out(VaultPool().status())
            except VaultError as e:
                _out({"error": str(e), "credentials_stored": store.status()})
        elif a.cmd == "store-secret":
            cmd_store_secret(a)
        elif a.cmd == "forget-secret":
            _out("removed" if store.delete(a.name) else "not stored")
        elif a.cmd == "add-vault":
            cmd_add_vault(a)
        elif a.cmd == "unlock":
            VaultPool().unlock()
            _out("unlocked")
        elif a.cmd == "lock":
            VaultPool().lock()
            _out("locked")
        elif a.cmd == "sync":
            VaultPool().sync()
            _out("synced")
        elif a.cmd == "maintain":
            import time
            status = VaultPool().maintain()
            if sys.stdout.isatty() or any(not part.endswith(": locked") for part in status.split("; ")):
                print(time.strftime("%Y-%m-%d %H:%M:%S"), status, flush=True)
        elif a.cmd == "mcp":
            from . import mcp_server
            mcp_server.main()
        elif a.cmd == "engine":
            from . import engine_pipe
            engine_pipe.main()
        elif a.cmd == "list":
            _out(Broker().list_credentials(a.query, a.url))
        elif a.cmd == "fill":
            window = int(a.window) if a.window and a.window.isdigit() else a.window
            _out(Broker().fill(a.field, a.app, a.element, a.item, window, a.tab, a.session))
        elif a.cmd == "audit":
            for e in audit.recent(a.n):
                print(json.dumps(e, sort_keys=True))
        elif a.cmd == "sudo":
            cmdline = a.command[1:] if a.command[:1] == ["--"] else a.command
            sys.exit(privileged.sudo(cmdline).returncode)
        elif a.cmd == "unlock-keychain":
            privileged.unlock_keychain(a.path)
            _out("keychain unlocked")
        elif a.cmd == "test-item":
            cmd_test_item(a)
        elif a.cmd == "launchd":
            cmd_launchd(a)
    except (Refused, VaultError, store.StoreError, OSError) as e:
        print("refused: %s" % e, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
