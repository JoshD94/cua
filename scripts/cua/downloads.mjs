import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TYPE_EXTENSIONS = { "text/html": ".html", "text/plain": ".txt", "text/csv": ".csv", "application/pdf": ".pdf", "application/json": ".json", "application/zip": ".zip", "image/png": ".png", "image/jpeg": ".jpg" };

export const downloadsDir = () => process.env.CUA_DOWNLOADS_DIR || path.join(os.homedir(), "Downloads", "cua");

export function downloadTarget(options, remote) {
  const urlName = (() => { try { return decodeURIComponent(new URL(remote.finalUrl ?? remote.url).pathname.split("/").pop() ?? ""); } catch { return ""; } })();
  const clean = name => String(name ?? "").replace(/[\/\0:]+/g, "_").replace(/^\.+/, "").trim().slice(0, 180);
  const base = clean(options.name) || clean(remote.filename) || clean(urlName) || "download";
  const ext = TYPE_EXTENSIONS[String(remote.contentType ?? "").split(";")[0].trim().toLowerCase()];
  const name = path.extname(base) || !ext || options.name ? base : `${base}${ext}`;
  let dir = downloadsDir(), file = name;
  if (options.to) {
    const to = String(options.to).replace(/^~(?=$|\/)/, os.homedir());
    const isDir = to.endsWith("/") || (existsSync(to) && statSync(to).isDirectory()) || !path.extname(to);
    if (isDir) dir = to; else { dir = path.dirname(to); file = path.basename(to); }
  }
  let target = path.resolve(dir, file);
  if (!options.overwrite) {
    const ext = path.extname(file), stem = file.slice(0, file.length - ext.length);
    for (let i = 1; existsSync(target); i++) target = path.resolve(dir, `${stem} (${i})${ext}`);
  }
  return target;
}
