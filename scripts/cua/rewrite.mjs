const BLOCK_OWNERS = new Set(["if", "for", "while", "switch", "catch", "with", "await"]);
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const REGEX_AFTER_PUNCT = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const WORD = /[A-Za-z0-9_$]/;

export const RETURN_SLOT = "__cuaReturn";
const AsyncFunction = (async () => {}).constructor;

function compiles(code) {
  try { new AsyncFunction(code); return true; } catch { return false; }
}

function skipString(code, i) {
  const quote = code[i];
  for (i++; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (code[i] === quote || code[i] === "\n") return i + 1;
  }
  return i;
}

function skipTemplate(code, i) {
  for (; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (code[i] === "`") return { end: i + 1, open: false };
    else if (code[i] === "$" && code[i + 1] === "{") return { end: i + 2, open: true };
  }
  return { end: i, open: false };
}

function skipRegex(code, i) {
  let inClass = false;
  for (i++; i < code.length; i++) {
    const c = code[i];
    if (c === "\\") i++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) { i++; break; }
    else if (c === "\n") return i;
  }
  while (i < code.length && WORD.test(code[i])) i++;
  return i;
}

function nextSignificant(code, i, blank = /[ \t\r]/) {
  for (; i < code.length; i++) {
    if (code[i] === "/" && code[i + 1] === "/") { const nl = code.indexOf("\n", i); return { char: "\n", at: nl < 0 ? code.length : nl }; }
    if (!blank.test(code[i])) return { char: code[i], at: i };
  }
  return { char: "", at: code.length };
}

