import ipaddress
import os
import re
from urllib.parse import urlsplit

DOMAIN, HOST, STARTS_WITH, EXACT, REGEX, NEVER = range(6)
NAMES = {"domain": DOMAIN, "host": HOST, "starts_with": STARTS_WITH, "exact": EXACT, "regex": REGEX,
         "never": NEVER}
APP_SCHEMES = ("macapp", "iosapp")
WEB_SCHEMES = ("", "http", "https")

MULTI_SUFFIXES = {
    "co.uk", "org.uk", "ac.uk", "gov.uk", "ltd.uk", "plc.uk", "me.uk", "net.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "org.nz", "net.nz",
    "co.id", "or.id", "ac.id", "go.id", "web.id", "my.id", "biz.id",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "co.kr", "or.kr", "com.cn", "net.cn", "org.cn",
    "com.hk", "com.sg", "com.my", "com.ph", "com.tw", "co.in", "net.in", "org.in", "co.za",
    "com.br", "net.br", "org.br", "com.mx", "com.ar", "com.co", "com.tr", "com.sa", "com.eg",
    "github.io", "gitlab.io", "vercel.app", "netlify.app", "pages.dev", "herokuapp.com",
    "web.app", "firebaseapp.com", "azurewebsites.net", "cloudfront.net", "ts.net",
}

EQUIVALENT_DOMAINS = (
    frozenset({"apple.com", "icloud.com", "me.com"}),
    frozenset({"x.com", "twitter.com"}),
)

SAFE_NAME_TLDS = frozenset({"com"})

LOCAL_NAME_SUFFIXES = (".localhost", ".local", ".lan", ".internal", ".home.arpa")
SHARED_ADDRESS_SPACE = ipaddress.ip_network("100.64.0.0/10")
UNSAFE_AUTHORITY_RE = re.compile(r"[\s\\]")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
HOST_RE = re.compile(r"[a-z0-9.-]+")
PSL_END_MARKER = "===END PRIVATE DOMAINS==="

GENERIC_SUBDOMAINS = frozenset({
    "", "www", "m", "mobile", "login", "signin", "sign-in", "auth", "sso",
    "id", "account", "accounts", "my", "myaccount", "secure", "portal",
    "app", "shop", "store", "ap", "pay", "checkout", "privacy", "appleid", "idmsa",
})

DOMAIN_NAME_RE = re.compile(r"^[a-z0-9-]+(?:\.[a-z0-9-]+)+$")
TRAILING_QUALIFIER_RE = re.compile(r"(?:\s+(?:personal|account|login))+$", re.IGNORECASE)
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def parse(url, assume_scheme="https"):
    if not url or CONTROL_RE.search(url):
        return None
    if "://" not in url:
        url = assume_scheme + "://" + url
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if UNSAFE_AUTHORITY_RE.search(parts.netloc) or not parts.netloc.isascii():
        return None
    host = (parts.hostname or "").lower().rstrip(".")
    if host and not _plain_host(host, "[" in parts.netloc or "]" in parts.netloc):
        return None
    return {"scheme": parts.scheme.lower(), "host": host,
            "port": port, "url": url, "userinfo": parts.username is not None or parts.password is not None}


def _plain_host(host, bracketed):
    if not bracketed:
        return HOST_RE.fullmatch(host) is not None
    try:
        return ipaddress.ip_address(host).version == 6
    except ValueError:
        return False


