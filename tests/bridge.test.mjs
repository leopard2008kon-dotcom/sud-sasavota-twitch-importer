import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

test("site bridge discloses only a live explicitly bound broadcaster archive", async () => {
  const source = await readFile(new URL("../site-bridge.js", import.meta.url), "utf8");
  const listeners = new Map();
  const posts = [];
  let storageListener;
  let controlReadsUntilDisable = -1;
  const now = Date.now();
  const epoch = "active-epoch";
  const archive = (cases, expiresAt = now + 60_000) => ({ version: 1, epoch, expiresAt, cases });
  const alphaCases = Array.from({ length: 2_000 }, (_, index) => ({
    nickname: `alpha-${index}`,
    requestHint: String(index + 1),
    chat: [],
  }));
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch,
      expiresAt: now + 60_000,
      broadcasterId: "100",
      broadcasterLogin: "alpha",
    },
    sudSasavotaPanelCasesV1: [{ nickname: "legacy" }],
    "sudSasavotaPanelCasesV2:id:100": archive([{
      nickname: "alpha-0",
      requestHint: "1",
      appeal: "rich appeal",
      bannedAt: "13:44 · 03.08.26",
      previousBans: 3,
      chat: [{ time: "13:44", author: "moderator", text: "message" }],
    }]),
    "sudSasavotaPanelCasesV2:login:alpha": archive(alphaCases),
    "sudSasavotaPanelCasesV2:login:beta": archive([{ nickname: "beta", requestHint: "2", chat: [] }]),
    "sudSasavotaAutoScanProgressV1:login:alpha": { version: 1, epoch, seenRowKeys: ["request:1"], updatedAt: now },
    "sudSasavotaAutoScanProgressV1:login:beta": { version: 1, epoch, seenRowKeys: ["request:2"], updatedAt: now },
  };
  const window = {
    location: { origin: "https://sud-sasavota.vercel.app" },
    addEventListener: (type, listener) => listeners.set(type, listener),
    postMessage: (message) => posts.push(message),
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const requested = keys === null ? Object.keys(stored) : (Array.isArray(keys) ? keys : [keys]);
          if (requested.includes("sudSasavotaPanelCaptureControlV1") && controlReadsUntilDisable > 0) {
            controlReadsUntilDisable -= 1;
            if (controlReadsUntilDisable === 0) {
              const disabled = { enabled: false, epoch: "disabled-epoch", expiresAt: 0 };
              stored.sudSasavotaPanelCaptureControlV1 = disabled;
              storageListener({ sudSasavotaPanelCaptureControlV1: { newValue: disabled } }, "local");
            }
          }
          return Object.fromEntries(
            requested.filter((key) => key in stored).map((key) => [key, stored[key]]),
          );
        },
        set: async (values) => Object.assign(stored, values),
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: (listener) => { storageListener = listener; } },
    },
  };
  vm.runInNewContext(source, {
    window,
    chrome,
    console,
    crypto: { randomUUID: () => `epoch-${Math.random()}` },
  });
  assert.deepEqual(posts, []);

  listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: { source: "sud-sasavota-site", type: "REQUEST_PANEL_CASES" },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(posts, []);

  listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: {
      source: "sud-sasavota-site",
      type: "REQUEST_PANEL_CASES",
      broadcasterId: "100",
      broadcasterLogin: "alpha",
      expiresAt: now + 60_000,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].mode, "replace");
  assert.equal(posts[0].broadcasterId, "100");
  assert.equal(posts[0].cases.length, 2_000);
  assert.equal(posts[0].cases[0].nickname, "alpha-0");
  assert.equal(posts[0].cases.at(-1).nickname, "alpha-1999");
  assert.equal(posts[0].cases[0].bannedAt, "13:44 · 03.08.26");
  assert.equal(posts[0].cases[0].previousBans, 3);
  assert.equal(posts[0].cases[0].chat.length, 1);
  assert.equal(stored.sudSasavotaPanelCasesV1.length, 1);
  assert.equal(stored["sudSasavotaPanelCasesV2:login:beta"].cases.length, 1);

  stored["sudSasavotaPanelCasesV2:login:alpha"] = archive([
    ...alphaCases,
    { nickname: "new-alpha", requestHint: "2001", chat: [] },
  ]);
  storageListener({
    "sudSasavotaPanelCasesV2:login:alpha": {
      newValue: stored["sudSasavotaPanelCasesV2:login:alpha"],
    },
  }, "local");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(posts.length, 2);
  assert.equal(posts[1].mode, "merge");
  assert.deepEqual(Array.from(posts[1].cases, (item) => item.nickname), ["new-alpha"]);

  stored["sudSasavotaPanelCasesV2:login:alpha"] = archive([
    ...alphaCases,
    { nickname: "blocked-in-flight", requestHint: "2002", chat: [] },
  ]);
  controlReadsUntilDisable = 2;
  storageListener({
    "sudSasavotaPanelCasesV2:login:alpha": {
      newValue: stored["sudSasavotaPanelCasesV2:login:alpha"],
    },
  }, "local");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(posts.length, 2, "a disabled capture must not post an in-flight archive update");

  listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: {
      source: "sud-sasavota-site",
      type: "CLEAR_PANEL_CASES",
      broadcasterId: "100",
      broadcasterLogin: "alpha",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored["sudSasavotaPanelCasesV2:id:100"], undefined);
  assert.equal(stored["sudSasavotaAutoScanProgressV1:login:alpha"], undefined);
  assert.equal(stored["sudSasavotaAutoScanProgressV1:login:beta"].seenRowKeys[0], "request:2");
  assert.equal(stored.sudSasavotaPanelCasesV1, undefined);
  assert.equal(stored["sudSasavotaPanelCasesV2:login:beta"].cases.length, 1);
  assert.equal(posts.at(-1).type, "PANEL_CASES_CLEARED");
  assert.equal(stored.sudSasavotaPanelCaptureControlV1.enabled, false);

  stored.sudSasavotaPanelCasesV1 = [{ nickname: "legacy" }];
  stored["sudSasavotaPanelCasesV2:id:200"] = archive([{ nickname: "beta" }]);
  listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: { source: "sud-sasavota-site", type: "CLEAR_ALL_PANEL_CASES" },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(Object.keys(stored).some((key) => key.startsWith("sudSasavotaPanelCases")), false);
  assert.equal(Object.keys(stored).some((key) => key.startsWith("sudSasavotaAutoScanProgress")), false);
  assert.equal(posts.at(-1).type, "ALL_PANEL_CASES_CLEARED");
  assert.equal(stored.sudSasavotaPanelCaptureControlV1.enabled, false);

  stored["sudSasavotaPanelCasesV2:login:expired"] = archive(
    [{ nickname: "expired", requestHint: "3", chat: [] }],
    now - 1,
  );
  listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: {
      source: "sud-sasavota-site",
      type: "REQUEST_PANEL_CASES",
      broadcasterId: "300",
      broadcasterLogin: "expired",
      expiresAt: now + 60_000,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored["sudSasavotaPanelCasesV2:login:expired"], undefined);
  assert.deepEqual(Array.from(posts.at(-1).cases), []);
});

