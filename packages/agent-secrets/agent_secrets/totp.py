import base64
import hashlib
import hmac
import struct
import time
from urllib.parse import parse_qs, unquote, urlsplit


class TotpError(Exception):
    pass


def parse(value):
    value = (value or "").strip()
    if not value:
        raise TotpError("item has no TOTP")
    if value.lower().startswith("steam://"):
        raise TotpError("steam")
    params = {"digits": 6, "period": 30, "algorithm": "SHA1"}
    secret = value
    if value.lower().startswith("otpauth://"):
        q = parse_qs(urlsplit(value).query)
        secret = unquote(q.get("secret", [""])[0])
        if "digits" in q:
            params["digits"] = int(q["digits"][0])
        if "period" in q:
            params["period"] = int(q["period"][0])
        if "algorithm" in q:
            params["algorithm"] = q["algorithm"][0].upper()
    secret = secret.replace(" ", "").upper()
    secret += "=" * (-len(secret) % 8)
    try:
        params["key"] = base64.b32decode(secret)
    except (ValueError, TypeError):
        raise TotpError("TOTP secret is not valid base32")
    if params["algorithm"] not in ("SHA1", "SHA256", "SHA512"):
        raise TotpError("unsupported TOTP algorithm")
    return params


def code(value, at=None):
    p = parse(value)
    counter = int((at if at is not None else time.time()) // p["period"])
    digest = hmac.new(p["key"], struct.pack(">Q", counter), getattr(hashlib, p["algorithm"].lower())).digest()
    off = digest[-1] & 0x0F
    n = struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF
    return str(n % (10 ** p["digits"])).zfill(p["digits"])


def seconds_left(value, at=None):
    p = parse(value)
    now = at if at is not None else time.time()
    return int(p["period"] - (now % p["period"]))
