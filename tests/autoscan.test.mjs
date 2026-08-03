import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../twitch-panel.js", import.meta.url), "utf8");

class MockElement {
  constructor({ tagName = "div", text = "", rect, attrs = {}, style = {}, children = [] } = {}) {
    this.tagName = tagName.toUpperCase();
    this.innerText = text;
    this.textContent = text;
    this.rect = rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    this.attrs = attrs;
    this.style = { display: "block", visibility: "visible", overflowY: "visible", ...style };
    this.children = [];
    this.parentElement = null;
    this.scrollHeight = this.rect.height;
    this.clientHeight = this.rect.height;
    for (const child of children) this.append(child);
  }

  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  closest(selector) {
    if (selector === "button,[role=button]") {
      let current = this;
      while (current) {
        if (current.tagName === "BUTTON" || current.getAttribute("role") === "button") return current;
        current = current.parentElement;
      }
    }
    return null;
  }

  contains(target) {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  matches() {
    return false;
  }

  querySelectorAll(selector) {
    const descendants = this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]);
    if (selector === "*") return descendants;
    if (selector === "button") return descendants.filter((child) => child.tagName === "BUTTON");
    return [];
  }
}

function loadHooks(elements, storageLocal = null) {
  const hooks = {};
  const body = new MockElement({ rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 } });
  const documentElement = new MockElement({ rect: body.rect });
  const document = {
    body,
    documentElement,
    hidden: true,
    defaultView: { innerWidth: 1_920 },
    querySelectorAll: (selector) => {
      if (selector === "button") return elements.filter((element) => element.tagName === "BUTTON");
      return [];
    },
    addEventListener: () => undefined,
  };
  const chrome = {
    storage: {
      local: storageLocal ?? {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
      },
      onChanged: { addListener: () => undefined },
    },
  };
  const window = {
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  };
  class MutationObserver {
    observe() {}
  }
  const extractor = {
    extractCase: () => null,
    normalize: (value) => String(value ?? "").replace(/\s+/g, " ").trim(),
  };
  const globalThis = {
    __SUD_TEST_HOOKS__: hooks,
    innerWidth: 1_920,
    SudPanelExtractor: extractor,
  };

  vm.runInNewContext(source, {
    globalThis,
    location: {
      pathname: "/popout/moderator/alpha/unban-requests",
      href: "https://www.twitch.tv/popout/moderator/alpha/unban-requests",
    },
    chrome,
    window,
    document,
    MutationObserver,
    URL,
    getComputedStyle: (element) => element.style,
    console,
  });
  Object.defineProperties(hooks, {
    __window: { value: window },
    __extractor: { value: extractor },
  });
  return hooks;
}

