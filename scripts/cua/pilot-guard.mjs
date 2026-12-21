import { typingUnits } from "./keys.mjs";
import { CONFIRM_LABEL_SOURCE, MONEY_FIELD_SOURCE, destructiveShortcut, needsConfirmLabel, parseKeySpec } from "../skydive/schema.mjs";

export { CONFIRM_LABEL_SOURCE, needsConfirmLabel };
const VAULT_APP_RE = /bitwarden|1password|agilebits|keychain|lastpass|dashlane|keepass|enpass|com\.apple\.passwords|^passwords$/i;
const VAULT_HOST_RE = /(^|\.)(bitwarden\.(com|eu)|1password\.(com|eu|ca)|lastpass\.com|dashlane\.com|keepersecurity\.(com|eu)|passwords\.google\.com)$/i;
const VAULT_PAGE_RE = /^(chrome|brave|edge|about):\/*(password-manager|settings\/(passwords|autofill))/i;
const APP_CONTROL_ROLES = new Set(["AXButton", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle"]);
const APP_EDIT_ROLES = new Set(["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]);
const UNLABELLED = "unlabelled control";
const UNREADABLE = "unreadable area";
const TEXT_BOX_ENTER = "enter in a text box";
const FOCUS_MOVED = "focus left the field the text started in";
const FOCUS_HELD = "globalThis.cuaFocusHeld?.() === true";
const APP_TEXT_CAP = 200;
const LINE_BREAKS = /\r\n|[\r\v\f\u0085\u2028\u2029]/g;
const MONEY_FIELD_RE = new RegExp(MONEY_FIELD_SOURCE, "i");

const clean = value => String(value ?? "").replace(/\s+/g, " ").trim();
const short = value => clean(value).slice(0, 80);

export function isVaultApp(...names) {
  return names.some(name => VAULT_APP_RE.test(clean(name)));
}

export function isVaultUrl(url) {
  const text = clean(url);
  if (VAULT_PAGE_RE.test(text)) return true;
  try { return VAULT_HOST_RE.test(new URL(text).hostname); } catch { return false; }
}

const flagsOf = from => ({ ...(from?.money === true ? { money: true } : {}), ...(from?.cut === true ? { cut: true } : {}) });
const ask = (label, reason, from) => ({ reason, label: clean(label), confirmable: true, ...flagsOf(from) });
const refuse = reason => ({ reason, label: "", confirmable: false });

function judgeControl(control, what) {
  if (control.unreadable) return ask(UNREADABLE, `${what} cannot be read (${control.unreadable})`);
  if (needsConfirmLabel(control.label)) return ask(control.label, `${what} is "${short(control.label)}", a send, post, pay or delete class control`, control);
  if (control.control && !clean(control.label)) {
    if (needsConfirmLabel(control.hints)) return ask(control.hints, `${what} has no label and its markup says "${short(control.hints)}"`, control);
    return ask(UNLABELLED, `${what} is a button or link with no readable label`);
  }
  return null;
}

function judgeFocused(focus, how) {
  if (focus.unreadable) return ask(UNREADABLE, `${how} goes to a part of the screen that cannot be read (${focus.unreadable})`);
  if (focus.none || focus.editable) return null;
  return judgeControl(focus, `the focused control that ${how} would activate`);
}

function judgeEnter(focus, how) {
  const verdict = judgeFocused(focus, how);
  if (verdict) return verdict;
  if (needsConfirmLabel(focus.submit)) return ask(focus.submit, `${how} would trigger "${short(focus.submit)}"`, focus);
  if (focus.hasSubmit && !focus.submit) return ask(UNLABELLED, `${how} would trigger a form button with no readable label`);
  const near = (focus.nearby ?? []).find(needsConfirmLabel);
  if (near) return ask(near, `${how} next to "${short(near)}" would trigger it`, focus);
  if (focus.multiline) return ask(TEXT_BOX_ENTER, `${how} in a multi-line text box can send what was typed (use shift+Enter for a new line)`, focus);
  return null;
}

function judgeKey(spec, focusOf) {
  const { key, mods, canonical, error } = parseKeySpec(spec);
  if (error) return refuse(`the key ${JSON.stringify(spec.slice(0, 40))} cannot be read exactly, so it was not sent (spell a key like "Return", "space", "Tab", "cmd+a" or "shift+Down")`);
  const kind = destructiveShortcut(spec);
  if (kind) {
    const reason = `${canonical} is a ${kind} shortcut`;
    return focusOf().then(focus => ask(canonical, reason, focus.unreadable ? { cut: true } : focus), () => ask(canonical, reason, { cut: true }));
  }
  if (key === "space") return focusOf().then(focus => judgeFocused(focus, "Space"));
  if (key === "enter") {
    return focusOf().then(focus => {
      if (mods.size === 1 && mods.has("shift") && focus.editable && focus.multiline) return null;
      return judgeEnter(focus, "Enter");
    });
  }
  if (key === "backspace" || key === "forwarddelete") {
    return focusOf().then(focus => {
      if (focus.unreadable) return ask(UNREADABLE, `the delete key goes to a part of the screen that cannot be read (${focus.unreadable})`);
      if (focus.none || focus.editable) return null;
      return ask("delete key", "the delete key outside a text field can delete the selected item", focus);
    });
  }
  return null;
}

export async function judgeAction(action, args, lookup) {
  const facts = async () => {
    let found;
    try { found = await lookup(); }
    catch (error) { throw new Error(`the control could not be read (${String(error?.message ?? error)})`); }
    if (!found || typeof found !== "object" || found.error) throw new Error(`the control could not be read (${found?.error ?? "no answer"})`);
    if (found.vault) throw new Error("the pilot never works inside a password manager");
    return found;
  };
  const focusOf = async () => {
    const { focus } = await facts();
    if (!focus || typeof focus !== "object") throw new Error("the focused control could not be read");
    return focus;
  };
  try {
    if (action === "click") {
      const { hit } = await facts();
      if (!hit || typeof hit !== "object") return refuse("nothing readable is under the pointer");
      return judgeControl(hit, "the control under the pointer");
    }
    if (action === "press_key") return await judgeKey(String(args?.key ?? ""), focusOf);
    if (action === "type_text") {
      const text = String(args?.text ?? "").replace(LINE_BREAKS, "\n");
      const focus = await focusOf();
      if (focus.secret) return refuse("typing into a password, one-time-code or card field is never allowed");
      if (focus.unreadable) return refuse(`the field that would receive the text cannot be read (${focus.unreadable})`);
      if (!focus.none && !focus.editable) return refuse("focus is not on a text field, so the typed text would act as key presses on whatever has focus (click the field first; a single key belongs in press_key)");
      if (/[\t\n]\t*[^\t]/.test(text)) return refuse("the typed text goes on after a tab or line break, where focus may have moved to a control that was not checked (type up to there, then send the rest as its own action)");
      return text.includes("\n") ? judgeEnter(focus, "the line break in the typed text") : null;
    }
    return null;
  } catch (error) {
    return refuse(String(error?.message ?? error));
  }
}

function appEntryLabel(entry) {
  return clean([entry?.title, entry?.description, entry?.help, entry?.role === "AXStaticText" ? entry?.value : ""].filter(Boolean).join(" "));
}

const appTexts = entry => [entry?.title, entry?.description, entry?.help, entry?.value].map(value => String(value ?? ""));
const appCut = (...texts) => texts.some(text => text.length >= APP_TEXT_CAP);
const appMoney = (...texts) => MONEY_FIELD_RE.test(texts.join(" "));

function appControl(chain) {
  if (!Array.isArray(chain) || !chain.length) return null;
  const texts = chain.flatMap(appTexts);
  const flags = flagsOf({ money: appMoney(...texts), cut: appCut(...texts) });
  const at = chain.slice(0, 5).findIndex(entry => APP_CONTROL_ROLES.has(entry?.role));
  if (at >= 0) return { control: true, label: clean(chain.slice(0, at + 1).map(appEntryLabel).join(" ")), hints: "", ...flags };
  const own = appEntryLabel(chain[0]);
  return { control: false, label: own.length <= 60 ? own : "", hints: "", ...flags };
}

export function appFacts(raw, wantsHit) {
  if (!raw || typeof raw !== "object") return { error: "no answer from the app" };
  const facts = { vault: isVaultApp(raw.bundle_id) };
  if (wantsHit) {
    facts.hit = raw.hit_error ? { unreadable: clean(raw.hit_error) }
      : appControl(raw.hit) ?? { unreadable: "no accessibility element at that point" };
  }
  const chain = Array.isArray(raw.focused) ? raw.focused : null;
  if (!chain) return { ...facts, focus: null };
  const first = chain[0];
  const editable = Boolean(first) && APP_EDIT_ROLES.has(first.role);
  const described = (!editable && appControl(chain)) || { control: false, label: "" };
  const submit = String(raw.default_button ?? "");
  const nearby = Array.isArray(raw.nearby_buttons) ? raw.nearby_buttons.map(String) : [];
  const texts = [...chain.flatMap(appTexts), submit, ...nearby];
  facts.focus = {
    none: !first,
    editable,
    multiline: first?.role === "AXTextArea",
    secret: chain.some(entry => entry?.secure === true),
    control: described.control,
    label: described.label,
    hints: "",
    submit: clean(submit),
    nearby: nearby.map(clean).filter(Boolean),
    ...flagsOf({ money: appMoney(...texts), cut: appCut(...texts) }),
  };
  return facts;
}

export function pageGuardFacts(point, labelSource, moneySource) {
  const CONTROL = "button, a[href], input[type=submit], input[type=button], input[type=image], input[type=reset], summary, [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=tab], [role=switch], [onclick]";
  const VALUE_OK = "button, input[type=submit], input[type=button], input[type=reset]";
  const SECRET_HINT = /current-password|new-password|one-time-code|cc-number|cc-csc/i;
  const TEXT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "time", "week"]);
  const labelRe = new RegExp(labelSource, "i");
  const moneyRe = new RegExp(moneySource, "i");
  const clean = value => String(value ?? "").replace(/\s+/g, " ").trim();
  const up = node => node.parentElement ?? node.getRootNode?.()?.host ?? null;
  const frameDoc = frame => { try { return frame.contentDocument; } catch { return null; } };
  const isFrame = el => el.tagName === "IFRAME" || el.tagName === "FRAME";
  const isPlugin = el => el.tagName === "OBJECT" || el.tagName === "EMBED";
  const attr = (el, name) => el.getAttribute?.(name) ?? "";
  const labelOf = el => {
    const root = el.getRootNode?.();
    const named = attr(el, "aria-labelledby").split(/\s+/).filter(Boolean).map(id => root?.getElementById?.(id)?.textContent ?? "").join(" ");
    const inner = [...el.querySelectorAll("img[alt], svg title, [aria-label], [title]")]
      .map(node => attr(node, "aria-label") || attr(node, "alt") || attr(node, "title") || (node.tagName.toLowerCase() === "title" ? node.textContent : "")).join(" ");
    return clean([attr(el, "aria-label"), named, el.innerText || el.textContent, el.matches(VALUE_OK) ? el.value : "", attr(el, "title"), attr(el, "alt"), inner].filter(Boolean).join(" "));
  };
  const hintsOf = el => {
    const href = attr(el, "href").split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? "";
    const cls = typeof el.className === "string" ? el.className : el.className?.baseVal ?? "";
    return clean([el.id, attr(el, "name"), attr(el, "data-testid"), attr(el, "data-action"), attr(el, "formaction"), href, cls].join(" ")
      .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " "));
  };
  const controlOf = el => { for (let node = el; node; node = up(node)) if (node.matches?.(CONTROL)) return node; return null; };
  const fieldText = node => [attr(node, "name"), node.id, attr(node, "placeholder"), attr(node, "aria-label"), attr(node, "autocomplete"), ...[...(node.labels ?? [])].map(label => label.innerText || label.textContent)].join(" ");
  const flowOf = el => {
    let box = el.form ?? el.closest?.("form") ?? null;
    if (!box) for (let node = up(el), depth = 0; node && depth < 4 && node !== node.ownerDocument?.body && node !== node.ownerDocument?.documentElement; depth++, node = up(node)) box = node;
    if (!box) return false;
    const fields = box.tagName === "FORM" ? [...Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(box)] : [...box.querySelectorAll("input, select, textarea")];
    return moneyRe.test(fields.map(fieldText).join(" "));
  };
  const describe = el => {
    const control = controlOf(el);
    if (control) { const label = labelOf(control); return { control: true, label, hints: hintsOf(control), money: moneyRe.test(label) || flowOf(control) }; }
    const own = clean(el.innerText || el.textContent);
    return { control: false, label: own.length <= 60 ? own : "", hints: "" };
  };
  const hitAt = ([px, py]) => {
    let doc = document, x = px, y = py, el = doc.elementFromPoint(x, y);
    for (let i = 0; el && i < 24; i++) {
      const inner = el.shadowRoot?.elementFromPoint(x, y);
      if (inner && inner !== el) { el = inner; continue; }
      if (isPlugin(el)) return { unreadable: "embedded plugin content" };
      if (!isFrame(el)) break;
      const next = frameDoc(el);
      if (!next) return { unreadable: "cross-origin frame" };
      const box = el.getBoundingClientRect();
      x -= box.left + el.clientLeft; y -= box.top + el.clientTop; doc = next; el = doc.elementFromPoint(x, y);
    }
    return el ? describe(el) : null;
  };
  const activeNow = () => {
    let el = document.activeElement;
    for (let i = 0; el && i < 24; i++) {
      if (el.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue; }
      if (isPlugin(el)) return { unreadable: "embedded plugin content" };
      if (!isFrame(el)) break;
      const next = frameDoc(el);
      if (!next) return { unreadable: "cross-origin frame" };
      el = next.activeElement;
    }
    return { el };
  };
  const submitterOf = form => {
    if (!form) return null;
    const listed = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form);
    const buttons = [...listed].filter(node => (node.tagName === "BUTTON" || node.tagName === "INPUT") && node.type === "submit");
    const images = [...(form.getRootNode?.() ?? document).querySelectorAll("input[type=image]")].filter(node => node.form === form);
    return [...buttons, ...images].sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1))[0] ?? null;
  };
  const focusNow = ({ el, unreadable }) => {
    if (unreadable) return { unreadable };
    if (!el || el === el.ownerDocument.body || el === el.ownerDocument.documentElement) return { none: true, editable: false, multiline: false, secret: false, control: false, label: "", hints: "", submit: "", nearby: [] };
    const tag = el.tagName;
    const type = tag === "INPUT" ? attr(el, "type").toLowerCase() : "";
    const role = attr(el, "role").toLowerCase();
    const textInput = tag === "INPUT" && TEXT_TYPES.has(type);
    const multiline = tag === "TEXTAREA" || el.isContentEditable === true;
    const editable = textInput || multiline || role === "textbox" || role === "searchbox" || role === "combobox";
    const described = editable ? { control: false, label: "", hints: "", money: flowOf(el) } : describe(el);
    const submitter = submitterOf(el.form ?? el.closest?.("form"));
    const nearby = [];
    if (editable && !submitter) {
      let node = up(el);
      for (let depth = 0; node && depth < 4 && !nearby.length && node !== node.ownerDocument?.body; depth++, node = up(node)) {
        const buttons = [...node.querySelectorAll("button, [role=button], input[type=submit]")];
        if (buttons.length > 40) break;
        for (const button of buttons) { const label = labelOf(button); if (labelRe.test(label)) { nearby.push(label); break; } }
      }
    }
    return {
      none: false, editable, control: described.control,
      multiline: multiline || (role === "textbox" && tag !== "INPUT"),
      secret: type === "password" || SECRET_HINT.test(attr(el, "autocomplete")),
      label: described.label, hints: described.hints,
      submit: submitter ? labelOf(submitter) || hintsOf(submitter) : "",
      hasSubmit: Boolean(submitter),
      nearby,
      money: described.money === true || moneyRe.test([described.label, submitter ? labelOf(submitter) : "", ...nearby].join(" ")),
    };
  };
  const started = activeNow();
  globalThis.cuaFocusHeld = () => !started.unreadable && activeNow().el === started.el;
  return { url: location.href, hit: point ? hitAt(point) : undefined, focus: focusNow(started) };
}

export async function readPageFacts(send, point) {
  const tree = await send("Page.getFrameTree", {});
  const world = await send("Page.createIsolatedWorld", { frameId: tree?.frameTree?.frame?.id, worldName: "cua-guard" });
  if (!Number.isInteger(world?.executionContextId)) return { error: "no isolated page context" };
  const expression = `(${pageGuardFacts})(${JSON.stringify(point ?? null)}, ${JSON.stringify(CONFIRM_LABEL_SOURCE)}, ${JSON.stringify(MONEY_FIELD_SOURCE)})`;
  const result = await send("Runtime.evaluate", { expression, contextId: world.executionContextId, returnByValue: true });
  if (result?.exceptionDetails) return { error: "the page check threw" };
  const facts = result?.result?.value;
  if (!facts || typeof facts !== "object") return { error: "the page check returned nothing" };
  return { ...facts, vault: isVaultUrl(facts.url), context: world.executionContextId };
}

const stopped = (typed, total, why) => ({ ok: false, typed, error: `typed ${typed} of ${total} characters, then stopped: ${why}. Look at the screen, then send the rest as its own action` });

export async function typeWatched(text, context, batch, first = []) {
  const units = typingUnits(text);
  const total = units.reduce((sum, unit) => sum + unit.text.length, 0);
  if (!units.length) return { ok: true, typed: 0 };
  if (!Number.isInteger(context)) return stopped(0, total, "the focused field was not checked");
  const probe = { method: "Runtime.evaluate", params: { expression: FOCUS_HELD, contextId: context, returnByValue: true } };
  const send = async commands => {
    try { return { held: (await batch([...commands, probe])).at(-1)?.result?.value === true }; }
    catch (error) { return { failed: String(error?.message ?? error) }; }
  };
  let typed = 0;
  let state = await send(first);
  if (!state.held) return stopped(0, total, state.failed ? `focus could not be checked (${state.failed})` : FOCUS_MOVED);
  for (const [at, unit] of units.entries()) {
    state = await send(unit.commands);
    const last = at === units.length - 1;
    if (state.failed && !/context/i.test(state.failed)) return stopped(typed, total, `the page stopped answering (${state.failed})`);
    typed += unit.text.length;
    if (!last && !state.held) return stopped(typed, total, state.failed ? "the page changed" : FOCUS_MOVED);
  }
  return { ok: true, typed };
}

const focusMark = raw => JSON.stringify(Array.isArray(raw?.focused) ? raw.focused.map(entry => [entry?.role, entry?.subrole, entry?.title, entry?.description, entry?.help, entry?.secure === true]) : null);

export async function typeAppWatched(text, { start, asked, look, send }) {
  const pieces = text.match(/\r\n[^ \t\r\n]*|[ \t\r\n][^ \t\r\n]*|[^ \t\r\n]+/g) ?? [];
  const mark = focusMark(start);
  let typed = 0;
  let result = "ok";
  for (const piece of pieces) {
    if (typed > 0) {
      let raw;
      const verdict = await judgeAction("type_text", { text: piece }, async () => appFacts(raw = await look(), false));
      const held = verdict && !(verdict.confirmable && asked && verdict.label === asked);
      const why = held ? verdict.reason : focusMark(raw) === mark ? null : FOCUS_MOVED;
      if (why) return stopped(typed, text.length, why);
    }
    result = await send(piece);
    typed += piece.length;
  }
  return result;
}
