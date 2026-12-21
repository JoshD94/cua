import test from "node:test";
import assert from "node:assert/strict";
import { diffStates, parseState } from "../tree-diff.mjs";

const base = `App=x
Window: "Docs", App: Finder.
0 standard window Docs
\t1 outline
\t\t2 row A
\t\t3 row B
2026-01-01
\t\t4 row C
\t\t5 row D
\t\t6 row E
\t\t7 row F
\t\t8 row G
\t\t9 row H
\t\t10 row I
\t\t11 row J
\t\t12 row K
\t\t13 row L
\t\t14 row M
\t\t15 row N
\t\t16 row O
\t\t17 row P
\t\t18 row Q
\t\t19 row R
\t\t20 row S
\t\t21 row T
\t\t22 row U
\t\t23 row V
\t\t24 button OK`;

test("multi-line entries parse as one", () => {
  const s = parseState(base);
  assert.equal(s.entries[3].key, "\t\trow B\n2026-01-01");
  assert.equal(s.header, 'App=x\nWindow: "Docs", App: Finder.');
});

test("no change", () => {
  assert.match(diffStates(base, base).text, /no change: 25 elements/);
});

test("insert renumbers and reports shift", () => {
  const next = base.replace("\t\t4 row C", "\t\t4 row new\n\t\t5 row C").replace(/(\t\t)(\d+)( row [D-V]|( button OK))/g, (m, t, n, rest) => `${t}${Number(n) + 1}${rest}`);
  const d = diffStates(base, next);
  assert.equal(d.full, false);
  assert.match(d.text, /\+ \t\t4 row new/);
  assert.match(d.text, /4-24 → \+1/);
  assert.match(d.text, /^  \t\t3 row B/m);
});

test("change pairs as ~", () => {
  const d = diffStates(base, base.replace("13 row L", "13 row L (selected)"));
  assert.match(d.text, /~ \t\t13 row L \(selected\)/);
  assert.equal(d.stats.changed, 1);
});

test("large change falls back to full", () => {
  const d = diffStates(base, "App=y\n0 window other\n\t1 button a");
  assert.equal(d.full, true);
});