function createVirtualQueueEnvironment({
  total,
  stored,
  clickCounts,
  startInDetail = false,
  pauseAfterFirstBatch = false,
  rejectBootstrapOnce = false,
}) {
  const hooks = {};
  const rowHeight = 60;
  const windowSize = Math.min(20, total);
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const progressKey = "sudSasavotaAutoScanProgressV1:login:alpha";
  let selectedIndex = startInDetail ? Math.min(63, total - 1) : -1;
  let listVisible = !startInDetail;
  let windowStart = 0;
  let visibleRows = [];
  let storageListener = null;
  let didPause = false;
  let shouldRejectBootstrap = rejectBootstrapOnce;

  const scroller = new MockElement({
    rect: { left: 0, top: 90, right: 380, bottom: 690, width: 380, height: 600 },
    style: { overflowY: "auto" },
  });
  scroller.clientHeight = 600;
  scroller.scrollHeight = Math.max(600, total * rowHeight);
  let scrollTop = 0;

  const renderWindow = () => {
    visibleRows = Array.from({ length: Math.min(windowSize, total - windowStart) }, (_, offset) => {
      const index = windowStart + offset;
      const row = new MockElement({
        tagName: "button",
        text: `user_${String(index).padStart(4, "0")}\n20 minutes ago · appeal ${index}`,
        rect: {
          left: 8,
          top: 100 + offset * rowHeight,
          right: 370,
          bottom: 159 + offset * rowHeight,
          width: 362,
          height: 59,
        },
      });
      row.parentElement = scroller;
      row.scrollIntoView = () => undefined;
      row.click = () => {
        clickCounts[index] += 1;
        selectedIndex = index;
        listVisible = false;
      };
      return row;
    });
  };
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value) => {
      scrollTop = Math.max(0, Math.min(Number(value), scroller.scrollHeight - scroller.clientHeight));
      windowStart = Math.min(Math.max(0, total - windowSize), Math.floor(scrollTop / rowHeight));
      renderWindow();
    },
  });
  scroller.querySelectorAll = (selector) => selector === "button" && listVisible ? visibleRows : [];
  scroller.contains = (target) => listVisible && visibleRows.includes(target);
  renderWindow();

  const backButton = new MockElement({
    tagName: "button",
    text: "Back to requests list",
    rect: { left: 20, top: 20, right: 220, bottom: 60, width: 200, height: 40 },
  });
  backButton.click = () => {
    listVisible = true;
    renderWindow();
  };

  const body = new MockElement({ rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 } });
  const documentElement = new MockElement({ rect: body.rect });
  const document = {
    body,
    documentElement,
    hidden: true,
    defaultView: { innerWidth: 1_920 },
    querySelectorAll: (selector) => selector === "button"
      ? (listVisible ? visibleRows : [backButton])
      : [],
    addEventListener: () => undefined,
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const requested = keys === null ? Object.keys(stored) : (Array.isArray(keys) ? keys : [keys]);
          if (
            shouldRejectBootstrap
            && Array.isArray(keys)
            && requested.includes("sudSasavotaAutoScanV1")
            && requested.includes("sudSasavotaPanelCaptureControlV1")
          ) {
            shouldRejectBootstrap = false;
            throw new Error("transient storage read failure");
          }
          return Object.fromEntries(requested.filter((key) => key in stored).map((key) => [key, stored[key]]));
        },
        set: async (values) => {
          Object.assign(stored, values);
          if (
            pauseAfterFirstBatch
            && !didPause
            && values[progressKey]?.processed >= 64
          ) {
            didPause = true;
            const oldValue = stored.sudSasavotaAutoScanV1;
            stored.sudSasavotaAutoScanV1 = false;
            storageListener?.({
              sudSasavotaAutoScanV1: { oldValue, newValue: false },
            }, "local");
          }
        },
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete stored[key];
        },
      },
      onChanged: { addListener: (listener) => { storageListener = listener; } },
    },
  };
  const window = {
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  };
  class MutationObserver {
    observe() {}
  }
  const extractor = {
    extractCase: () => selectedIndex < 0 ? null : ({
      nickname: `user_${String(selectedIndex).padStart(4, "0")}`,
      appeal: `appeal ${selectedIndex}`,
      bannedAt: "13:44 · 03.08.26",
      previousBans: selectedIndex % 5,
      chat: [{ time: "13:44", author: "moderator", text: `message ${selectedIndex}` }],
      importedAt: new Date(selectedIndex + 1).toISOString(),
      requestHint: `request-${selectedIndex}`,
    }),
    normalize: (value) => String(value ?? "").replace(/\s+/g, " ").trim(),
  };
  vm.runInNewContext(source, {
    globalThis: {
      __SUD_TEST_HOOKS__: hooks,
      innerWidth: 1_920,
      SudPanelExtractor: extractor,
    },
    location: {
      pathname: "/moderator/alpha/unban-requests",
      href: "https://www.twitch.tv/moderator/alpha/unban-requests",
    },
    chrome,
    window,
    document,
    MutationObserver,
    URL,
    getComputedStyle: (element) => element.style,
    console,
  });
  window.setTimeout = (callback, delay) => {
    if (delay < 30_000) callback();
    return 1;
  };
  return { hooks, archiveKey, progressKey, isListVisible: () => listVisible };
}

