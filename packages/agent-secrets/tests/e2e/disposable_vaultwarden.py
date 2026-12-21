#!/usr/bin/env python3

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import datetime
import ipaddress
import shutil
import ssl
import tempfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, padding, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand
from cryptography.x509.oid import NameOID

IMAGE = "docker.io/vaultwarden/server:1.37.4@sha256:efb3cde962015fcc036b2ea625242248611943b27212ebf4392841fb30fad055"
EMAIL = "agent-secrets-e2e@example.invalid"
ITER = 600000


def b64(v):
    return base64.b64encode(v).decode()


def enc_string(key64, plaintext):
    iv = secrets.token_bytes(16)
    padder = padding.PKCS7(128).padder()
    data = padder.update(plaintext) + padder.finalize()
    e = Cipher(algorithms.AES(key64[:32]), modes.CBC(iv)).encryptor()
    ct = e.update(data) + e.finalize()
    tag = hmac.new(key64[32:], iv + ct, hashlib.sha256).digest()
    return "2." + "|".join(map(b64, [iv, ct, tag]))


CTX = None


def make_tls(d):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "agent-secrets e2e")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
                                                        x509.DNSName("localhost")]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    pem = cert.public_bytes(serialization.Encoding.PEM)
    with open(os.path.join(d, "cert.pem"), "wb") as f:
        f.write(pem)
    with open(os.path.join(d, "key.pem"), "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    os.chmod(d, 0o755)
    for n in ("cert.pem", "key.pem"):
        os.chmod(os.path.join(d, n), 0o644)
    return pem.decode()


def http(url, data=None, headers=None, form=False):
    body = None
    h = dict(headers or {})
    if data is not None:
        if form:
            body = urllib.parse.urlencode(data).encode()
            h["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            body = json.dumps(data).encode()
            h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30, context=CTX) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        raise SystemExit("%s -> HTTP %s: %s" % (url.split("/", 3)[-1], e.code, e.read()[:200]))
    if not raw.strip():
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return raw.decode().strip().strip('"')


def register(base):
    token = http(base + "/identity/accounts/register/send-verification-email", {"email": EMAIL, "name": "e2e"})
    password = secrets.token_urlsafe(30).encode()
    master = hashlib.pbkdf2_hmac("sha256", password, EMAIL.encode(), ITER, 32)
    master_hash = b64(hashlib.pbkdf2_hmac("sha256", master, password, 1, 32))
    stretched = (HKDFExpand(algorithm=hashes.SHA256(), length=32, info=b"enc").derive(master) +
                 HKDFExpand(algorithm=hashes.SHA256(), length=32, info=b"mac").derive(master))
    user_key = secrets.token_bytes(64)
    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    keys = {
        "publicKey": b64(rsa_key.public_key().public_bytes(serialization.Encoding.DER,
                                                           serialization.PublicFormat.SubjectPublicKeyInfo)),
        "encryptedPrivateKey": enc_string(user_key, rsa_key.private_bytes(
            serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())),
    }
    http(base + "/identity/accounts/register/finish", {
        "email": EMAIL, "name": "e2e", "emailVerificationToken": token, "masterPasswordHash": master_hash,
        "key": enc_string(stretched, user_key), "keys": keys, "kdf": 0, "kdfIterations": ITER})
    tok = http(base + "/identity/connect/token", {
        "grant_type": "password", "username": EMAIL, "password": master_hash, "scope": "api offline_access",
        "client_id": "cli", "deviceType": 8, "deviceIdentifier": str(uuid.uuid4()), "deviceName": "e2e"},
        headers={"Auth-Email": base64.urlsafe_b64encode(EMAIL.encode()).decode().rstrip("=")}, form=True)
    auth = {"Authorization": "Bearer " + tok["access_token"]}
    claims = json.loads(base64.urlsafe_b64decode(tok["access_token"].split(".")[1] + "=="))
    api = http(base + "/api/accounts/api-key", {"masterPasswordHash": master_hash}, headers=auth)
    return {"server_url": None, "email": EMAIL, "bw-master-password": password.decode(),
            "bw-client-id": "user." + claims["sub"], "bw-client-secret": api["apiKey"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", required=True)
    ap.add_argument("--port", type=int, default=18299)
    ap.add_argument("--tunnel")
    ap.add_argument("--minutes", type=float, default=30)
    ap.add_argument("--stop")
    a = ap.parse_args()
    os.umask(0o077)
    name = "agent-secrets-e2e-%d" % os.getpid()
    global CTX
    base = "https://127.0.0.1:%d" % a.port
    tls_dir = tempfile.mkdtemp(prefix="vw-e2e-tls-")
    ca_pem = make_tls(tls_dir)
    CTX = ssl.create_default_context(cadata=ca_pem)
    label = os.environ.get("AGENT_SECRETS_E2E_OWNER", "manual")
    cmd = ["docker", "run", "-d", "--rm", "--name", name, "--label", "agent-secrets-e2e=" + label,
           "-p", "127.0.0.1:%d:8080" % a.port, "--memory", "256m", "--cpus", "1", "--read-only",
           "--tmpfs", "/data:rw,size=32m,uid=1000,gid=1000,mode=0700", "--user", "1000:1000",
           "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "-v", tls_dir + ":/tls:ro",
           "-e", 'ROCKET_TLS={certs="/tls/cert.pem",key="/tls/key.pem"}',
           "-e", "ROCKET_PORT=8080", "-e", "DOMAIN=" + base, "-e", "SIGNUPS_ALLOWED=true",
           "-e", "SIGNUPS_VERIFY=false", "-e", "WEB_VAULT_ENABLED=false", "-e", "PUSH_ENABLED=false",
           "-e", "DISABLE_ICON_DOWNLOAD=true", "-e", "INVITATIONS_ALLOWED=false", "-e", "LOG_LEVEL=warn",
           IMAGE]
    tunnel = None
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
        for _ in range(60):
            try:
                urllib.request.urlopen(base + "/alive", timeout=2, context=CTX)
                break
            except OSError:
                time.sleep(1)
        else:
            raise SystemExit("vaultwarden did not come up")
        creds = register(base)
        creds["server_url"] = base
        creds["ca_pem"] = ca_pem
        fd = os.open(a.creds, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(creds, f)
        print("dummy account ready; creds written (0600)", flush=True)
        if a.tunnel:
            tunnel = subprocess.Popen(["ssh", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
                                       "-R", "127.0.0.1:%d:127.0.0.1:%d" % (a.port, a.port), a.tunnel])
            print("reverse tunnel to %s:%d up" % (a.tunnel, a.port), flush=True)
        end = time.time() + a.minutes * 60
        while time.time() < end and not (a.stop and os.path.exists(a.stop)):
            if tunnel and tunnel.poll() is not None:
                raise SystemExit("tunnel exited")
            time.sleep(2)
        print("stopping", flush=True)
    finally:
        if tunnel:
            tunnel.terminate()
        subprocess.run(["docker", "rm", "-f", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if os.path.exists(a.creds):
            os.unlink(a.creds)
        shutil.rmtree(tls_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