test("changing the bound broadcaster rotates the capture epoch", async () => {
  const source = await readFile(new URL("../site-bridge.js", import.meta.url), "utf8");
  const listeners = new Map();
  const stored = {};
  let epochNumber = 0;
  const window = {
    location: { origin: "https://sud-sasavota.vercel.app" },
    addEventListener: (type, listener) => listeners.set(type, listener),
    postMessage: () => undefined,
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const requested = keys === null ? Object.keys(stored) : (Array.isArray(keys) ? keys : [keys]);
          return Object.fromEntries(requested.filter((key) => key in stored).map((key) => [key, stored[key]]));
        },
        set: async (values) => Object.assign(stored, values),
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: () => undefined },
    },
  };
  vm.runInNewContext(source, {
    window,
    chrome,
    console,
    crypto: { randomUUID: () => `epoch-${++epochNumber}` },
  });

  const requestCases = (broadcasterId, broadcasterLogin) => listeners.get("message")({
    source: window,
    origin: window.location.origin,
    data: {
      source: "sud-sasavota-site",
      type: "REQUEST_PANEL_CASES",
      broadcasterId,
      broadcasterLogin,
      expiresAt: Date.now() + 60_000,
    },
  });
  requestCases("100", "alpha");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const alphaControl = { ...stored.sudSasavotaPanelCaptureControlV1 };
  assert.equal(alphaControl.broadcasterId, "100");
  assert.equal(alphaControl.broadcasterLogin, "alpha");

  requestCases("200", "beta");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const betaControl = stored.sudSasavotaPanelCaptureControlV1;
  assert.equal(betaControl.broadcasterId, "200");
  assert.equal(betaControl.broadcasterLogin, "beta");
  assert.notEqual(betaControl.epoch, alphaControl.epoch);
});

test("an in-flight Twitch panel capture cannot repopulate storage after its epoch is disabled", async () => {
  const source = await readFile(new URL("../twitch-panel.js", import.meta.url), "utf8");
  const now = Date.now();
  const controlKey = "sudSasavotaPanelCaptureControlV1";
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const enabledControl = {
    enabled: true,
    epoch: "live-epoch",
    expiresAt: now + 60_000,
    broadcasterId: "100",
    broadcasterLogin: "alpha",
  };
  const disabledControl = { enabled: false, epoch: "purged-epoch", expiresAt: 0 };
  const stored = { [controlKey]: enabledControl };
  const timers = [];
  const writes = [];
  let captureRead = false;
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const requested = Array.isArray(keys) ? keys : [keys];
          const result = Object.fromEntries(
            requested.filter((key) => key in stored).map((key) => [key, stored[key]]),
          );
          if (requested.includes(archiveKey) && !captureRead) {
            captureRead = true;
            stored[controlKey] = disabledControl;
          }
          return result;
        },
        set: async (values) => {
          writes.push(values);
          Object.assign(stored, values);
        },
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: () => undefined },
    },
  };
  const window = {
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => undefined,
  };
  const document = {
    hidden: true,
    documentElement: {},
    addEventListener: () => undefined,
  };
  class MutationObserver {
    observe() {}
  }
  const item = {
    nickname: "alpha-user",
    appeal: "appeal",
    bannedAt: "now",
    chat: [],
    requestHint: "request-1",
  };

  vm.runInNewContext(source, {
    globalThis: { SudPanelExtractor: { extractCase: () => item } },
    location: { pathname: "/popout/moderator/alpha/unban-requests" },
    chrome,
    window,
    document,
    MutationObserver,
    console,
  });
  timers[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(captureRead, true);
  assert.equal(writes.some((entry) => archiveKey in entry), false);
  assert.equal(stored[archiveKey], undefined);
});

