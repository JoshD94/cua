export const MASK = "(sensitive)";
export const FILLED_MASK = "(sensitive, filled)";

const BUTTON_TYPES = new Set(["submit", "button", "reset", "image", "file"]);
const CHOICE_TYPES = new Set(["checkbox", "radio"]);
const MAX_LEARNED = 500;

function fold(value) {
  return String(value ?? "")
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const START = "(?<![\\p{L}\\p{N}])", END = "(?![\\p{L}\\p{N}])";
const anyOf = words => words.map(fold).join("|");

const PASSWORD = new RegExp([
  "pass ?words?", "passwd", "pwd", "pass ?phrase", "pass ?code",
  anyOf(["kata sandi", "contraseña", "senha", "mot de passe", "passwort", "kennwort", "wachtwoord", "lösenord", "hasło", "şifre", "parola", "mật khẩu", "пароль", "密码", "密碼", "口令", "パスワード", "暗証番号", "비밀번호", "รหัสผ่าน", "كلمة المرور", "סיסמה", "पासवर्ड"]),
].join("|"), "u");

const KEYWORDS = new RegExp([
  "cvv|cvc", "card ?(?:number|num)", "cc ?(?:number|num)", "cc ?exp", "security ?code", "verification ?code", "account ?number", "expir", "(?:access|auth|api|refresh|session|csrf|xsrf) ?token", "(?:api|secret|private|access) ?key", "client ?secret",
  `${START}(?:card ?(?:no|nr|code)|csc|cvn|exp ?(?:dates?|months?|years?|mm|yy|m|y)|valid ?(?:thru|through)|mm ?(?:yy|yyyy|aa|jj)|pin\\d*|pin ?(?:code|number|no)|t?otp\\d*|2fa|mfa|one ?time ?(?:code|pass\\w*|pin)|auth\\p{L}* ?code|verification ?(?:number|value)|token|secrets?|(?:recovery|backup) ?(?:code|key|phrase)|seed ?phrase|mnemonic|iban|account ?(?:no|num)|routing ?number|ssn|social security)${END}`,
  anyOf(["nomor kartu", "no kartu", "kode keamanan", "masa berlaku", "kedaluwarsa", "kode verifikasi", "kode otp", "nomor rekening",
    "número de tarjeta", "código de seguridad", "fecha de caducidad", "vencimiento", "código de verificación", "número de cuenta",
    "número do cartão", "código de segurança", "validade", "código de verificação", "número da conta",
    "numéro de carte", "code de sécurité", "date d'expiration", "code de vérification", "numéro de compte",
    "kartennummer", "prüfziffer", "sicherheitscode", "gültig bis", "ablaufdatum", "bestätigungscode", "kontonummer",
    "kaartnummer", "numero di carta", "numero carta", "codice di sicurezza", "scadenza", "codice di verifica", "kart numarası", "numer karty", "номер карты", "срок действия", "код подтверждения", "номер счета", "số thẻ", "mã xác minh",
    "卡号", "卡號", "安全码", "安全碼", "有效期", "到期日", "验证码", "驗證碼", "校验码", "银行账号", "银行账户",
    "カード番号", "セキュリティコード", "有効期限", "認証コード", "確認コード", "口座番号", "카드 번호", "카드번호", "보안 코드", "유효기간", "유효 기간", "인증번호", "인증 번호", "계좌번호"]),
].join("|"), "u");

const CC = new RegExp(`${START}cc${END}`, "u");
const SECURITY = new RegExp(`${START}security${END}`, "u");
const CODE = new RegExp(`${START}code${END}`, "u");
const PLAIN_CODE = new RegExp(`${START}(?:zip|postal|post|area|country|dial\\w*|calling|phone|promo\\w*|coupon|discount|voucher|referral|product|item|sku|language|currency|source|status|error|colou?r|bar|qr|branch|airport|department|course|tax|hs)${END}`, "u");

const digitsOf = value => /^[\d\s\-‐-―.]+$/.test(value) ? value.replace(/\D/g, "") : "";

export function luhn(digits) {
  let sum = 0;
  for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
    const d = Number(digits[i]) * (double ? 2 : 1);
    sum += d > 9 ? d - 9 : d;
  }
  return sum % 10 === 0;
}