test("discovers Twitch's plain sidebar row button without touching toolbar or verdict controls", () => {
  const row = new MockElement({
    tagName: "button",
    text: "ongodlevell\n20 минут назад • 67",
    rect: { left: 8, top: 132, right: 370, bottom: 191, width: 362, height: 59 },
  });
  const toolbar = new MockElement({
    tagName: "button",
    text: "Выбрать",
    rect: { left: 8, top: 40, right: 112, bottom: 72, width: 104, height: 32 },
  });
  const verdict = new MockElement({
    tagName: "button",
    text: "Разбанить",
    rect: { left: 1_450, top: 700, right: 1_620, bottom: 755, width: 170, height: 55 },
  });
  const scroller = new MockElement({
    rect: { left: 0, top: 90, right: 380, bottom: 900, width: 380, height: 810 },
    style: { overflowY: "auto" },
    children: [row],
  });
  scroller.clientHeight = 810;
  scroller.scrollHeight = 12_000;
  const hooks = loadHooks([row, toolbar, verdict]);

  assert.equal(hooks.looksLikeRequestRowButton(row), true);
  assert.equal(hooks.looksLikeRequestRowButton(toolbar), false);
  assert.equal(hooks.isDecisionControl(verdict), true);
  assert.equal(hooks.findRequestListScroller(), scroller);
  assert.deepEqual(
    Array.from(hooks.discoverRequestTargets(scroller), ({ target }) => target),
    [row],
  );
});

test("blocks Twitch decision controls from both visible text and accessible labels", () => {
  const hooks = loadHooks([]);
  for (const button of [
    new MockElement({ tagName: "button", text: "Отклонить" }),
    new MockElement({ tagName: "button", text: "Разбанить" }),
    new MockElement({ tagName: "button", text: "Approve request" }),
    new MockElement({ tagName: "button", attrs: { "aria-label": "Deny unban request" } }),
    new MockElement({ tagName: "button", text: "Оставить бан" }),
    new MockElement({ tagName: "button", attrs: { title: "Подтвердить решение" } }),
  ]) {
    assert.equal(hooks.isDecisionControl(button), true, button.innerText || button.getAttribute("aria-label"));
  }

  const legitimateRow = new MockElement({
    tagName: "button",
    text: "appeal_user\n2 часа назад • прошу разбанить, я всё понял",
  });
  assert.equal(hooks.isDecisionControl(legitimateRow), false);
});

test("stops instead of choosing between ambiguous sidebar containers", () => {
  const firstRow = new MockElement({
    tagName: "button",
    text: "first_user\n20 минут назад • appeal",
    rect: { left: 8, top: 130, right: 370, bottom: 190, width: 362, height: 60 },
  });
  const secondRow = new MockElement({
    tagName: "button",
    text: "second_user\n21 минуту назад • appeal",
    rect: { left: 8, top: 230, right: 370, bottom: 290, width: 362, height: 60 },
  });
  for (const [row, top] of [[firstRow, 90], [secondRow, 200]]) {
    const scroller = new MockElement({
      rect: { left: 0, top, right: 380, bottom: top + 300, width: 380, height: 300 },
      style: { overflowY: "auto" },
      children: [row],
    });
    scroller.clientHeight = 300;
    scroller.scrollHeight = 2_000;
  }
  const hooks = loadHooks([firstRow, secondRow]);
  assert.equal(hooks.findRequestListScroller(), null);
});

test("keeps a virtualized row key stable while Twitch's relative time changes", () => {
  const hooks = loadHooks([]);
  const eighteenMinutes = new MockElement({ text: "ongodlevell\n18 минут назад • 67" });
  const nineteenMinutes = new MockElement({ text: "ongodlevell\n19 минут назад • 67" });

  assert.equal(hooks.stableTargetKey(eighteenMinutes), hooks.stableTargetKey(nineteenMinutes));
});

