export const description = "fill(tab, { Email: \"a@b.c\", Country: \"Norway\", \"I agree\": true }) fills fields by label in one call; booleans check boxes, selects take option text";

export default () => ({
  async fill(tab, fields) {
    const done = [];
    for (const [label, value] of Object.entries(fields)) {
      if (typeof value === "boolean") await tab.check(label, value);
      else await tab.fill(label, String(value));
      done.push(label);
    }
    return `filled ${done.length}: ${done.join(", ")}`;
  },
});