test("a partial Twitch rescan preserves an already captured previous-ban count", async () => {
  const source = await readFile(new URL("../twitch-panel.js", import.meta.url), "utf8");
  const now = Date.now();
  const controlKey = "sudSasavotaPanelCaptureControlV1";
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const stored = {
    [controlKey]: {
      enabled: true,
      epoch: "live-epoch",
      expiresAt: now + 60_000,
      broadcasterId: "100",
      broadcasterLogin: "alpha",
    },
  };
  const timers = [];
  const chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          (Array.isArray(keys) ? keys : [keys])
            .filter((key) => key in stored)
            .map((key) => [key, stored[key]]),
        ),
        set: async (values) => Object.assign(stored, values),
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: () => undefined },
    },
  };
  const window = {
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => undefined,
  };
  const document = {
    hidden: true,
    documentElement: {},
    addEventListener: () => undefined,
  };
  class MutationObserver {
    observe() {}
  }
  let item = {
    nickname: "alpha-user",
    appeal: "appeal",
    previousBans: 3,
    chat: [],
    requestHint: "request-1",
  };

  vm.runInNewContext(source, {
    globalThis: { SudPanelExtractor: { extractCase: () => item } },
    location: { pathname: "/popout/moderator/alpha/unban-requests" },
    chrome,
    window,
    document,
    MutationObserver,
    console,
  });
  timers[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored[archiveKey].cases[0].previousBans, 3);

  item = { ...item };
  delete item.previousBans;
  timers[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored[archiveKey].cases[0].previousBans, 3);
});

test("background cleanup removes a late stale-epoch write and schedules physical expiry", async () => {
  const source = await readFile(new URL("../background.js", import.meta.url), "utf8");
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const controlKey = "sudSasavotaPanelCaptureControlV1";
  const stored = {
    [controlKey]: { enabled: false, epoch: "purged", expiresAt: 0 },
  };
  let storageListener;
  let alarmListener;
  const alarmCalls = [];
  const chrome = {
    storage: {
      local: {
        get: async (keys) => keys === null
          ? { ...stored }
          : Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys])
              .filter((key) => key in stored)
              .map((key) => [key, stored[key]]),
          ),
        set: async (values) => Object.assign(stored, values),
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: (listener) => { storageListener = listener; } },
    },
    alarms: {
      clear: async (name) => { alarmCalls.push(["clear", name]); },
      create: async (name, options) => { alarmCalls.push(["create", name, options]); },
      onAlarm: { addListener: (listener) => { alarmListener = listener; } },
    },
    runtime: {
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
    },
  };
  vm.runInNewContext(source, {
    chrome,
    crypto: { randomUUID: () => "cleanup-epoch" },
    console,
  });

  stored[archiveKey] = {
    version: 1,
    epoch: "old-epoch",
    expiresAt: Date.now() + 60_000,
    cases: [{ nickname: "late" }],
  };
  storageListener({ [archiveKey]: { newValue: stored[archiveKey] } }, "local");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored[archiveKey], undefined);
  assert.equal(alarmCalls.some(([operation]) => operation === "clear"), true);

  alarmListener({ name: "sudSasavotaEvidenceExpiryV1" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored[archiveKey], undefined);

  stored[controlKey] = { enabled: true, epoch: "legacy-unbound", expiresAt: Date.now() + 60_000 };
  stored[archiveKey] = {
    version: 1,
    epoch: "legacy-unbound",
    expiresAt: Date.now() + 60_000,
    cases: [{ nickname: "wrong-channel" }],
  };
  stored["sudSasavotaAutoScanProgressV1:login:alpha"] = {
    version: 1,
    epoch: "legacy-unbound",
    seenRowKeys: ["request:secret"],
    updatedAt: Date.now(),
  };
  alarmListener({ name: "sudSasavotaEvidenceExpiryV1" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stored[archiveKey], undefined);
  assert.equal(stored["sudSasavotaAutoScanProgressV1:login:alpha"], undefined);
  assert.equal(stored[controlKey].enabled, false);
});