def _is_ip(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def is_private_host(host):
    if not host:
        return False
    if host == "localhost" or host.endswith(LOCAL_NAME_SUFFIXES):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host and ":" not in host
    return ip.is_loopback or ip.is_private or ip.is_link_local or (ip.version == 4 and ip in SHARED_ADDRESS_SPACE)


PSL_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public_suffix_list.dat")
_PSL = None


def _ascii_rule(rule):
    return ".".join(label if label.isascii() else "xn--" + label.encode("punycode").decode("ascii")
                    for label in rule.split("."))


def _load_psl(path):
    exact, wild, exceptions = set(MULTI_SUFFIXES), set(), set()
    complete = False
    with open(path, encoding="utf-8") as f:
        for line in f:
            complete = complete or PSL_END_MARKER in line
            rule = line.split("//", 1)[0].strip().split(" ", 1)[0].lower()
            if not rule:
                continue
            kind = exact
            if rule.startswith("!"):
                kind, rule = exceptions, rule[1:]
            elif rule.startswith("*."):
                kind, rule = wild, rule[2:]
            kind.add(_ascii_rule(rule))
    if not complete:
        raise ValueError("public suffix list is incomplete")
    return frozenset(exact), frozenset(wild), frozenset(exceptions)


def _psl():
    global _PSL
    if _PSL is None:
        try:
            _PSL = _load_psl(PSL_PATH)
        except (OSError, ValueError):
            _PSL = False
    return _PSL


def base_domain(host):
    if not host or _is_ip(host) or "." not in host:
        return host
    psl = _psl()
    if not psl:
        return host
    exact, wild, exceptions = psl
    labels = host.split(".")
    suffix_len = 1
    for i in range(len(labels)):
        n = len(labels) - i
        cand = ".".join(labels[i:])
        if cand in exceptions:
            suffix_len = n - 1
            break
        if cand in exact or (i + 1 < len(labels) and ".".join(labels[i + 1:]) in wild):
            suffix_len = max(suffix_len, n)
    if len(labels) <= suffix_len:
        return host
    return ".".join(labels[-(suffix_len + 1):])


def equivalent_domains(domain):
    bd = base_domain((domain or "").lower().rstrip("."))
    if not bd:
        return frozenset()
    for group in EQUIVALENT_DOMAINS:
        if bd in group:
            return group
    return frozenset({bd})


def same_base_domain(host_a, host_b):
    da = base_domain((host_a or "").lower().rstrip("."))
    db = base_domain((host_b or "").lower().rstrip("."))
    if not da or not db:
        return False
    return da == db or db in equivalent_domains(da)


def domain_label(host):
    bd = base_domain((host or "").lower().rstrip("."))
    if not bd or _is_ip(bd) or "." not in bd:
        return ""
    return bd.split(".", 1)[0]


def domain_suffix(host):
    bd = base_domain((host or "").lower().rstrip("."))
    if not bd or _is_ip(bd) or "." not in bd:
        return ""
    return bd.split(".", 1)[1]


def subdomain_labels(host):
    h = (host or "").lower().rstrip(".")
    bd = base_domain(h)
    if not h or not bd or h == bd or not h.endswith("." + bd):
        return ()
    prefix = h[:-(len(bd) + 1)]
    return tuple(p for p in prefix.split(".") if p)


def _strip(u):
    u = u.split("://", 1)[1] if "://" in u else u
    return u[4:] if u.startswith("www.") else u


def _match_type(uri_obj, default):
    m = uri_obj.get("match")
    if m is None:
        return NAMES.get(default, DOMAIN)
    return int(m)


def _page_scheme_allowed(raw, page):
    if page["scheme"] == "https":
        return True
    return page["scheme"] == "http" and raw.lower().startswith("http://") and is_private_host(page["host"])


def _same_host_port(a, b, lossy):
    ha, hb = (_strip(a["host"]), _strip(b["host"])) if lossy else (a["host"], b["host"])
    return ha == hb and a["port"] == b["port"]


def uri_match_strength(uri_obj, target, default="domain"):
    raw = (uri_obj.get("uri") or "").strip()
    if not raw:
        return 0
    mtype = _match_type(uri_obj, default)
    if mtype == NEVER:
        return 0

    scheme = raw.split("://", 1)[0].lower() if "://" in raw else ""
    if scheme in APP_SCHEMES:
        app_id = target.get("app_id")
        return 4 if (bool(app_id) and raw.split("://", 1)[1].strip("/").lower() == app_id.lower()) else 0
    if mtype != REGEX and scheme not in WEB_SCHEMES:
        return 0

    url = target.get("url")
    if not url:
        return 0
    b = parse(url)
    if not b or not b["host"] or b["userinfo"] or not _page_scheme_allowed(raw, b):
        return 0
    if mtype == REGEX:
        try:
            return 4 if re.fullmatch(raw, url, re.IGNORECASE) is not None else 0
        except re.error:
            return 0
    lossy = bool(target.get("lossy"))
    if mtype == EXACT:
        if target.get("truncated"):
            return 0
        if lossy:
            return 4 if _strip(raw).rstrip("/") == _strip(url).rstrip("/") else 0
        return 4 if raw.rstrip("/") == url.rstrip("/") else 0
    if mtype == STARTS_WITH:
        prefix = parse(raw)
        if not prefix or not _same_host_port(prefix, b, lossy):
            return 0
        matched = _strip(url).startswith(_strip(raw)) if lossy else url.startswith(raw)
        return 4 if matched else 0

    a = parse(raw, assume_scheme="http")
    if not a or not a["host"]:
        return 0
    if mtype == HOST:
        return 4 if _same_host_port(a, b, lossy) else 0
    if not same_base_domain(a["host"], b["host"]):
        return 0
    if _strip(a["host"]) == _strip(b["host"]):
        return 4
    subs_a = [s for s in subdomain_labels(a["host"]) if s not in GENERIC_SUBDOMAINS]
    subs_b = [s for s in subdomain_labels(b["host"]) if s not in GENERIC_SUBDOMAINS]
    if not subs_a:
        return 3
    if subs_b and set(subs_a) & set(subs_b):
        return 3
    return 1


def uri_matches(uri_obj, target, default="domain"):
    return uri_match_strength(uri_obj, target, default) > 0


def name_matches_target(item, target):
    url = target.get("url")
    if not url:
        return False
    b = parse(url)
    if not b or not b["host"] or b["scheme"] != "https" or b["userinfo"] or _is_ip(b["host"]) or "." not in b["host"]:
        return False
    raw_name = (item.get("name") or "").strip()
    if not raw_name or not raw_name.isascii():
        return False
    low = raw_name.lower()
    if DOMAIN_NAME_RE.match(low):
        return same_base_domain(low, b["host"])
    if domain_suffix(b["host"]) not in SAFE_NAME_TLDS:
        return False
    if any(s not in GENERIC_SUBDOMAINS for s in subdomain_labels(b["host"])):
        return False
    label = domain_label(b["host"])
    if len(label) < 3:
        return False
    cleaned = TRAILING_QUALIFIER_RE.sub("", raw_name).strip().lower()
    return label in (cleaned, NON_ALNUM_RE.sub("", cleaned))


def match_strength(item, target, default="domain"):
    uris = [u for u in ((item.get("login") or {}).get("uris")) or [] if (u.get("uri") or "").strip()]
    if uris:
        return max((uri_match_strength(u, target, default) for u in uris), default=0)
    return 2 if name_matches_target(item, target) else 0


def item_matches(item, target, default="domain"):
    return match_strength(item, target, default) > 0