test("binds capture controls to the requested broadcaster and epoch", () => {
  const hooks = loadHooks([]);
  const now = Date.now();
  const control = {
    enabled: true,
    epoch: "epoch-1",
    broadcasterLogin: "alpha",
    expiresAt: now + 60_000,
  };

  assert.equal(hooks.validCaptureControl(control, now)?.epoch, "epoch-1");
  assert.equal(hooks.validCaptureControl({ ...control, broadcasterLogin: "beta" }, now), null);
  assert.equal(hooks.validCaptureControl({ ...control, epoch: "" }, now), null);
});

test("does not treat an unchanged detail panel as a successfully opened request", async () => {
  const hooks = loadHooks([]);
  const unchanged = {
    nickname: "ongodlevell",
    appeal: "67",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 3,
    chat: [],
    requestHint: "request-1",
  };
  hooks.__extractor.extractCase = () => unchanged;
  hooks.__window.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const unchangedFingerprint = JSON.stringify({
    nickname: unchanged.nickname,
    appeal: unchanged.appeal,
    bannedAt: unchanged.bannedAt,
    previousBans: unchanged.previousBans,
    chat: unchanged.chat,
    requestHint: unchanged.requestHint,
  });

  assert.equal(await hooks.waitForDifferentCase(unchangedFingerprint, 0), null);
});

test("waits for Twitch's asynchronously loaded chat, ban date, and ban count to settle", async () => {
  const hooks = loadHooks([]);
  const partial = {
    nickname: "ongodlevell",
    appeal: "67",
    chat: [],
    requestHint: "request-2",
  };
  const complete = {
    ...partial,
    bannedAt: "13:44 · 03.08.26",
    previousBans: 3,
    chat: [{ time: "13:44", author: "satropik", text: "банит ongodlevell" }],
  };
  const sequence = [partial, complete, complete, complete, complete];
  hooks.__extractor.extractCase = () => sequence.shift() ?? complete;
  hooks.__window.setTimeout = (callback) => {
    callback();
    return 1;
  };

  const result = await hooks.waitForDifferentCase("previous-case", {
    nickname: "ongodlevell",
    requestHint: "request-2",
  }, 5_000);
  assert.equal(result, complete);
  assert.equal(result.chat.length, 1);
  assert.equal(result.previousBans, 3);
  assert.equal(result.bannedAt, "13:44 · 03.08.26");
});

test("rejects stale detail evidence until the clicked row identity matches", async () => {
  const hooks = loadHooks([]);
  const stale = {
    nickname: "old_user",
    appeal: "old appeal",
    bannedAt: "13:40 · 03.08.26",
    previousBans: 8,
    chat: [{ time: "13:40", author: "moderator", text: "old" }],
    requestHint: "request-42",
  };
  const expected = {
    ...stale,
    nickname: "expected_user",
    appeal: "new appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [{ time: "13:44", author: "moderator", text: "new" }],
  };
  const sequence = [stale, stale, stale, stale, expected, expected, expected, expected];
  hooks.__extractor.extractCase = () => sequence.shift() ?? expected;
  hooks.__window.setTimeout = (callback) => {
    callback();
    return 1;
  };

  const result = await hooks.waitForDifferentCase("previous-case", {
    nickname: "expected_user",
    requestHint: "request-42",
  }, 5_000);
  assert.equal(result, expected);
  assert.equal(result.nickname, "expected_user");
});

test("never assigns a transitional URL request id to an unverified current snapshot", () => {
  const hooks = loadHooks([]);
  const snapshot = hooks.unverifiedSnapshot({
    nickname: "old_user",
    appeal: "old detail still mounted",
    requestHint: "new-url-request-id",
    chat: [],
  });

  assert.equal(snapshot.requestHint, undefined);
  assert.equal(hooks.caseStorageKey(snapshot), "nickname:old_user");
});

