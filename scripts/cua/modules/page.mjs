export const description = "links(tab, \"text\"?) → [{ i, text, href }]; table(tab, selector?) → rows of cell text";

export default () => ({
  async links(tab, match = "") {
    const lines = await tab.query({ text: match, role: "link", limit: 200, emit: false });
    return lines.map(line => {
      const m = /^(\d+) link(?: "(.*?)")?(?: → (\S+))?/.exec(line);
      return m ? { i: Number(m[1]), text: m[2] ?? "", href: m[3] ?? "" } : null;
    }).filter(Boolean);
  },
  async table(tab, selector = "table") {
    return tab.evaluate(`[...(document.querySelector(${JSON.stringify(selector)})?.rows ?? [])].map(r => [...r.cells].map(c => c.innerText.trim()))`);
  },
});