function scan(code) {
  const edits = [];
  const awaitEdits = [];
  const catches = [];
  const stack = [];
  let fnDepth = 0, prev = null, prevWord = null, closedOwner = null, newline = false, returns = false;
  let wordAt = -1, wordMember = false, closedAt = -1, functionAt = -1, arrowAt = null, stmtAt = 0;
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (c === "\n") { newline = true; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (stack.length === 0 && (prev === null || prev === ";" || prev === "}" || (newline && WORD.test(c) && !REGEX_AFTER_PUNCT.has(prev)))) stmtAt = i;
    if (c === "/" && code[i + 1] === "/") { const nl = code.indexOf("\n", i); i = nl < 0 ? code.length : nl; continue; }
    if (c === "/" && code[i + 1] === "*") { const end = code.indexOf("*/", i + 2); i = end < 0 ? code.length : end + 2; continue; }
    if (c === "'" || c === "\"") { i = skipString(code, i); prev = "str"; prevWord = null; newline = false; continue; }
    if (c === "`") {
      const t = skipTemplate(code, i + 1);
      if (t.open) stack.push({ ch: "${", fn: false });
      i = t.end; prev = "str"; prevWord = null; newline = false; continue;
    }
    if (c === "/" && (prev === null || REGEX_AFTER_PUNCT.has(prev) || prev === "=>" || REGEX_AFTER_WORD.has(prevWord))) {
      i = skipRegex(code, i); prev = "re"; prevWord = null; newline = false; continue;
    }
    if (WORD.test(c)) {
      let j = i;
      while (j < code.length && WORD.test(code[j])) j++;
      const word = code.slice(i, j);
      const member = prev === "." || prev === "?.";
      const statementStart = prev === null || prev === ";" || prev === "}" || newline;
      if (!member && stack.length === 0 && statementStart && (word === "const" || word === "let")) {
        const next = nextSignificant(code, j, /\s/);
        if (/[A-Za-z_$[{]/.test(next.char)) edits.push({ at: i, length: word.length, text: "var" });
      }
      if (!member && fnDepth === 0 && word === "return") {
        const next = nextSignificant(code, j);
        const bare = next.char === "" || next.char === "\n" || next.char === ";" || next.char === "}";
        edits.push({ at: i, length: word.length, text: bare ? `throw ${RETURN_SLOT} = void 0` : `throw ${RETURN_SLOT} =` });
        returns = true;
      }
      if (!member && fnDepth === 0 && word === "catch") catches.push(i);
      if (!member && word === "function") functionAt = i;
      if (!member && word === "await" && fnDepth > 0) awaitEdits.push(...asyncFix(stack));
      wordAt = i; wordMember = member;
      prev = word; prevWord = word; newline = false; i = j; continue;
    }
    if (c === "=" && code[i + 1] === ">") {
      const at = prev === ")" ? closedAt : prev !== null && WORD.test(prev[0]) ? wordAt : -1;
      arrowAt = at >= 0 ? { at, async: /\basync\s*$/.test(code.slice(0, at)) } : null;
      prev = "=>"; prevWord = null; newline = false; i += 2; continue;
    }
    if (c === "?" && code[i + 1] === "." && !/[0-9]/.test(code[i + 2] ?? "")) { prev = "?."; prevWord = null; newline = false; i += 2; continue; }
    if (c === "(" || c === "[") {
      const call = c === "(" && prevWord !== null && wordMember ? { name: prevWord, at: wordAt, stmtAt: stack.length === 0 ? stmtAt : null } : null;
      stack.push({ ch: c, fn: false, owner: c === "(" ? prevWord : null, at: i, call });
    } else if (c === "{") {
      const arrow = prev === "=>";
      const fn = arrow || (prev === ")" && closedOwner !== null && !BLOCK_OWNERS.has(closedOwner));
      let asyncAt = null, isAsync = false;
      if (arrow && arrowAt) ({ at: asyncAt, async: isAsync } = arrowAt);
      if (!arrow && fn && functionAt >= 0 && /^function\b[\s\w$*]*$/.test(code.slice(functionAt, closedAt))) {
        asyncAt = functionAt;
        isAsync = /\basync\s*$/.test(code.slice(0, functionAt));
      }
      stack.push({ ch: c, fn, asyncAt, async: isAsync, parent: stack.at(-1), grand: stack.at(-2) });
      if (fn) fnDepth++;
    } else if (c === ")" || c === "]" || c === "}") {
      const frame = stack.pop();
      if (frame?.fn) fnDepth--;
      if (c === ")") { closedOwner = frame?.owner ?? null; closedAt = frame?.at ?? -1; }
      if (c === "}" && frame?.ch === "${") {
        const t = skipTemplate(code, i + 1);
        if (t.open) stack.push({ ch: "${", fn: false });
        i = t.end; prev = "str"; prevWord = null; newline = false; continue;
      }
    }
    prev = c; prevWord = null; newline = false; i++;
  }
  if (returns) {
    for (const at of catches) {
      const rest = code.slice(at);
      const named = /^catch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{/.exec(rest);
      if (named) { edits.push({ at: at + named[0].length, length: 0, text: ` if (${named[1]} === ${RETURN_SLOT}) throw ${named[1]};` }); continue; }
      const bare = /^catch\s*\{/.exec(rest);
      if (bare) edits.push({ at, length: bare[0].length, text: `catch (__cuaCaught) { if (__cuaCaught === ${RETURN_SLOT}) throw __cuaCaught;` });
    }
  }
  return { edits, awaitEdits, returns };
}

export const EACH = "__cuaEach";

function asyncFix(stack) {
  const frame = stack.findLast(f => f.fn);
  if (!frame || frame.async || frame.asyncAt === null) return [];
  const parent = frame.parent?.call, grand = frame.grand?.call;
  if (parent?.name === "forEach" && parent.stmtAt !== null) {
    frame.async = true;
    return [{ at: parent.stmtAt, length: 0, text: "await " }, { at: parent.at, length: "forEach".length, text: EACH }, { at: frame.asyncAt, length: 0, text: "async " }];
  }
  if (parent?.name === "map" && grand?.name === "all") {
    frame.async = true;
    return [{ at: frame.asyncAt, length: 0, text: "async " }];
  }
  return [];
}

function apply(code, edits) {
  let out = "", from = 0;
  for (const edit of [...edits].sort((x, y) => x.at - y.at)) {
    out += code.slice(from, edit.at) + edit.text;
    from = edit.at + edit.length;
  }
  return out + code.slice(from);
}

export function rewriteTopLevel(code) {
  const { edits, awaitEdits } = scan(code);
  if (!edits.length && !awaitEdits.length) return code;
  const out = apply(code, edits);
  if (compiles(out)) return out;
  if (awaitEdits.length) {
    const fixed = apply(code, [...edits, ...awaitEdits]);
    if (compiles(fixed)) return fixed;
  }
  return code;
}

export function awaitHint(code, error) {
  if (!/\bawait\b/.test(code) || !/SyntaxError|await is only valid|Unexpected/.test(`${error?.name} ${error?.message}`)) return null;
  try { new AsyncFunction(code); return null; }
  catch (compileError) {
    if (!/await is only valid/.test(compileError.message)) return null;
    return "Hint: await only works at the top level or inside an async function; mark the callback async (async x => …) or use a for…of loop.";
  }
}