test("detects any trusted request id before accepting an unverified nickname snapshot", () => {
  const hooks = loadHooks([]);
  const snapshot = {
    nickname: "same_user",
    appeal: "transitional detail",
  };

  assert.equal(hooks.hasTrustedNicknameCase([
    { nickname: "SAME_USER", requestHint: "old-request", appeal: "old" },
  ], snapshot), true);
  assert.equal(hooks.hasTrustedNicknameCase([
    { nickname: "same_user", requestHint: "old-request", appeal: "old" },
    { nickname: "SAME_USER", requestHint: "new-request", appeal: "new" },
  ], snapshot), true);
  assert.equal(hooks.hasTrustedNicknameCase([], snapshot), false);
  assert.equal(hooks.hasTrustedNicknameCase([
    { nickname: "same_user", requestHint: "old-request" },
  ], { ...snapshot, requestHint: "verified-new-request" }), false);
});

test("does not write a fresh no-id snapshot over one older trusted request", async () => {
  const now = Date.now();
  const controlKey = "sudSasavotaPanelCaptureControlV1";
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const oldCase = {
    nickname: "same_user",
    requestHint: "old-request",
    appeal: "old appeal",
    bannedAt: "yesterday",
    previousBans: 2,
    chat: [{ time: "12:00", author: "moderator", text: "old evidence" }],
  };
  const stored = {
    [controlKey]: {
      enabled: true,
      epoch: "trusted-epoch",
      broadcasterLogin: "alpha",
      expiresAt: now + 60_000,
    },
    [archiveKey]: {
      version: 1,
      epoch: "trusted-epoch",
      expiresAt: now + 60_000,
      cases: [oldCase],
    },
  };
  let writes = 0;
  const storageLocal = {
    get: async (keys) => {
      const requested = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(requested.filter((key) => key in stored).map((key) => [key, stored[key]]));
    },
    set: async (values) => {
      writes += 1;
      Object.assign(stored, values);
    },
    remove: async () => undefined,
  };
  const hooks = loadHooks([], storageLocal);

  const changed = await hooks.storeCases([{
    nickname: "SAME_USER",
    appeal: "fresh but unverified appeal",
    bannedAt: "today",
    previousBans: 3,
    chat: [{ time: "13:00", author: "moderator", text: "fresh evidence" }],
  }]);

  assert.equal(changed, false);
  assert.equal(writes, 0);
  assert.equal(stored[archiveKey].cases.length, 1);
  assert.equal(stored[archiveKey].cases[0], oldCase);
});

test("enforces deterministic UTF-8 byte budgets for cases and the full archive", () => {
  const hooks = loadHooks([]);
  const oversizedCase = {
    nickname: "large_user",
    requestHint: "large-request",
    appeal: "я".repeat(20_000),
    chat: Array.from({ length: 50 }, (_, index) => ({
      time: "13:44",
      author: "moderator",
      text: `${index}: ${"я".repeat(2_000)}`,
    })),
  };
  const fittedCase = hooks.fitCaseToByteBudget(oversizedCase);
  assert.ok(fittedCase);
  assert.ok(hooks.utf8ByteLength(fittedCase) <= 32 * 1024);
  assert.ok(fittedCase.chat.length < oversizedCase.chat.length);

  const cases = Array.from({ length: 850 }, (_, index) => ({
    nickname: `user_${index}`,
    requestHint: `request-${index}`,
    appeal: "я".repeat(15_000),
    chat: [],
  }));
  const fittedArchive = hooks.fitArchiveToByteBudget(cases);
  assert.ok(fittedArchive.length < cases.length);
  assert.ok(hooks.utf8ByteLength(fittedArchive) <= 24 * 1024 * 1024);
  assert.equal(fittedArchive[0].requestHint, "request-0");
});

