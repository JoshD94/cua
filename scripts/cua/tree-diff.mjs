
const ENTRY = /^(\t*)(\d+) (.*)$/s;

export function parseState(text) {
  const header = [];
  const entries = [];
  for (const line of String(text ?? "").split("\n")) {
    const match = ENTRY.exec(line);
    if (match) {
      entries.push({ index: Number(match[2]), indent: match[1], body: match[3], extra: [] });
    } else if (entries.length) {
      entries[entries.length - 1].extra.push(line);
    } else {
      header.push(line);
    }
  }
  for (const entry of entries) {
    while (entry.extra.length && entry.extra[entry.extra.length - 1] === "") entry.extra.pop();
    entry.key = entry.indent + entry.body + (entry.extra.length ? "\n" + entry.extra.join("\n") : "");
  }
  return { header: header.join("\n").trimEnd(), entries };
}

function render(entry, prefix = "") {
  return `${prefix}${entry.indent}${entry.index} ${entry.body}${entry.extra.length ? "\n" + entry.extra.join("\n") : ""}`;
}

export function diffKeys(a, b) {
  const n = a.length, m = b.length, max = n + m;
  const v = new Int32Array(2 * max + 2);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[max + k - 1] < v[max + k + 1])) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[max + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, max, d);
    }
  }
  return [];
}

function backtrack(trace, a, b, max, dEnd) {
  const ops = [];
  let x = a.length, y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && v[max + k - 1] < v[max + k + 1])) ? k + 1 : k - 1;
    const prevX = v[max + prevK], prevY = prevX - prevK;
    while (x > prevX && y > prevY) ops.push(["=", --x, --y]);
    if (x === prevX) ops.push(["+", --y]); else ops.push(["-", --x]);
  }
  while (x > 0 && y > 0) ops.push(["=", --x, --y]);
  return ops.reverse();
}

export function diffStates(previousText, currentText, { maxChangeRatio = 0.5, maxRuns = 6 } = {}) {
  const current = parseState(currentText);
  if (previousText == null) return { text: currentText, full: true, stats: { entries: current.entries.length } };
  const previous = parseState(previousText);
  const ops = diffKeys(previous.entries.map(e => e.key), current.entries.map(e => e.key));

  const lines = [];
  let added = 0, removed = 0, changed = 0;
  const shifts = [];
  let lastEqual = null;
  let contextShown = null;
  for (let i = 0; i < ops.length;) {
    if (ops[i][0] === "=") {
      const [, oi, nj] = ops[i];
      const oldIndex = previous.entries[oi].index, newIndex = current.entries[nj].index;
      const delta = newIndex - oldIndex;
      const run = shifts[shifts.length - 1];
      if (delta !== 0) {
        if (run && run[2] === delta && run[3] === oi - 1) { run[1] = oldIndex; run[3] = oi; }
        else shifts.push([oldIndex, oldIndex, delta, oi]);
      }
      lastEqual = current.entries[nj];
      i++;
      continue;
    }
    const dels = [], adds = [];
    while (i < ops.length && ops[i][0] !== "=") {
      if (ops[i][0] === "-") dels.push(previous.entries[ops[i][1]]); else adds.push(current.entries[ops[i][1]]);
      i++;
    }
    if (lastEqual && contextShown !== lastEqual) { lines.push(render(lastEqual, "  ")); contextShown = lastEqual; }
    const pairs = Math.min(dels.length, adds.length);
    for (let p = 0; p < adds.length; p++) lines.push(render(adds[p], p < pairs ? "~ " : "+ "));
    for (let p = pairs; p < dels.length; p++) lines.push(`- (was ${dels[p].index}) ${dels[p].body}`);
    changed += pairs; added += adds.length - pairs; removed += dels.length - pairs;
  }

  const total = current.entries.length;
  const touched = added + removed + changed;
  const stats = { entries: total, added, removed, changed };
  if (touched > Math.max(8, total * maxChangeRatio) || shifts.length > maxRuns) {
    return { text: currentText, full: true, stats };
  }
  const out = [];
  if (current.header !== previous.header) out.push(current.header);
  if (touched === 0 && current.header === previous.header) {
    out.push(`(no change: ${total} elements)`);
    return { text: out.join("\n"), full: false, stats };
  }
  out.push(`(diff: ${changed} changed, ${added} added, ${removed} removed of ${total})`);
  if (shifts.length) {
    out.push("(renumbered: " + shifts.map(([a, b, d]) => `${a === b ? a : `${a}-${b}`} → ${d > 0 ? "+" : ""}${d}`).join(", ") + ")");
  }
  out.push(...lines);
  return { text: out.join("\n"), full: false, stats };
}