const CARD_PREFIX = [[/^4/, [16, 19]], [/^5/, [16]], [/^2[2-7]/, [16]], [/^3[47]/, [15]], [/^3[0689]/, [14, 16]], [/^35/, [16, 17, 18, 19]], [/^6/, [16, 17, 18, 19]]];
const isCardNumber = digits => CARD_PREFIX.some(([prefix, sizes]) => sizes.includes(digits.length) && prefix.test(digits)) && luhn(digits);

export function looksLikeCard(value) {
  const digits = digitsOf(String(value ?? "").trim());
  return digits.length >= 13 && digits.length <= 19 && !/^0+$/.test(digits) && luhn(digits);
}

export function redactCards(text) {
  return String(text).replace(/(?<![\p{L}\p{N}_.])\d+(?:[  -]\d+)*(?![\p{L}\p{N}_])/gu, run => {
    if (run.length < 14) return run;
    const groups = [...run.matchAll(/\d+/g)];
    let out = "", from = 0;
    for (let i = 0; i < groups.length; i++) {
      let digits = "";
      for (let j = i; j < groups.length && j < i + 6; j++) {
        digits += groups[j][0];
        if (digits.length > 19) break;
        if (j > i && (groups[i][0].length !== 4 || (j > i + 1 && groups[j - 1][0].length < 4))) break;
        const next = groups[j + 1];
        if (next && digits.length + next[0].length <= 19 && isCardNumber(digits + next[0])) continue;
        if (!isCardNumber(digits)) continue;
        out += run.slice(from, groups[i].index) + MASK;
        from = groups[j].index + groups[j][0].length;
        i = j;
        break;
      }
    }
    return out + run.slice(from);
  });
}

export function sensitiveField(context, value, { autocomplete = "" } = {}) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (String(autocomplete).toLowerCase().split(/\s+/).some(t => /^cc-/.test(t) || t === "current-password" || t === "new-password" || t === "one-time-code")) return "strong";
  if (looksLikeCard(text)) return "strong";
  const words = fold(context);
  if (PASSWORD.test(words)) return "strong";
  if (KEYWORDS.test(words)) return "weak";
  if (CC.test(words) && /\d/.test(text) && !text.includes("@")) return "weak";
  if (SECURITY.test(words) && /^\d{3,4}$/.test(text)) return "weak";
  if (CODE.test(words) && !PLAIN_CODE.test(words) && /^\d(?:[ -]?\d){3,7}$/.test(text)) return "weak";
  return null;
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function secretPattern(secret) {
  const digits = digitsOf(secret);
  if (digits.length >= 6) return `(?<!\\d)${[...digits].join("[\\s\\-\\u2010-\\u2015.]?")}(?!\\d)`;
  const variants = new Set([secret, JSON.stringify(secret).slice(1, -1), secret.replace(/\n/g, "\\n")]);
  try { variants.add(encodeURIComponent(secret)); variants.add(encodeURIComponent(secret).replace(/%20/g, "+")); } catch {}
  const body = [...variants].map(v => v.split(/\s+/).map(escapeRegExp).join("\\s+")).join("|");
  const tail = secret.length >= 200 ? "\\S*" : "";
  return secret.length >= 8 ? `(?:${body})${tail}` : `(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`;
}

function replacer(secrets) {
  const list = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!list.length) return text => text;
  const pattern = new RegExp(list.map(secretPattern).join("|"), "gu");
  return text => text.replace(pattern, MASK);
}

const spreads = (value, strength) => strength !== "vault" && (strength === "strong" ? value.length >= 4 : value.length >= 3 && /\d/.test(value));
const lasting = (value, strength) => strength !== "vault" && value.length >= 6 && (/\d/.test(value) || (strength === "strong" && /[^\p{L}\s]|\p{Ll}\p{Lu}/u.test(value)))
  && (strength === "strong" || !/^[^\s@]+@[^\s@]+\.\p{L}{2,}$/u.test(value));

const typeOf = e => String(e.type ?? "").toLowerCase();
const isPasswordType = e => e.tag === "input" && typeOf(e) === "password";
const labelIsValue = (label, value) => value !== "" && label === value.slice(0, 120).trim();