test("releases the scanner lock after a rejected bootstrap read so the next scan succeeds", async () => {
  const now = Date.now();
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "retry-epoch",
      broadcasterLogin: "alpha",
      expiresAt: now + 60_000,
    },
  };
  const clicks = new Uint16Array(1);
  const environment = createVirtualQueueEnvironment({
    total: 1,
    stored,
    clickCounts: clicks,
    rejectBootstrapOnce: true,
  });

  await environment.hooks.autoScanQueue();
  assert.equal(clicks[0], 0);
  await environment.hooks.autoScanQueue();

  assert.equal(clicks[0], 1);
  assert.equal(stored[environment.progressKey].processed, 1);
  assert.equal(stored[environment.progressKey].complete, true);
});

test("resumes a persisted batch in a fresh VM and returns from detail without reclicking rows", async () => {
  const total = 70;
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "resume-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
  };
  const clicks = new Uint16Array(total);
  const firstRun = createVirtualQueueEnvironment({
    total,
    stored,
    clickCounts: clicks,
    pauseAfterFirstBatch: true,
  });
  await firstRun.hooks.autoScanQueue();

  assert.equal(stored[firstRun.progressKey].processed, 64);
  assert.equal(clicks.slice(0, 64).every((count) => count === 1), true);
  assert.equal(clicks.slice(64).every((count) => count === 0), true);

  stored.sudSasavotaAutoScanV1 = true;
  const secondRun = createVirtualQueueEnvironment({
    total,
    stored,
    clickCounts: clicks,
    startInDetail: true,
  });
  assert.equal(secondRun.isListVisible(), false);
  await secondRun.hooks.autoScanQueue();

  assert.equal(secondRun.isListVisible(), true);
  assert.equal(clicks.every((count) => count === 1), true);
  assert.equal(stored[secondRun.progressKey].processed, total);
  assert.equal(stored[secondRun.progressKey].complete, true);
  const requestIds = stored[secondRun.archiveKey].cases
    .map((item) => item.requestHint)
    .filter(Boolean);
  assert.equal(stored[secondRun.archiveKey].cases.length, total);
  assert.equal(stored[secondRun.archiveKey].cases.every((item) => Boolean(item.requestHint)), true);
  assert.equal(new Set(requestIds).size, total);
});

test("revalidates a virtualized button's identity immediately before clicking", () => {
  assert.match(
    source,
    /await delay\(80\)[\s\S]*?discoverRequestTargets\(scroller\)[\s\S]*?candidate\.target === current\.target && candidate\.key === entry\.key[\s\S]*?stableTargetKey\(revalidated\.target\) !== entry\.key[\s\S]*?revalidated\.target\.click\(\)/,
  );
});

test("keeps the scanner and archive capacity above a 2,000-request Twitch queue", async () => {
  const bridgeSource = await readFile(new URL("../site-bridge.js", import.meta.url), "utf8");
  let importSource = "";
  try {
    importSource = await readFile(new URL("../../site/app/twitch-panel-import.ts", import.meta.url), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  assert.match(source, /const MAX_SCAN_CASES = 5_000/);
  assert.match(source, /while \(runId === autoScanRunId && seen\.size \+ queuedKeys\.size < MAX_SCAN_CASES\)/);
  assert.match(source, /const SCAN_BATCH_SIZE = 64/);
  assert.doesNotMatch(source, /autoScanAttempts\s*>=/);
  assert.doesNotMatch(source, /discoverRequestTargets[\s\S]{0,1_500}slice\(0,\s*(?:100|200)\)/);
  assert.match(bridgeSource, /const MAX_ARCHIVED_CASES = 5_000/);
  if (importSource) assert.match(importSource, /const MAX_CASES = 5_000/);
});

test("supports both ordinary Twitch Mod View and popout unban-request routes", () => {
  assert.match(source, /parts\[0\] === "popout" && parts\[1\] === "moderator"/);
  assert.match(source, /parts\[0\] === "moderator"\) return parts\[1\]/);
  assert.match(source, /parts\[0\] === "u"\) return parts\[1\]/);
});

