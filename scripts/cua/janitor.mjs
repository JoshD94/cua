export function createTabJanitor({
  request,
  idleMs = 300_000,
  now = Date.now,
  busy = () => false,
  holds = () => false,
  onClose = () => {},
  adeRegistry = null,
  threadId = null,
  host = null,
  sessionId = null,
}) {
  const spawned = new Map();
  const kept = new Set();
  const closed = new Set();
  const tabOf = params => params?.tabId ?? params?.target?.tabId;

  function observe(method, params, result) {
    if (method === "obu:createTab" && Number.isInteger(result?.id)) {
      spawned.set(result.id, now());
      adeRegistry?.recordCreate(result.id, { threadId, host, sessionId, url: result.url ?? params?.url ?? "", title: result.title ?? "" });
      return;
    }
    if (method === "obu:navigate" && Number.isInteger(params?.tabId)) {
      adeRegistry?.recordNavigate(params.tabId, { url: result?.url ?? params?.url, title: result?.title });
    }
    if (method === "obu:closeTabs") {
      const closedIds = Array.isArray(result?.closed) ? result.closed : (Array.isArray(params?.tabIds) ? params.tabIds : []);
      for (const id of closedIds) {
        spawned.delete(id);
        kept.delete(id);
      }
      adeRegistry?.recordClose(closedIds);
      return;
    }
    if (method === "obu:finalizeTabs") {
      kept.clear();
      for (const entry of params?.keep ?? []) kept.add(entry.tabId);
      for (const id of [...spawned.keys()]) if (!kept.has(id)) spawned.delete(id);
      adeRegistry?.recordFinalize({ sessionId, threadId, host, keep: params?.keep ?? [] });
      return;
    }
    const tabId = tabOf(params);
    if (spawned.has(tabId)) spawned.set(tabId, now());
  }

  function explain(method, params, error) {
    const tabId = tabOf(params);
    if (!method.startsWith("obu:") || !closed.has(tabId) || !/is not part of browser session|No tab with id/.test(String(error?.message))) return error;
    return new Error(`Tab ${tabId} was closed after ${Math.round(idleMs / 60_000)} min unused (cua closes idle agent tabs); cua.open(url) starts a new one`);
  }

  async function sweep() {
    if (busy()) return 0;
    const stale = [...spawned].filter(([id, at]) => !kept.has(id) && !holds(id) && now() - at >= idleMs).map(([id]) => id);
    if (!stale.length) return 0;
    const own = new Set(((await request("obu:getTabs", {}, 5000)) ?? []).map(t => t.id));
    const viewing = new Set(((await request("obu:getUserTabs", {}, 5000)) ?? []).filter(t => t.active).map(t => t.id));
    for (const id of stale) if (!own.has(id)) spawned.delete(id);
    for (const id of stale) if (viewing.has(id)) spawned.set(id, now());
    const close = stale.filter(id => own.has(id) && !viewing.has(id));
    if (!close.length || busy()) return 0;
    const keep = [...own].filter(id => !close.includes(id)).map(tabId => ({ tabId, status: "handoff" }));
    await request("obu:finalizeTabs", { keep }, 5000);
    for (const id of close) { spawned.delete(id); closed.add(id); }
    onClose(close.length);
    return close.length;
  }

  return { observe, explain, sweep, spawned, kept };
}
