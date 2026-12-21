import inspect
import re
import time

from . import audit, brave_store, config, targets, totp, uri_match
from .vault import VaultError, VaultPool

FIELDS = ("username", "password", "totp")
WORD_SPLIT_RE = re.compile(r"[^a-z0-9]+")


class Refused(Exception):
    """A guard said no. The message is safe to show the model."""


def _is_url(s):
    return "://" in s or ("." in s and " " not in s and "/" in s)


def _supports_kwarg(fn, name):
    try:
        params = inspect.signature(fn).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(p.kind == inspect.Parameter.VAR_KEYWORD or p.name == name for p in params)


def _accepts_positional(fn, count):
    try:
        params = list(inspect.signature(fn).parameters.values())
    except (TypeError, ValueError):
        return False
    if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params):
        return True
    pos = [
        p for p in params
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    return len(pos) >= count


def _query_target(query):
    s = (query or "").strip()
    if not s or " " in s or "." not in s:
        return None
    url = s if "://" in s else "https://" + s
    p = uri_match.parse(url)
    if not p or not p["host"] or "." not in p["host"]:
        return None
    return {"url": url}, p["host"]


def _is_work_context(cfg, host=None, query=None):
    work = (cfg or {}).get("work_vault")
    if not work:
        return False
    if host:
        return any(uri_match.same_base_domain(host, d) for d in (cfg.get("work_domains") or []))
    return work.lower() in (query or "").lower()


def _vault_rank(cfg, item, host=None, query=None):
    v = item.get("_vault") or "personal"
    work = (cfg or {}).get("work_vault")
    if _is_work_context(cfg, host, query):
        order = {work: 0, "bitwarden": 1, "personal": 2, "brave": 3}
    else:
        order = {"personal": 0, "brave": 1, "bitwarden": 2}
        if work:
            order.setdefault(work, 3)
    return order.get(v, 4)


def _query_terms(query, host=None):
    q = (query or "").strip().lower()
    terms = set()
    if host:
        for d in uri_match.equivalent_domains(host):
            lbl = uri_match.domain_label(d)
            if len(lbl) >= 3:
                terms.add(lbl)
        lbl = uri_match.domain_label(host)
        if len(lbl) >= 3:
            terms.add(lbl)
    elif q:
        for group in uri_match.EQUIVALENT_DOMAINS:
            labels = {uri_match.domain_label(d) for d in group if len(uri_match.domain_label(d)) >= 3}
            if q in labels:
                terms.update(labels)
    return terms


def _equiv_targets(query):
    q = (query or "").strip().lower()
    if not q:
        return []
    targets_out = []
    for group in uri_match.EQUIVALENT_DOMAINS:
        labels = {uri_match.domain_label(d) for d in group if len(uri_match.domain_label(d)) >= 3}
        if q in labels:
            for d in group:
                targets_out.append({"url": "https://" + d})
    return targets_out


def _name_matches_label(name, labels):
    if not name or not labels:
        return False
    low = name.lower()
    words = [w for w in WORD_SPLIT_RE.split(low) if w]
    compact = "".join(words)
    for lbl in labels:
        if lbl in words or compact == lbl or compact.startswith(lbl):
            return True
    return False


class Broker:
    def __init__(self, cfg=None, vault=None, engine=None, client=None):
        self.cfg = cfg or config.load()
        self.vault = vault or VaultPool(self.cfg)
        self.engine = engine
        self.client = client or {}

    def _engine(self, target=None):
        if target and target.get("tab") is not None:
            if getattr(self, "_tabs_engine", None) is None:
                self._tabs_engine = self.engine if getattr(self.engine, "name", None) == "tabs" \
                    else targets.backend(self.cfg, "tabs")
            return self._tabs_engine
        if self.engine is None:
            self.engine = targets.backend(self.cfg)
        return self.engine

    def _folder_name(self, item):
        fid = item.get("folderId")
        if not fid:
            return None
        if _accepts_positional(self.vault.folder_name, 2):
            return self.vault.folder_name(fid, item.get("_vault"))
        return self.vault.folder_name(fid)

    def _allowed(self, item):
        if item.get("type") != 1 or item.get("deletedDate"):
            return False
        denied = {d.lower() for d in self.cfg.get("denied_items") or []}
        if item.get("id", "").lower() in denied or item.get("name", "").lower() in denied:
            return False
        folders = self.cfg.get("allowed_folders")
        if folders is not None:
            return self._folder_name(item) in folders
        return True

    def _dedup_key(self, item):
        login = item.get("login") or {}
        user = (login.get("username") or "").strip().lower()
        keys = set()
        for u in login.get("uris") or []:
            host = _hostname(u.get("uri") or "")
            if host:
                keys.add((host.lower(), user))
        return keys

    def _logins(self, refresh=False, include_folders=False):
        need_folders = include_folders or self.cfg.get("allowed_folders") is not None
        if _supports_kwarg(self.vault.items, "include_folders"):
            raw_items = self.vault.items(refresh=refresh, include_folders=need_folders)
        else:
            raw_items = self.vault.items(refresh=refresh)
        bw_items = [i for i in raw_items if self._allowed(i)]
        if not self.cfg.get("brave_passwords", True):
            return bw_items
        brave_items = brave_store.list_items(self.cfg)
        if not brave_items:
            return bw_items
        seen = set()
        for item in bw_items:
            seen.update(self._dedup_key(item))
        merged = list(bw_items)
        for item in brave_items:
            if not self._allowed(item):
                continue
            keys = self._dedup_key(item)
            if keys and keys.issubset(seen):
                continue
            seen.update(keys)
            merged.append(item)
        return merged

    def _public(self, item):
        login = item.get("login") or {}
        out = {
            "id": item["id"],
            "name": item.get("name"),
            "uris": [u.get("uri") for u in login.get("uris") or [] if u.get("uri")],
            "has_totp": bool(login.get("totp")),
            "folder": self._folder_name(item),
            "vault": item.get("_vault") or "personal",
        }
        if self.cfg.get("list_show_usernames"):
            out["username"] = login.get("username")
        return out

    def _resync(self, include_folders=False):
        if hasattr(self.vault, "sync_if_stale"):
            self.vault.sync_if_stale()
        elif hasattr(self.vault, "sync"):
            self.vault.sync()
        return self._logins(refresh=True, include_folders=include_folders)

    def _filter_credentials(self, items, query=None, url=None):
        default = self.cfg["default_match"]
        qt = _query_target(query) if query else None
        q_target, q_host = qt if qt else (None, None)
        u_target = {"url": url if "://" in url else "https://" + url} if url else None
        u_host = _hostname(u_target["url"]) if u_target else None
        rank_host = u_host or q_host
        rank_target = u_target or q_target

        if query:
            q = query.strip().lower()
            terms = _query_terms(q, q_host)
            equiv_ts = [] if q_target else _equiv_targets(q)
            matched = []
            for i in items:
                name = (i.get("name") or "").lower()
                uris = [u.get("uri") or "" for u in (i.get("login") or {}).get("uris") or []]
                if q in name or any(q in u.lower() for u in uris):
                    matched.append(i)
                elif q_target and uri_match.item_matches(i, q_target, default):
                    matched.append(i)
                elif equiv_ts and any(uri_match.item_matches(i, et, default) for et in equiv_ts):
                    matched.append(i)
                elif terms and _name_matches_label(name, terms):
                    matched.append(i)
            items = matched
        if u_target:
            items = [i for i in items if uri_match.item_matches(i, u_target, default)]
        if not query and not url:
            return sorted(items, key=lambda i: (i.get("name") or "").lower())
        q_low = (query or "").strip().lower()

        def sort_key(i):
            strength = uri_match.match_strength(i, rank_target, default) if rank_target else 0
            exact_name = 1 if q_low and (i.get("name") or "").strip().lower() == q_low else 0
            return (_vault_rank(self.cfg, i, rank_host, query), -exact_name, -strength, (i.get("name") or "").lower())

        return sorted(items, key=sort_key)

    def list_credentials(self, query=None, url=None):
        items = self._filter_credentials(self._logins(include_folders=True), query, url)
        if not items and (query or url):
            items = self._filter_credentials(self._resync(include_folders=True), query, url)
        return [self._public(i) for i in items]

    def _select(self, selector, match_target):
        default = self.cfg["default_match"]
        cands = []
        scored = []
        for attempt in (0, 1):
            items = self._logins(refresh=False) if attempt == 0 else self._resync()
            if selector and not _is_url(selector):
                s = selector.lower()
                cands = [i for i in items if i["id"].lower() == s] or \
                        [i for i in items if (i.get("name") or "").lower() == s]
            elif selector:
                sel_t = {"url": selector if "://" in selector else "https://" + selector}
                cands = [i for i in items if uri_match.item_matches(i, sel_t, default)]
            else:
                cands = list(items)
            scored = [(uri_match.match_strength(i, match_target, default), i) for i in cands]
            scored = [(s, i) for s, i in scored if s > 0]
            if scored:
                break
        if not cands:
            raise Refused("no vault item matches %r" % selector if selector else "the vault has no login items")
        where = match_target.get("url") or ("app " + str(match_target.get("app_id")))
        if not scored:
            if selector and len(cands) == 1:
                raise Refused("item %r is not registered for %s; refused (phishing guard)"
                              % (cands[0].get("name"), _host(where)))
            raise Refused("no vault item is registered for %s" % _host(where))
        if len(scored) > 1:
            best_strength = max(s for s, _ in scored)
            matching = [i for s, i in scored if s == best_strength]
        else:
            matching = [scored[0][1]]
        if len(matching) > 1:
            target_host = _hostname(match_target.get("url") or "")
            best_rank = min(_vault_rank(self.cfg, i, target_host) for i in matching)
            preferred = [i for i in matching if _vault_rank(self.cfg, i, target_host) == best_rank]
            if len(preferred) == 1:
                return preferred[0]
            matching = preferred
        if len(matching) > 1:
            names = ", ".join(sorted("%s (%s)" % (i.get("name"), i["id"]) for i in matching))
            raise Refused("several items match %s: %s. Pass item=<id>." % (_host(where), names))
        return matching[0]

    def _guard(self, field, t, item, element, log):
        field = (field or "password").strip()
        if field not in FIELDS and not field.startswith("field:"):
            raise Refused("field must be username, password, totp or field:<custom field name>")
        limit = int(self.cfg["max_fills_per_minute"])
        if audit.count_since("fill", 60) >= limit:
            raise Refused("rate limit: more than %d fills in the last minute" % limit)
        log.update(target_app=t.get("app_id"), target_origin=_origin(t.get("url")),
                   element_kind=t.get("element_kind"))
        match_target = {"url": t["url"], "lossy": t.get("url_lossy"), "truncated": t.get("url_truncated")} \
            if t.get("url") else {"app_id": t.get("app_id")}
        chosen = self._select(item, match_target)
        log.update(item_id=chosen["id"], item_name=chosen.get("name"), vault=chosen.get("_vault") or "personal")
        value, secret_kind = self._value(chosen, field)
        kind = t.get("element_kind")
        if secret_kind and kind != "secure" and not self.cfg.get("allow_password_in_plain_field"):
            raise Refused("a %s only goes into a masked password field; element %s is a %s field"
                          % (field, element, kind))
        if kind not in ("secure", "text"):
            raise Refused("element %s is not a text field" % element)
        return value

    def fill(self, field, app=None, element=None, item=None, window=None, tab=None, session=None):
        if element is None or (app is None and tab is None):
            raise Refused("need element and either app or tab")
        target = {"app": app, "element": element, "window": window, "tab": tab, "session": session}
        log = {"field": field, "app": app, "tab": tab, "element": element, "window": window, "selector": item,
               "caller": dict(audit.caller(), **self.client)}
        eng = self._engine(target)
        try:
            t = eng.inspect(target)
            value = self._guard(field, t, item, element, log)
            log["method"] = eng.fill(target, value, t.get("element_kind"))
            del value
            after = eng.inspect(target)
            if t.get("url") and (not after.get("url") or uri_match.base_domain(_hostname(after["url"]))
                                 != uri_match.base_domain(_hostname(t["url"]))):
                log["result"] = "filled_but_page_changed"
                audit.record("fill", **log)
                raise Refused("filled, but the page changed during the fill; check the page before continuing")
            log["result"] = "filled"
            audit.record("fill", **log)
            return "filled"
        except Refused as e:
            if "result" not in log:
                log.update(result="refused", reason=str(e))
                audit.record("fill", **log)
            raise
        except (VaultError, brave_store.BraveStoreError, targets.TargetError, totp.TotpError) as e:
            log.update(result="error", reason=str(e)[:300])
            audit.record("fill", **log)
            raise Refused(str(e))

    def resolve(self, field, facts, item=None, context=None):
        context = context or {}
        element = context.get("element")
        log = {"field": field, "app": context.get("app"), "element": element, "selector": item,
               "engine": context.get("engine", "?"), "caller": dict(audit.caller(), **self.client)}
        try:
            value = self._guard(field, facts, item, element, log)
        except Refused as e:
            log.update(result="refused", reason=str(e))
            audit.record("fill", **log)
            raise
        except (VaultError, brave_store.BraveStoreError, totp.TotpError) as e:
            log.update(result="error", reason=str(e)[:300])
            audit.record("fill", **log)
            raise Refused(str(e))
        log["result"] = "filled"
        log["method"] = "released_to_engine"
        audit.record("fill", **log)
        return value

    def _value(self, item, field):
        login = item.get("login") or {}
        if field == "username":
            v = login.get("username")
            secret = False
        elif field == "password":
            if item.get("_brave_blob") is not None:
                v = brave_store.decrypt_password(item["_brave_blob"])
            else:
                v = login.get("password")
            secret = True
        elif field == "totp":
            raw = login.get("totp")
            if not raw:
                raise Refused("item %r has no TOTP" % item.get("name"))
            try:
                if totp.seconds_left(raw) < 3:
                    time.sleep(totp.seconds_left(raw) + 0.5)
                v = totp.code(raw)
            except totp.TotpError as e:
                if str(e) != "steam":
                    raise
                if _accepts_positional(self.vault.totp_via_cli, 2):
                    v = self.vault.totp_via_cli(item["id"], item.get("_vault"))
                else:
                    v = self.vault.totp_via_cli(item["id"])
            secret = False
        else:
            name = field.split(":", 1)[1]
            f = next((x for x in item.get("fields") or [] if x.get("name") == name), None)
            if f is None:
                raise Refused("item %r has no custom field %r" % (item.get("name"), name))
            v = f.get("value")
            secret = f.get("type") == 1
        if not v:
            raise Refused("item %r has an empty %s" % (item.get("name"), field))
        return v, secret

    def status(self):
        return self.vault.status()


def _origin(url):
    p = uri_match.parse(url) if url else None
    if not p:
        return None
    return "%s://%s%s" % (p["scheme"], p["host"], ":%d" % p["port"] if p["port"] else "")


def _hostname(url):
    p = uri_match.parse(url)
    return p["host"] if p else ""


def _host(where):
    return _hostname(where) or where if "://" in str(where) else where
