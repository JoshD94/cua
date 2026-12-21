import { appendFileSync } from "node:fs";
import readline from "node:readline";
let selected = 2;
let launched = false;
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const sizedPng = (width, height) => {
  const b = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b.toString("base64");
};
const tree = () => ["App=com.example.fake (pid 1)", 'Window: "Fake", App: Fake.', "0 standard window Fake",
  "\t31 text field Name", "\t32 checkbox I agree", ...Array.from({ length: 30 }, (_, i) => `\t${i + 1} row${i + 1 === selected ? " (selected)" : ""} Item ${i + 1}`)].join("\n");
const tools = ["list_apps", "get_app_state", "click", "hover", "scroll", "batch", "set_value", "type_text", "press_key", "query", "window_capture", "window_list", "window_record", "release_apps", "drag", "element_at"];
const send = m => process.stdout.write(JSON.stringify(m) + "\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: tools.map(name => ({ name, inputSchema: {} })) } });
  const { name, arguments: a } = params;
  const text = t => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: t }] } });
  if (name === "list_apps") return text("Fake — com.example.fake [running]");
  if (name === "get_app_state" && a.app === "Eager") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Refused: Eager activates itself when cua opens it, so cua does not open it while the user is active (idle 3 s). Nothing was opened. Ask the user to open it, or retry when they have been idle 10 min." }], isError: true } });
  if (name === "get_app_state" && a.app === "Closed") {
    const note = launched ? "" : "\nOpened Closed hidden (it was not running; ready in 900 ms); cua.finalize() quits it.";
    launched = true;
    return text(tree() + note);
  }
  const windowId = a.window_id ?? (a.window_title === "B" || a.title === "B" ? 43 : 42);
  if (name === "get_app_state" && a.include_screenshot) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${tree()}\nwindow_id=${windowId}` }, { type: "image", data: sizedPng(2000, 1000), mimeType: "image/png" }] } });
  if (name === "get_app_state" && a.app === "Form") return text(["App=com.example.form (pid 2)", 'Window: "Form", App: Form.', "0 standard window Form",
    "\t1 text field (settable, string) Search Value: mouse", "\t2 text field (settable, string) Description: Password, Value: Planted-hunter2, Secondary Actions: Raise",
    "\t3 text Echo Planted-hunter2", "", "The focused UI element is 2 text field (settable, string) Description: Password, Value: Planted-hunter2."].join("\n"));
  if (name === "get_app_state") return text(tree());
  if (name === "release_apps") {
    if (process.env.CUA_FAKE_RELEASE_LOG) appendFileSync(process.env.CUA_FAKE_RELEASE_LOG, `release launched=${launched}\n`);
    const done = launched ? "quit Closed (cua opened it)" : "nothing to release";
    launched = false;
    return text(done);
  }
  if (name === "click" && a.x !== undefined) {
    const scaleX = a.image_width ? 2000 / a.image_width : 1;
    const scaleY = a.image_height ? 1000 / a.image_height : 1;
    return text(`clicked at ${Math.round(a.x * scaleX)},${Math.round(a.y * scaleY)}`);
  }
  if (name === "hover") return text(`hovered at ${a.x},${a.y}`);
  if (name === "scroll" && a.x !== undefined) return text(`scrolled ${a.direction} at ${a.x},${a.y}`);
  if (name === "batch") return text(`batched ${a.actions?.length ?? 0}`);
  if (name === "drag") {
    const scaleX = a.image_width ? 2000 / a.image_width : 1;
    const scaleY = a.image_height ? 1000 / a.image_height : 1;
    return text(`dragged ${Math.round(a.from_x * scaleX)},${Math.round(a.from_y * scaleY)} to ${Math.round(a.to_x * scaleX)},${Math.round(a.to_y * scaleY)}`);
  }
  if (name === "window_capture" && a.max_edge) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "image", data: sizedPng(a.max_edge, a.max_edge / 2), mimeType: "image/png" }, { type: "text", text: `window ${windowId} Fake "${windowId === 43 ? "B" : "A"}" 1000x500 pt; image ${a.max_edge}x${a.max_edge / 2} px` }] } });
  if (name === "click") { selected = Number(a.element_index); return text("clicked"); }
  if (name === "window_capture") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "image", data: png, mimeType: "image/png" }, { type: "text", text: `window 42 captured` }] } });
  if (name === "window_record") return text(JSON.stringify(a.action === "start" ? { id: "r1", path: "/tmp/r1.mp4" } : a.action === "list" ? [] : { id: a.id, path: "/tmp/r1.mp4", seconds: 1, bytes: 10 }));
  if (name === "element_at" && a.app === "Old") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Unknown tool: element_at" }], isError: true } });
  if (name === "element_at") return text(JSON.stringify({ bundle_id: a.app === "Notes Helper" ? "com.bitwarden.desktop" : "com.example.fake", window_id: windowId, focused: [] }));
  if (name === "query" && a.app === "Rows") {
    const all = [{ element_index: "31", role: "text field", title: "Name" }, { element_index: "32", role: "checkbox", title: "I agree" }, ...Array.from({ length: 30 }, (_, i) => ({ element_index: String(i + 1), role: "row", title: `Item ${i + 1}` }))];
    const t = String(a.text ?? "").toLowerCase();
    const matches = all.filter(m => a.exact ? m.title.toLowerCase() === t : m.title.toLowerCase().includes(t)).slice(0, a.limit ?? 50);
    return text(JSON.stringify({ matches, truncated: false, stop_reason: "complete" }));
  }
  if (name === "query") return text(JSON.stringify({ matches: [{ element_index: "7", role: "row", title: "Item 7" }], truncated: false, stop_reason: "complete" }));
  return text("ok");
});
