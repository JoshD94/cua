#!/usr/bin/env python3

import json
import os
import stat
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, PKG)

from agent_secrets import audit, config, store, totp
from agent_secrets.vault import Vault

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("%s %s%s" % ("PASS" if ok else "FAIL", name, (" (%s)" % detail) if detail else ""), flush=True)


def mode(p):
    return stat.S_IMODE(os.stat(p).st_mode)


def cli(*args):
    r = subprocess.run([sys.executable, os.path.join(PKG, "bin", "agent-secrets")] + list(args),
                       capture_output=True, text=True, timeout=180)
    return r.returncode, r.stdout + r.stderr


def main():
    secrets_seen = []
    if "--creds-stdin" in sys.argv:
        creds = json.load(sys.stdin)
        for k in ("bw-master-password", "bw-client-id", "bw-client-secret"):
            store.put(k, creds[k])
            secrets_seen.append(creds[k])
        config.ensure_private_dir(config.home())
        c = {"server_url": creds["server_url"], "lock_after_minutes": 30}
        if creds.get("ca_pem"):
            c["extra_ca_file"] = os.path.join(config.home(), "e2e-ca.pem")
            with open(c["extra_ca_file"], "w") as f:
                f.write(creds["ca_pem"])
        with open(config.config_path(), "w") as f:
            json.dump(c, f)
    for k in ("bw-master-password", "bw-client-id", "bw-client-secret"):
        if store.has(k):
            secrets_seen.append(store.get(k))

    v = Vault()
    if v.status()["status"] == "unlocked":
        v.lock()
    check("status before unlock is not 'unlocked'", v.status()["status"] in ("unauthenticated", "locked"))
    v.unlock()
    check("login with API key + unlock with master password", v.status()["status"] == "unlocked")
    check("session cache is 0600", mode(v.session_file) == 0o600)
    check("secrets dir 0700, files 0600", mode(config.secrets_dir()) == 0o700 and all(
        mode(os.path.join(config.secrets_dir(), n)) == 0o600 for n in os.listdir(config.secrets_dir())))
    check("bw data dir 0700", mode(config.bw_data_dir()) == 0o700)

    rc, out = cli("test-item", "create", "--name", "agent-test", "--uri", "https://example.com/login", "--totp")
    item_id = json.loads(out)["created"] if rc == 0 else None
    check("create dummy item agent-test", rc == 0 and item_id)
    try:
        rc, out = cli("list", "agent-test")
        listed = json.loads(out) if rc == 0 else []
        check("list shows name + URI", rc == 0 and listed and listed[0]["uris"] == ["https://example.com/login"])
        check("list output has no password/username/totp secret",
              "fake-" not in out and "agent-test-user" not in out and "otpauth" not in out)
        item = next(i for i in Vault().items(refresh=True) if i["id"] == item_id)
        secrets_seen += [item["login"]["password"], item["login"]["totp"]]
        cli_code = Vault().totp_via_cli(item_id)
        check("local TOTP equals bw get totp", totp.code(item["login"]["totp"]) == cli_code or
              totp.code(item["login"]["totp"], at=__import__("time").time() - 30) == cli_code)
        rc, out = cli("list", "--url", "https://accounts.example.com/x")
        check("list --url matches subdomain (domain rule)", rc == 0 and any(i["id"] == item_id for i in json.loads(out)))
        rc, out = cli("list", "--url", "https://example.com.evil.io/")
        check("list --url rejects lookalike", rc == 0 and not any(i["id"] == item_id for i in json.loads(out)))

        rc, _ = cli("lock")
        check("lock", rc == 0 and Vault().status()["status"] == "locked" and not os.path.exists(v.session_file))
        rc, out = cli("list", "agent-test")
        check("auto-unlock after lock (unattended)", rc == 0 and "agent-test" in out)

        with open(config.config_path()) as f:
            c = json.load(f)
        c["lock_after_minutes"] = 0
        with open(config.config_path(), "w") as f:
            json.dump(c, f)
        rc, out = cli("maintain")
        check("maintain locks an idle vault", rc == 0 and "locked" in out and Vault().status()["status"] == "locked",
              out.strip())
        c["lock_after_minutes"] = 30
        with open(config.config_path(), "w") as f:
            json.dump(c, f)

        rc, out = cli("status")
        check("status output has no secrets", rc == 0 and not any(s and s in out for s in secrets_seen))
    finally:
        if item_id:
            rc, _ = cli("test-item", "delete", "--id", item_id)
            check("delete dummy item", rc == 0 and not any(i["id"] == item_id for i in Vault().items(refresh=True)))
        Vault().lock()

    with open(audit.log_path()) as f:
        log = f.read()
    check("audit log has entries and no secret values", log and not any(s and s in log for s in secrets_seen))
    check("audit log is 0600", mode(audit.log_path()) == 0o600)
    bad = [n for n, ok in RESULTS if not ok]
    print("SUMMARY %d/%d passed" % (len(RESULTS) - len(bad), len(RESULTS)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