test("traverses 2,000 virtualized Twitch rows exactly once and persists resumable batches", async () => {
  const total = 2_000;
  const windowSize = 20;
  const rowHeight = 60;
  const hooks = {};
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "virtual-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
  };
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha";
  const progressKey = "sudSasavotaAutoScanProgressV1:login:alpha";
  const clickCounts = new Uint16Array(total);
  let archiveWrites = 0;
  let selectedIndex = -1;
  let windowStart = 0;
  let visibleRows = [];

  const scroller = new MockElement({
    rect: { left: 0, top: 90, right: 380, bottom: 690, width: 380, height: 600 },
    style: { overflowY: "auto" },
  });
  scroller.clientHeight = 600;
  scroller.scrollHeight = total * rowHeight;
  let scrollTop = 0;

  const renderWindow = () => {
    visibleRows = Array.from({ length: Math.min(windowSize, total - windowStart) }, (_, offset) => {
      const index = windowStart + offset;
      const row = new MockElement({
        tagName: "button",
        text: `user_${String(index).padStart(4, "0")}\n20 минут назад • appeal ${index}`,
        rect: {
          left: 8,
          top: 100 + offset * rowHeight,
          right: 370,
          bottom: 159 + offset * rowHeight,
          width: 362,
          height: 59,
        },
      });
      row.parentElement = scroller;
      row.scrollIntoView = () => undefined;
      row.click = () => {
        clickCounts[index] += 1;
        selectedIndex = index;
      };
      return row;
    });
  };
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value) => {
      scrollTop = Math.max(0, Math.min(Number(value), scroller.scrollHeight - scroller.clientHeight));
      windowStart = Math.min(total - windowSize, Math.floor(scrollTop / rowHeight));
      renderWindow();
    },
  });
  scroller.querySelectorAll = (selector) => selector === "button" ? visibleRows : [];
  scroller.contains = (target) => visibleRows.includes(target);
  renderWindow();

  const body = new MockElement({ rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 } });
  const documentElement = new MockElement({ rect: body.rect });
  const document = {
    body,
    documentElement,
    hidden: true,
    defaultView: { innerWidth: 1_920 },
    querySelectorAll: (selector) => selector === "button" ? visibleRows : [],
    addEventListener: () => undefined,
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null) return { ...stored };
          const requested = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(requested.filter((key) => key in stored).map((key) => [key, stored[key]]));
        },
        set: async (values) => {
          if (archiveKey in values) archiveWrites += 1;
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
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  };
  class MutationObserver {
    observe() {}
  }
  const extractor = {
    extractCase: () => selectedIndex < 0 ? null : ({
      nickname: `user_${String(selectedIndex).padStart(4, "0")}`,
      appeal: `appeal ${selectedIndex}`,
      bannedAt: "13:44 · 03.08.26",
      previousBans: selectedIndex % 5,
      chat: [{ time: "13:44", author: "moderator", text: `message ${selectedIndex}` }],
      importedAt: new Date(0).toISOString(),
      requestHint: `request-${selectedIndex}`,
    }),
    normalize: (value) => String(value ?? "").replace(/\s+/g, " ").trim(),
  };
  const sandboxGlobal = {
    __SUD_TEST_HOOKS__: hooks,
    innerWidth: 1_920,
    SudPanelExtractor: extractor,
  };

  vm.runInNewContext(source, {
    globalThis: sandboxGlobal,
    location: {
      pathname: "/moderator/alpha/unban-requests",
      href: "https://www.twitch.tv/moderator/alpha/unban-requests",
    },
    chrome,
    window,
    document,
    MutationObserver,
    URL,
    getComputedStyle: (element) => element.style,
    console,
  });
  window.setTimeout = (callback, delay) => {
    if (delay < 30_000) callback();
    return 1;
  };

  await hooks.autoScanQueue();

  assert.equal(clickCounts.every((count) => count === 1), true);
  assert.equal(stored[archiveKey].cases.length, total);
  assert.equal(stored[progressKey].processed, total);
  assert.equal(stored[progressKey].complete, true);
  assert.equal(archiveWrites, Math.ceil(total / 64));
});