function classify(e, { extra = () => null } = {}) {
  const value = String(e.value ?? "").trim();
  if (isPasswordType(e)) return value ? "strong" : null;
  if (!value || e.tag === "button" || (e.tag === "input" && BUTTON_TYPES.has(typeOf(e)))) return null;
  const tracked = extra(e, value);
  if (tracked) return tracked;
  if (CHOICE_TYPES.has(typeOf(e))) return looksLikeCard(value) ? "strong" : null;
  const label = String(e.label ?? "").trim();
  const context = [labelIsValue(label, value) ? "" : label, e.name, e.id, e.placeholder, e.title, e.ariaLabel].filter(Boolean).join(" | ");
  return sensitiveField(context, value, { autocomplete: e.autocomplete });
}

const NEAR_CARD = 6;
const CARD_FIELD = new RegExp(`cc ?(?:number|num)|card ?(?:number|num)|${START}card ?no${END}`, "u");

export function sanitizeSnapshot(snap, { extra, scrub = text => text, onSecret = () => {} } = {}) {
  if (!snap || typeof snap !== "object") return snap;
  const elements = snap.elements ?? [];
  const strengths = elements.map(e => e.sensitive ? null : classify(e, { extra }));
  const cards = elements.flatMap((e, i) => e.tag === "input" && (looksLikeCard(e.value) || CARD_FIELD.test(fold([e.name, e.id, e.label, e.autocomplete].filter(Boolean).join(" | ")))) ? [i] : []);
  if (cards.length) elements.forEach((e, i) => {
    if (strengths[i] || e.sensitive || e.tag !== "input" || CHOICE_TYPES.has(typeOf(e)) || BUTTON_TYPES.has(typeOf(e))) return;
    if (/^(?:\d{3,4}|\d{1,2}\s*[/-]\s*(?:\d{2}|\d{4}))$/.test(String(e.value ?? "").trim()) && cards.some(c => Math.abs(c - i) <= NEAR_CARD)) strengths[i] = "weak";
  });
  const local = [];
  elements.forEach((e, i) => {
    if (!strengths[i] || e.tag === "select") return;
    const value = String(e.value).trim();
    if (spreads(value, strengths[i])) local.push(value);
    if (lasting(value, strengths[i])) onSecret(value);
  });
  const hide = replacer(local), hideLong = replacer(local.filter(v => v.length >= 6));
  const clean = text => typeof text === "string" ? redactCards(scrub(hide(text))) : text;
  return {
    ...snap,
    ...(snap.title !== undefined ? { title: clean(snap.title) } : {}),
    ...(snap.text !== undefined ? { text: clean(snap.text) } : {}),
    ...(snap.elements ? { elements: elements.map((e, i) => {
      const value = String(e.value ?? "").trim();
      const raw = String(e.label ?? "").trim();
      const hidden = strengths[i] !== null;
      const label = e.label === undefined ? {} : { label: hidden && labelIsValue(raw, value) ? "" : redactCards(scrub(hideLong(String(e.label)))) };
      if (!hidden) return { ...e, ...label, ...(typeof e.value === "string" && e.value ? { value: redactCards(scrub(e.value)) } : {}) };
      const { value: _, ...rest } = e;
      return { ...rest, ...label, filled: true, ...(isPasswordType(e) ? {} : { sensitive: true }) };
    }) } : {}),
  };
}

const ENTRY = /^(\t*)(\d+) (.*)$/;
const FOCUSED = /^(The focused UI element is )(\d+) (.*)(\.)$/;
const SELECTED = /^Selected text: \[(.*)\]$/s;
const VALUE = /^(.*?)(,? Value: )(.*?)((?:, | )(?:Placeholder|Secondary Actions): .*)?$/;
const AREA = /^(text entry area(?: \([^)]*\))?)( .*?)((?:, | )(?:Placeholder|Secondary Actions): .*)?$/;
const FIELD_ROLE = /^(?:secure text field|search text field|text field|text entry area|text area|combo box|pop up button|date field|stepper)/;
const bare = text => text.replace(FIELD_ROLE, "").replace(/\([^)]*\)/g, "").replace(/\bID: \S+/g, "").replace(/[\s,]+/g, "");

