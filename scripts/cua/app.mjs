import { inspect } from "node:util";
import { looseText, nearest } from "./elements.mjs";
import { readKey } from "./keys.mjs";
import { runPilot } from "./pilot.mjs";
import { appFacts, isVaultApp, judgeAction, typeAppWatched } from "./pilot-guard.mjs";
import { imageSize, imagesOf, isLabel, isObject, pick, textOf } from "./util.mjs";

const matchLine = m => `${m.element_index ?? m.index} ${m.role ?? ""} ${JSON.stringify(m.title ?? m.text ?? m.value ?? m.description ?? "")}`.trim();

function indexArg(i) {
  if (!Number.isSafeInteger(i) || i < 0) throw new Error(`Pass an element number from the latest state or its label text, got ${i}`);
  return String(i);
}

function pointArg(value) {
  if (Array.isArray(value) && value.length >= 2) return [Number(value[0]), Number(value[1])];
  if (isObject(value) && !isLabel(value) && value.x !== undefined && value.y !== undefined) return [Number(value.x), Number(value.y)];
  return null;
}

export function createApps(ctx) {
  function bind(app, bindOptions = {}) {
    const target = { app };
    const pinned = { app, ...pick(bindOptions, [["windowId", "window_id"], ["windowTitle", "window_title"]]) };
    const key = `app:${app}:${bindOptions.windowId ?? bindOptions.windowTitle ?? ""}`;
    const captureTarget = (options = {}) => bindOptions.windowId !== undefined ? { window_id: bindOptions.windowId }
      : { app, ...((options.title ?? bindOptions.windowTitle) ? { title: options.title ?? bindOptions.windowTitle } : {}) };
    let binding;
    let lastShotMeta = null;

    const act = async (tool, args, options = {}) => {
      if (options.flush !== false) ctx.dirty.add(binding);
      return textOf(await ctx.ocu(tool, { ...pinned, ...args })) || "ok";
    };

    function knownShot() {
      if (bindOptions.windowId !== undefined) {
        const byId = ctx.shots.get(String(bindOptions.windowId));
        if (byId) return byId;
      }
      return lastShotMeta ?? ctx.appShots?.get(app.toLowerCase()) ?? null;
    }

    async function coordArgs(points, options = {}) {
      if (options.normalized) return { points, extra: { normalized: true } };
      const seen = knownShot();
      if (seen?.width && seen?.height) {
        const extra = { image_width: seen.width, image_height: seen.height };
        if (seen.windowId && bindOptions.windowId === undefined) extra.window_id = seen.windowId;
        return { points, extra };
      }
      const state = await ctx.ocu("get_app_state", { ...pinned, include_ax: false, include_screenshot: true });
      const wid = /(?:^|\n)window_id=(\d+)/.exec(textOf(state))?.[1];
      const byWid = wid ? ctx.shots.get(wid) : null;
      const image = imagesOf(state)[0];
      const fresh = image && imageSize(Buffer.from(image.data, "base64"));
      if (!byWid || !fresh) return { points, extra: {} };
      return {
        points: points.map(([x, y]) => [x * fresh.width / byWid.width, y * fresh.height / byWid.height]),
        extra: {},
      };
    }

    async function query(spec, exact, limit = spec.limit) {
      const parsed = JSON.parse(textOf(await ctx.ocu("query", { ...pinned, text: spec.text, role: spec.role, exact, limit, max_nodes: spec.maxNodes })));
      return parsed.matches ?? [];
    }

    async function index(i) {
      if (!isLabel(i)) return indexArg(i);
      const spec = typeof i === "string" ? { text: i } : i;
      for (const exact of [true, false]) {
        const matches = await query(spec, exact, 10);
        if (!matches.length) continue;
        const chosen = spec.nth !== undefined ? matches[spec.nth] : matches.length === 1 ? matches[0] : null;
        if (chosen) return String(chosen.element_index ?? chosen.index);
        throw new Error(`"${spec.text}" matches ${matches.length} elements: ${matches.slice(0, 6).map(matchLine).join("; ")}. Pass the number or { text, role, nth }`);
      }
      const words = [...new Set(looseText(spec.text).split(" ").filter(w => w.length >= 3))].slice(0, 3);
      const seen = new Map();
      for (const word of words) for (const m of await query({ ...spec, text: word }, false, 50).catch(() => [])) seen.set(m.element_index ?? m.index, m);
      const candidates = [...seen.values()];
      const labelsOf = m => [m.title, m.text, m.value, m.description];
      const same = candidates.filter(m => labelsOf(m).some(l => l && looseText(l) === looseText(spec.text)));
      if (same.length === 1 && spec.nth === undefined) return String(same[0].element_index ?? same[0].index);
      const near = nearest(candidates, spec.text, labelsOf).map(matchLine);
      throw new Error(`No element labeled "${spec.text}"${near.length ? `; similar: ${near.join("; ")}` : ""}; read the state or app.query("…")`);
    }

    async function captureFrame(options = {}) {
      const shot = await ctx.capture(captureTarget(options), { ...options, appName: app });
      const wid = /(?:^|\n)(?:window |window_id=)(\d+)/.exec(shot.note ?? "")?.[1];
      if (shot.width) lastShotMeta = { windowId: wid ? Number(wid) : bindOptions.windowId, width: shot.width, height: shot.height };
      return shot;
    }

    async function elementAt(args) {
      const raw = await ctx.ocu("element_at", { app, ...(bindOptions.windowId !== undefined ? { window_id: bindOptions.windowId } : {}), ...args });
      return JSON.parse(textOf(raw));
    }

    function actionRisk(action, args, extra = {}, seen = null) {
      const wantsHit = action === "click";
      const point = wantsHit ? { x: Number(args.x), y: Number(args.y), normalized: true } : {};
      return judgeAction(action, args, async () => {
        const raw = await elementAt({ ...extra, ...point, nearby: action !== "click" });
        seen?.(raw);
        return appFacts(raw, wantsHit);
      });
    }

    binding = Object.freeze({
      kind: "app",
      name: app,
      [inspect.custom]: () => `[app ${app}]`,
      async getAXState(options = {}) {
        if (!isObject(options)) throw new Error("getAXState expects an options object");
        const args = {
          ...pinned,
          include_screenshot: Boolean(options.screenshot),
          ...pick(options, [["windowPlacement", "window_placement"], ["textLimit", "text_limit"], ["maxNodes", "max_tree_nodes"], ["maxDepth", "max_tree_depth"]]),
        };
        const result = await ctx.ocu("get_app_state", args);
        ctx.dirty.delete(binding);
        const shown = ctx.present(key, textOf(result), options);
        if (options.screenshot) await ctx.emitScreenshot(result, { ...options, appName: app });
        return shown;
      },
      async query(options = {}) {
        const spec = typeof options === "string" ? { text: options } : options;
        const matches = await query(spec, spec.exact);
        if (spec.emit === false) return matches;
        ctx.write(matches.map(matchLine).join("\n") || "(no matches)", "cua.query");
        return ctx.echo(matches);
      },
      async click(targetOrIndex, options = {}) {
        const point = pointArg(targetOrIndex);
        let args;
        if (point) {
          const { points: [[x, y]], extra } = await coordArgs([point], options);
          args = { x, y, ...extra };
        } else {
          args = { element_index: await index(targetOrIndex) };
        }
        return act("click", { ...args, ...pick(options, [["button", "mouse_button"], ["count", "click_count"], ["method", "click_method"]]) }, options);
      },
      async hover(targetPoint, options = {}) {
        const point = pointArg(targetPoint);
        if (!point) throw new Error("app.hover expects [x, y] or { x, y }");
        const { points: [[x, y]], extra } = await coordArgs([point], options);
        return act("hover", { x, y, ...extra }, options);
      },
      setValue: async (i, value, options = {}) => act("set_value", { element_index: await index(i), value: String(value) }, options),
      typeText: async (text, options = {}) => act("type_text", {
        text: String(text),
        ...(options.element !== undefined ? { element_index: await index(options.element) } : {}),
        ...pick(options, [["method", "key_method"], "refresh"]),
      }, options),
      pressKey: (keySpec, options = {}) => act("press_key", { key: keySpec, ...pick(options, [["method", "key_method"], "refresh"]) }, options),
      async scroll(iOrPoint, direction = "down", pages = 1, options = {}) {
        const point = pointArg(iOrPoint);
        if (point) {
          const { points: [[x, y]], extra } = await coordArgs([point], options);
          return act("scroll", { x, y, direction, pages, ...extra }, options);
        }
        return act("scroll", { element_index: await index(iOrPoint), direction, pages }, options);
      },
      async drag(from, to, options = {}) {
        const p1 = pointArg(from), p2 = pointArg(to);
        if (!p1 || !p2) throw new Error("app.drag expects [fromX, fromY], [toX, toY]");
        const { points: [[fromX, fromY], [toX, toY]], extra } = await coordArgs([p1, p2], options);
        return act("drag", { from_x: fromX, from_y: fromY, to_x: toX, to_y: toY, ...extra, ...pick(options, [["button", "mouse_button"], "steps"]) }, options);
      },
      async batch(actions, options = {}) {
        if (!Array.isArray(actions) || !actions.length) throw new Error("app.batch requires a non-empty array of actions");
        return act("batch", { actions }, options);
      },
      selectText: async (i, text, options = {}) => act("select_text", { element_index: await index(i), text, ...pick(options, ["prefix", "suffix", "selection"]) }, options),
      performSecondaryAction: async (i, action, options = {}) => act("perform_secondary_action", { element_index: await index(i), action }, options),
      screenshot: (options = {}) => captureFrame(options),
      record: (options = {}) => ctx.recordWindow(captureTarget(options), options),
      async pilot(goal, options = {}) {
        if (isVaultApp(app)) throw new Error("pilot is off for password manager apps");
        let preflight;
        try { preflight = await elementAt({}); }
        catch (error) { throw new Error(`app.pilot needs the cua Mac app's element_at safety check and will not run without it (${String(error?.message ?? error)}). Install a cua release that has it`); }
        if (isVaultApp(preflight?.bundle_id)) throw new Error("pilot is off for password manager apps");
        const maxEdge = options.maxEdge ?? 768;
        const quality = options.quality ?? 0.65;
        let resolvedWindowId = bindOptions.windowId;
        const capture = async () => {
          const t = resolvedWindowId !== undefined ? { window_id: resolvedWindowId } : captureTarget(options);
          const raw = await ctx.ocu("window_capture", { ...t, format: "jpg", quality, max_edge: maxEdge });
          const image = imagesOf(raw)[0];
          if (!image) throw new Error(textOf(raw) || "window_capture returned no image");
          const note = textOf(raw);
          const wid = /(?:^|\n)(?:window |window_id=)(\d+)/.exec(note)?.[1];
          if (wid) resolvedWindowId = Number(wid);
          const bytes = Buffer.from(image.data, "base64");
          return { base64: image.data, bytes, mimeType: image.mimeType || "image/jpeg", note, windowId: resolvedWindowId, ...imageSize(bytes) };
        };
        let typing = { start: null, asked: null };
        const execute = async (action, args) => {
          const windowArg = resolvedWindowId !== undefined ? { window_id: resolvedWindowId } : {};
          const base = { ...target, ...windowArg };
          switch (action) {
            case "click":
              return textOf(await ctx.ocu("click", {
                ...base, x: Number(args.x), y: Number(args.y), normalized: true, click_method: "sky_click",
                ...(args.button ? { mouse_button: args.button } : {}),
                ...(args.count ? { click_count: Number(args.count) } : {}),
              }));
            case "hover":
              return textOf(await ctx.ocu("hover", { ...base, x: Number(args.x), y: Number(args.y), normalized: true }));
            case "drag":
              return textOf(await ctx.ocu("drag", {
                ...base, from_x: Number(args.from_x), from_y: Number(args.from_y), to_x: Number(args.to_x), to_y: Number(args.to_y), normalized: true,
                ...(args.button ? { mouse_button: args.button } : {}),
              }));
            case "scroll":
              return textOf(await ctx.ocu("scroll", {
                ...base, x: Number(args.x), y: Number(args.y), normalized: true,
                direction: String(args.direction ?? "down"), pages: Number(args.pages ?? 1),
              }));
            case "type_text":
              return typeAppWatched(String(args.text ?? ""), {
                ...typing,
                look: () => elementAt({ ...windowArg, nearby: true }),
                send: async piece => textOf(await ctx.ocu("type_text", { ...base, text: piece, key_method: "sky_key", refresh: false })),
              });
            case "press_key": {
              const read = readKey(String(args.key ?? ""));
              if (read.error) throw new Error(read.error);
              return textOf(await ctx.ocu("press_key", { ...base, key: read.canonical, key_method: "sky_key", refresh: false }));
            }
            default:
              throw new Error(`Unsupported pilot action "${action}"`);
          }
        };
        const guard = async (action, args) => {
          const extra = resolvedWindowId !== undefined ? { window_id: resolvedWindowId } : {};
          if (action === "drag") {
            return await actionRisk("click", { x: args.from_x, y: args.from_y }, extra) ?? actionRisk("click", { x: args.to_x, y: args.to_y }, extra);
          }
          typing = { start: null, asked: null };
          const verdict = await actionRisk(action, args, extra, raw => { typing.start = raw; });
          typing.asked = verdict?.confirmable ? verdict.label : null;
          return verdict;
        };
        const result = await runPilot({ goal, capture, execute, guard, scope: `app:${app.toLowerCase()}`, options });
        if (options.flushState === true) ctx.dirty.add(binding); else ctx.dirty.delete(binding);
        const summaryLine = `pilot [${result.status}] ${result.steps} steps in ${result.ms} ms — ${result.summary}`;
        if (options.emit !== false) {
          ctx.write(summaryLine, "cua.pilot");
          if (result.lastShot?.bytes) await ctx.emitImage({ bytes: result.lastShot.bytes, mimeType: result.lastShot.mimeType });
        }
        const out = { ok: result.ok, status: result.status, summary: result.summary, ...(result.confirm ? { confirm: result.confirm, label: result.label } : {}), steps: result.steps, ms: result.ms, trace: result.trace };
        return options.emit !== false ? ctx.echo(out) : out;
      },
      actionRisk,
      async fillCredential(i, options = {}) {
        const element = Number(await index(i));
        ctx.dirty.add(binding);
        return ctx.host("fillAppCredential", { app, element, windowId: bindOptions.windowId, field: options.field ?? "password", item: await ctx.resolveItem(options.item) });
      },
    });
    return binding;
  }

  return {
    async getApp(app, options = {}) {
      if (typeof app !== "string" || !app.trim()) throw new Error("getApp needs an app name or bundle id");
      ctx.showDocs();
      const binding = bind(app, options);
      const pinned = options.windowId !== undefined || options.windowTitle !== undefined;
      if (options.initialState !== false || pinned) await binding.getAXState({ full: true, emit: options.initialState !== false });
      return binding;
    },
    async listApps(options = {}) {
      const lines = textOf(await ctx.ocu("list_apps", {})).split("\n").filter(Boolean);
      if (options.emit === false) return lines;
      ctx.write(lines.join("\n"), "cua.state");
      return ctx.echo(lines);
    },
    async listWindows(app, options = {}) {
      const text = textOf(await ctx.ocu("window_list", app ? { app } : {}));
      if (options.emit === false) return text;
      ctx.write(text, "cua.state");
      return ctx.echo(text);
    },
  };
}
