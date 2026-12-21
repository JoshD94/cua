const OWN_DIR = new URL("./", import.meta.url).href;
const FRAME = /\(?((?:file|node):[^\s()]+?|cua):(\d+):\d+\)?$/;

export function errorMeta(error, ownDir = OWN_DIR) {
  if (error?.cuaSource) return { src: error.cuaSource };
  const frames = String(error?.stack ?? "").split("\n").slice(1).map(l => FRAME.exec(l.trim())).filter(Boolean);
  const top = frames.find(m => !m[1].startsWith("node:"));
  if (!top) return { src: error?.name === "SyntaxError" ? "syntax" : "code" };
  if (!top[1].startsWith(ownDir)) return { src: "code" };
  const file = top[1].slice(ownDir.length);
  const at = `${file.replace(/\?.*$/, "")}:${top[2]}`;
  if (file.startsWith("modules/")) return { src: "module", at };
  return { src: /^(TypeError|ReferenceError|RangeError)$/.test(error?.name) ? "cua-bug" : "api", at };
}

export function undefinedHint(error) {
  if (error?.name !== "TypeError" || !/Cannot (read|set) properties of (undefined|null)/.test(error.message) || errorMeta(error).src !== "code") return null;
  return "Hint: a value here is undefined: a binding from an earlier call that failed or timed out (create it again), or a property that does not exist.";
}

const PROPERTIES = { url: "the page URL string", title: "the page title string", id: "the tab id number", kind: "\"tab\" or \"app\"" };

export function notFunctionHint(error) {
  if (error?.name !== "TypeError") return null;
  const m = /\.(url|title|id|kind) is not a function/.exec(String(error.message));
  if (!m) return null;
  return `Hint: .${m[1]} is a property (${PROPERTIES[m[1]]}), not a method: read it without parentheses, e.g. tab.${m[1]}.`;
}