export function maskAppState(text, { extra = () => null, scrub = t => t, onSecret = () => {} } = {}) {
  const source = String(text ?? "");
  const local = [];
  const found = (value, strength) => {
    if (spreads(value, strength)) local.push(value);
    if (lasting(value, strength)) onSecret(value);
  };
  const maskedAt = new Set();
  let previous = { indent: "", body: "" };
  const body = (line, indent, index) => {
    const area = AREA.exec(line);
    const match = area ? null : VALUE.exec(line);
    const beside = own => !bare(own) && previous.indent === indent && /^text /.test(previous.body) ? previous.body.slice(5) : "";
    if (area) {
      const [, head, content, tail = ""] = area;
      const named = /^ (?:Description|ID|Help): .{0,60}/.exec(content)?.[0] ?? "";
      const value = content.trim();
      const strength = extra(null, value) ?? (maskedAt.has(index) ? "weak" : null) ?? sensitiveField(`${named} ${tail} ${beside("")}`, value);
      if (!strength) return line;
      maskedAt.add(index);
      found(value.replace(/^(?:Description|ID|Help): \S+ /, ""), strength);
      return `${head} ${FILLED_MASK}${tail}`;
    }
    if (!match || !match[3]) return line;
    const [, head, , value, tail = ""] = match;
    const strength = extra(null, value) ?? (maskedAt.has(index) ? "weak" : null) ?? (FIELD_ROLE.test(line) ? sensitiveField(`${head} ${/Placeholder: (.*)/.exec(tail)?.[1] ?? ""} ${beside(head)}`, value) : looksLikeCard(value) ? "strong" : null);
    if (!strength) return line;
    maskedAt.add(index);
    if (!/^pop up button/.test(line)) found(value, strength);
    return `${head} ${FILLED_MASK}${tail}`;
  };
  const lines = source.split("\n").map(line => {
    const entry = ENTRY.exec(line);
    if (entry) {
      const out = { prefix: `${entry[1]}${entry[2]} `, body: body(entry[3], entry[1], entry[2]) };
      previous = { indent: entry[1], body: entry[3] };
      return out;
    }
    const focused = FOCUSED.exec(line);
    if (focused) {
      previous = { indent: "", body: "" };
      return { prefix: `${focused[1]}${focused[2]} `, body: `${body(focused[3], "", focused[2])}${focused[4]}` };
    }
    return /^(?:App|window_id)=/.test(line) ? { prefix: line, body: "" } : { prefix: "", body: line };
  });
  const hide = replacer(local);
  return lines.map(({ prefix, body: rest }) => {
    const selected = SELECTED.exec(rest)?.[1];
    if (selected && local.some(v => v.includes(selected) || selected.includes(v))) return `Selected text: [${MASK}]`;
    return prefix + redactCards(scrub(hide(rest)));
  }).join("\n");
}

const TEXT_ROLE = /text ?(?:field|area|entry)|combo ?box/i;
const opaque = value => value.length >= 8 && /^[^\s@]+$/.test(value) && /\d/.test(value) && /\p{L}/u.test(value) && !/:\/\/|\.\p{L}{2,}/u.test(value);

function maskMatches(text, queried, { extra, scrub, onSecret }) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(parsed?.matches)) return null;
  parsed.matches = parsed.matches.map(match => {
    const value = String(match.value ?? "").trim();
    const title = match.title === match.value ? "" : match.title;
    const labels = [title, match.description, match.placeholder, match.identifier].filter(Boolean);
    const strength = !value ? null : extra(null, value) ?? (TEXT_ROLE.test(match.role ?? "")
      ? sensitiveField([...labels, value.toLowerCase().includes(String(queried ?? "").toLowerCase()) ? "" : queried].join(" | "), value) ?? (!labels.length && opaque(value) ? "weak" : null)
      : looksLikeCard(value) ? "strong" : null);
    if (strength && lasting(value, strength)) onSecret(value);
    const out = strength ? { ...match, value: FILLED_MASK, ...(match.title === match.value ? { title: undefined } : {}) } : match;
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, typeof v === "string" && k !== "role" ? redactCards(scrub(v)) : v]));
  });
  return JSON.stringify(parsed);
}

