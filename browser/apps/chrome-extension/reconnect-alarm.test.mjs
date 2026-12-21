import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

test("NativeTransport clears reconnect alarm on connect, dedupes storage writes, and getInfo caches extensionInstanceId", async () => {
  const src = await readFile(BG_PATH, "utf8");
  const alarmCreated = [];
  const alarmCleared = [];
  const alarmListeners = [];
  let storageGets = 0;
  let storageSets = 0;
  const storage = {};
  let connectCount = 0;
  let disconnectFn = null;

  const chrome = {
    storage: {
      local: {
        async get(key) {
          storageGets += 1;
          if (typeof key === "string") return key in storage ? { [key]: storage[key] } : {};
          return { ...storage };
        },
        async set(obj) {
          storageSets += 1;
          Object.assign(storage, obj);
        }
      },
      session: {
        async get() {
          return {};
        },
        async set() {}
      }
    },
    alarms: {
      async create(name, info) {
        alarmCreated.push({ name, info });
      },
      async clear(name) {
        alarmCleared.push(name);
      },
      onAlarm: {
        addListener(fn) {
          alarmListeners.push(fn);
        }
      }
    },
    runtime: {
      id: "test-ext-id",
      lastError: null,
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      connectNative() {
        connectCount += 1;
        return {
          postMessage() {},
          onMessage: { addListener() {} },
          onDisconnect: {
            addListener(fn) {
              disconnectFn = fn;
            }
          }
        };
      }
    },
    tabs: {
      onRemoved: { addListener() {} },
      onActivated: { addListener() {} },
      onCreated: { addListener() {} },
      onUpdated: { addListener() {} },
      async query() {
        return [];
      }
    },
    tabGroups: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      async query() {
        return [];
      }
    },
    windows: {
      onRemoved: { addListener() {} },
      async getAll() {
        return [];
      }
    },
    debugger: {
      onEvent: { addListener() {} },
      onDetach: { addListener() {} }
    },
    downloads: {
      onCreated: { addListener() {} }
    }
  };

  const sandbox = {
    chrome,
    crypto,
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Promise,
    Set,
    Map
  };
  vm.createContext(sandbox);
  vm.runInContext(`${src}\nglobalThis.__test = { transport, backend, RECONNECT_ALARM_NAME };`, sandbox);

  const { transport, backend, RECONNECT_ALARM_NAME } = sandbox.__test;
  assert.equal(connectCount, 1);
  assert.deepEqual(alarmCleared, [RECONNECT_ALARM_NAME]);

  const setsAfterInitial = storageSets;
  transport.setStatus({ state: "connected" });
  assert.equal(storageSets, setsAfterInitial);

  disconnectFn();
  assert.equal(alarmCreated.filter((a) => a.name === RECONNECT_ALARM_NAME).length, 1);

  for (const fn of alarmListeners) {
    fn({ name: RECONNECT_ALARM_NAME });
  }
  assert.equal(connectCount, 2);
  assert.equal(alarmCleared.filter((n) => n === RECONNECT_ALARM_NAME).length, 2);

  const getsBefore = storageGets;
  const info1 = await backend.getInfo();
  const info2 = await backend.getInfo();
  const info3 = await backend.getInfo();
  assert.equal(info1.metadata.extensionInstanceId, info2.metadata.extensionInstanceId);
  assert.equal(info2.metadata.extensionInstanceId, info3.metadata.extensionInstanceId);
  assert.equal(storageGets - getsBefore, 1);
});