const originOf = url => { try { return new URL(url).origin; } catch { return String(url ?? ""); } };
const fieldKey = (url, e) => JSON.stringify(e.id || e.name ? [originOf(url), e.tag, e.id ?? "", e.name ?? ""] : [String(url).split(/[?#]/)[0], e.tag, e.index, e.label ?? ""]);
const PLAIN_OCU = new Set(["list_apps", "window_list", "window_capture", "window_record", "release_apps"]);

export function createShield() {
  const vault = new Set();
  const secrets = new Set();
  const filled = new Map();
  const passwordFields = new Map();
  let hide = null;

  function learn(value) {
    const text = String(value ?? "").trim();
    if (!text || secrets.has(text)) return;
    secrets.add(text);
    if (secrets.size > MAX_LEARNED) secrets.delete(secrets.values().next().value);
    hide = null;
  }
  const scrub = text => (hide ??= replacer([...vault, ...secrets]))(String(text));
  const scrubAll = text => redactCards(scrub(text));

  function credential(scope, field, value) {
    const text = String(value ?? "").trim();
    if (!text) return;
    if (!filled.has(scope)) filled.set(scope, new Set());
    filled.get(scope).add(text);
    if (field !== "username" && text.length >= 4) { vault.add(text); hide = null; }
  }

  const wasFilled = (scope, value) => {
    const compact = digitsOf(value);
    for (const secret of filled.get(scope) ?? []) {
      if (value === secret || (value.length >= 4 && secret.startsWith(value)) || (compact && compact === digitsOf(secret))) return true;
    }
    return false;
  };

  function tabOptions(tabId, url) {
    const masked = passwordFields.get(tabId) ?? new Set();
    return {
      scrub,
      onSecret: learn,
      extra: (e, value) => {
        if (wasFilled(`tab:${tabId}`, value)) return "vault";
        return masked.has(fieldKey(url, { ...e, label: labelIsValue(String(e.label ?? "").trim(), value) ? "" : e.label })) ? "strong" : null;
      },
    };
  }

  function cleanTab(params, result) {
    if (!result || typeof result !== "object") return result;
    const { tabId } = params;
    if (Array.isArray(result.elements)) {
      for (const e of result.elements) {
        if (!isPasswordType(e)) continue;
        if (!passwordFields.has(tabId)) passwordFields.set(tabId, new Set());
        passwordFields.get(tabId).add(fieldKey(result.url, e));
      }
      return sanitizeSnapshot(result, tabOptions(tabId, result.url));
    }
    const out = { ...result };
    if (params.action === "read") delete out.value;
    if (typeof out.text === "string") out.text = scrubAll(out.text);
    for (const key of ["clicked", "filled", "selected", "checked"]) {
      if (out[key] && typeof out[key] === "object") out[key] = sanitizeSnapshot({ elements: [out[key]] }, tabOptions(tabId, result.url)).elements[0];
    }
    return out;
  }

  function cleanApp(name, params, result) {
    if (PLAIN_OCU.has(name) || !Array.isArray(result?.content)) return result;
    const options = { scrub, onSecret: learn, extra: (_, value) => (wasFilled(`app:${params.app}`, value) ? "vault" : null) };
    return { ...result, content: result.content.map(item => {
      if (item?.type !== "text" || typeof item.text !== "string") return item;
      return { ...item, text: (name === "query" ? maskMatches(item.text, params.text, options) : null) ?? maskAppState(item.text, options) };
    }) };
  }

  return {
    credential,
    clean(method, params = {}, result) {
      if (method === "obu:quietAction") return cleanTab(params, result);
      if (method.startsWith("ocu:")) return cleanApp(method.slice(4), params, result);
      return result;
    },
    cleanOutput(result) {
      if (!Array.isArray(result?.content)) return result;
      return { ...result, content: result.content.map(item => item?.type === "text" && typeof item.text === "string" ? { ...item, text: scrubAll(item.text) } : item) };
    },
  };
}
