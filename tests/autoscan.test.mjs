import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

let sitePanelImport = null;
try {
  sitePanelImport = await import("../../site/app/twitch-panel-import.ts");
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
}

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
  const body = new MockElement({
    text: "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1",
    rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 },
  });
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
    __document: { value: document },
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
  stickyRequestHint = "",
  initialSelectedIndex = null,
  keepListVisibleInDetail = false,
  asyncDetailPolls = 0,
  failFirstClicksForIndex = -1,
  failClickCount = 0,
  clockStepMs = 0,
  hydrationBodyText = "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1",
}) {
  const hooks = {};
  const rowHeight = 60;
  const windowSize = Math.min(20, total);
  const captureEpoch = stored.sudSasavotaPanelCaptureControlV1?.epoch;
  const archiveKey = `sudSasavotaPanelCasesV2:login:alpha:epoch:${captureEpoch}`;
  const progressKey = `sudSasavotaAutoScanProgressV1:login:alpha:epoch:${captureEpoch}`;
  let selectedIndex = Number.isInteger(initialSelectedIndex)
    ? Math.max(0, Math.min(initialSelectedIndex, total - 1))
    : startInDetail ? Math.min(63, total - 1) : -1;
  let pendingSelectedIndex = -1;
  let staleDetailPolls = 0;
  let listVisible = keepListVisibleInDetail || !startInDetail;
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
        if (asyncDetailPolls > 0) {
          pendingSelectedIndex = index;
          staleDetailPolls = asyncDetailPolls;
        } else {
          selectedIndex = index;
        }
        if (!keepListVisibleInDetail) listVisible = false;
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

  const body = new MockElement({
    text: hydrationBodyText,
    rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 },
  });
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
  const NativeDate = Date;
  let fakeNow = NativeDate.now();
  const ContextDate = clockStepMs > 0
    ? class extends NativeDate {
        static now() {
          fakeNow += clockStepMs;
          return fakeNow;
        }
      }
    : NativeDate;
  const extractor = {
    extractCase: () => {
      if (pendingSelectedIndex >= 0) {
        if (staleDetailPolls > 0) staleDetailPolls -= 1;
        else {
          selectedIndex = pendingSelectedIndex;
          pendingSelectedIndex = -1;
        }
      }
      const incomplete = selectedIndex === failFirstClicksForIndex && clickCounts[selectedIndex] <= failClickCount;
      return selectedIndex < 0 ? null : ({
        nickname: `user_${String(selectedIndex).padStart(4, "0")}`,
        appeal: `appeal ${selectedIndex}`,
        bannedAt: incomplete ? undefined : "13:44 · 03.08.26",
        previousBans: incomplete ? undefined : selectedIndex % 5,
        chat: incomplete ? [] : [{
          time: "13:44",
          author: `user_${String(selectedIndex).padStart(4, "0")}`,
          text: `message ${selectedIndex}`,
        }],
        importedAt: new Date(selectedIndex + 1).toISOString(),
        requestHint: stickyRequestHint || `request-${selectedIndex}`,
      });
    },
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
      href: stickyRequestHint
        ? `https://www.twitch.tv/moderator/alpha/unban-requests?id=${stickyRequestHint}`
        : "https://www.twitch.tv/moderator/alpha/unban-requests",
    },
    chrome,
    window,
    document,
    MutationObserver,
    Date: ContextDate,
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

test("keeps separator characters that are part of the appeal identity", () => {
  const hooks = loadHooks([]);
  const row = new MockElement({ text: "ongodlevell\n20 минут назад · часть 1 · часть 2" });
  const identity = hooks.expectedIdentityForTarget({ key: hooks.stableTargetKey(row), target: row });

  assert.equal(identity.nickname, "ongodlevell");
  assert.equal(identity.appeal, "часть 1 · часть 2");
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
  hooks.__document.body.innerText = "Журналы чата (1)\nЗабанен: satropik 13:44 · 03.08.26\nБаны 3";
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
    chat: [{ time: "13:44", author: "ongodlevell", text: "message" }],
  };
  const sequence = [partial, partial, partial, partial, partial, complete, complete, complete, complete];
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

test("waits for all 17 advertised chat rows instead of accepting the first hydrated row", async () => {
  const hooks = loadHooks([]);
  hooks.__document.body.innerText = "Журналы чата (17)\nЗабанен: satropik 13:44 · 03.08.26\nБаны 3";
  const makeCase = (count) => ({
    nickname: "slow_user",
    appeal: "appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 3,
    chat: Array.from({ length: count }, (_, index) => ({
      time: "13:44",
      author: "slow_user",
      text: `message ${index}`,
    })),
  });
  const partial = makeCase(1);
  const complete = makeCase(17);
  const sequence = [partial, partial, partial, partial, partial, complete, complete, complete, complete];
  hooks.__extractor.extractCase = () => sequence.shift() ?? complete;
  hooks.__window.setTimeout = (callback) => {
    callback();
    return 1;
  };

  const result = await hooks.waitForDifferentCase("previous-case", { nickname: "slow_user" }, 5_000);
  assert.equal(result.chat.length, 17);
  assert.equal(hooks.detailHydrationReadiness(result).ready, true);
});

test("waits for the complete advertised chat history", () => {
  const hooks = loadHooks([]);
  hooks.__document.body.innerText = "Chat logs (48)\nBanned: 13:44 · 03.08.26\nBans 3";
  const item = {
    nickname: "large_chat",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 3,
    chat: Array.from({ length: 48 }, (_, index) => ({ author: "large_chat", text: `message ${index}` })),
  };

  const readiness = hooks.detailHydrationReadiness(item);
  assert.equal(readiness.requiredChatLines, 48);
  assert.equal(readiness.ready, true);
});

test("only clicks the dedicated load-previous-chat control in the detail pane", () => {
  const loadPrevious = new MockElement({
    tagName: "button",
    text: "Загрузить предыдущие 15",
    rect: { left: 620, top: 180, right: 860, bottom: 220, width: 240, height: 40 },
  });
  const sidebarControl = new MockElement({
    tagName: "button",
    text: "Загрузить предыдущие",
    rect: { left: 10, top: 180, right: 250, bottom: 220, width: 240, height: 40 },
  });
  const hooks = loadHooks([sidebarControl, loadPrevious]);

  assert.equal(hooks.findLoadPreviousChatButton(), loadPrevious);
  assert.equal(hooks.detailHydrationReadiness({
    nickname: "alpha",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [{ author: "alpha", text: "message" }],
  }).ready, false);
});

test("gives a stale Chat logs (0) marker time to hydrate for the newly selected case", async () => {
  const hooks = loadHooks([]);
  hooks.__document.body.innerText = "Chat logs (0)\nBanned: 13:44 · 03.08.26\nBans 1";
  const empty = {
    nickname: "zero_then_one",
    appeal: "appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [],
  };
  const hydrated = {
    ...empty,
    chat: [{ time: "13:44", author: "zero_then_one", text: "late message" }],
  };
  let polls = 0;
  hooks.__extractor.extractCase = () => {
    polls += 1;
    // Regression: the old implementation accepted zero after 12 stable polls.
    // Twitch can hydrate later than that, so the real row appears on poll 13.
    if (polls <= 12) return empty;
    hooks.__document.body.innerText = "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1";
    return hydrated;
  };
  hooks.__window.setTimeout = (callback) => {
    callback();
    return 1;
  };

  const result = await hooks.waitForDifferentCase("previous-case", { nickname: "zero_then_one" }, 5_000);
  assert.equal(result.chat.length, 1);
  assert.ok(polls >= 16);
});

test("does not treat loaded ban facts as proof that the chat section is hydrated", () => {
  const hooks = loadHooks([]);
  hooks.__document.body.innerText = "Banned: moderator 13:44 · 03.08.26\nBans 3";
  const readiness = hooks.detailHydrationReadiness({
    nickname: "no_chat_marker",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 3,
    chat: [],
  });

  assert.equal(readiness.ready, false);
  assert.equal(readiness.blocking, true);
});

test("rejects a stale previous-case chat marker whose rows belong to another nickname", () => {
  const hooks = loadHooks([]);
  hooks.__document.body.innerText = "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1";
  const readiness = hooks.detailHydrationReadiness({
    nickname: "new_user",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [{ time: "13:40", author: "old_user", text: "stale message" }],
  });

  assert.equal(readiness.ready, false);
  assert.equal(readiness.blocking, true);
});

test("uses the row nickname instead of a truncated appeal or sticky URL id", () => {
  const hooks = loadHooks([]);
  assert.equal(hooks.matchesExpectedIdentity({
    nickname: "same_user",
    appeal: "full appeal text that differs from the queue preview",
    requestHint: "sticky-old-id",
  }, {
    nickname: "same_user",
    appeal: "truncated preview",
    requestHint: "trusted-row-id",
  }), true);
});

test("fails closed when a request row has only a potentially sticky URL id", () => {
  const hooks = loadHooks([]);
  assert.equal(hooks.matchesExpectedIdentity({
    nickname: "unknown_user",
    requestHint: "11",
  }, {
    nickname: "",
    requestHint: "11",
  }), false);
});

test("rejects stale detail evidence until the clicked row identity matches", async () => {
  const hooks = loadHooks([]);
  const stale = {
    nickname: "old_user",
    appeal: "old appeal",
    bannedAt: "13:40 · 03.08.26",
    previousBans: 8,
    chat: [{ time: "13:40", author: "old_user", text: "old" }],
    requestHint: "request-42",
  };
  const expected = {
    ...stale,
    nickname: "expected_user",
    appeal: "new appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [{ time: "13:44", author: "expected_user", text: "new" }],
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

test("drops a sticky URL id after a plain Twitch row verifies the nickname", () => {
  const hooks = loadHooks([]);
  const snapshot = hooks.verifiedSnapshot({
    nickname: "hoodrxchx",
    appeal: "appeal",
    requestHint: "11",
    chat: [],
  }, { nickname: "hoodrxchx", requestHint: "" });

  assert.equal(snapshot.requestHint, undefined);
  assert.equal(hooks.caseStorageKey(snapshot), "nickname:hoodrxchx");
});

test("keeps a request id only when the clicked Twitch row supplied that id", () => {
  const hooks = loadHooks([]);
  const snapshot = hooks.verifiedSnapshot({
    nickname: "hoodrxchx",
    appeal: "appeal",
    requestHint: "stale-url-id",
    chat: [],
  }, { nickname: "hoodrxchx", requestHint: "trusted-row-id" });

  assert.equal(snapshot.requestHint, "trusted-row-id");
  assert.equal(hooks.caseStorageKey(snapshot), "request:trusted-row-id");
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
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha:epoch:trusted-epoch";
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

test("persists removal of a legacy sticky-id duplicate after row verification", async () => {
  const now = Date.now();
  const controlKey = "sudSasavotaPanelCaptureControlV1";
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha:epoch:migration-epoch";
  const nicknameCase = {
    nickname: "same_user",
    appeal: "current appeal",
    bannedAt: "today",
    previousBans: 3,
    chat: [{ time: "13:00", author: "moderator", text: "current evidence" }],
  };
  const stored = {
    [controlKey]: {
      enabled: true,
      epoch: "migration-epoch",
      broadcasterLogin: "alpha",
      expiresAt: now + 60_000,
    },
    [archiveKey]: {
      version: 1,
      epoch: "migration-epoch",
      expiresAt: now + 60_000,
      cases: [{ ...nicknameCase, requestHint: "11" }, nicknameCase],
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

  const changed = await hooks.storeCases([nicknameCase], null, { replaceTrustedNickname: true });

  assert.equal(changed, true);
  assert.equal(writes, 1);
  assert.equal(stored[archiveKey].cases.length, 1);
  assert.equal(stored[archiveKey].cases[0].requestHint, undefined);
});

test("enforces deterministic UTF-8 byte budgets for cases and the full archive", () => {
  const hooks = loadHooks([]);
  const oversizedCase = {
    nickname: "large_user",
    requestHint: "large-request",
    appeal: "я".repeat(5_000),
    chat: Array.from({ length: 50 }, (_, index) => ({
      time: "13:44",
      author: "moderator",
      text: `${index}: ${"я".repeat(2_000)}`,
    })),
  };
  const fittedCase = hooks.fitCaseToByteBudget(oversizedCase);
  assert.ok(fittedCase);
  assert.ok(hooks.utf8ByteLength(fittedCase) <= 1024 * 1024);
  assert.equal(fittedCase.chat.length, 50);
  assert.match(fittedCase.chat[fittedCase.chat.length - 1].text, /^49:/);
  const survivingIndexes = Array.from(fittedCase.chat, (line) => Number(line.text.split(":", 1)[0]));
  assert.deepEqual(
    survivingIndexes,
    Array.from({ length: survivingIndexes.length }, (_, index) => 50 - survivingIndexes.length + index),
  );

  const cases = Array.from({ length: 850 }, (_, index) => ({
    nickname: `user_${index}`,
    requestHint: `request-${index}`,
    appeal: "я".repeat(15_000),
    chat: [],
  }));
  const fittedArchive = hooks.fitArchiveToByteBudget(cases);
  assert.equal(fittedArchive.length, cases.length);
  assert.ok(hooks.utf8ByteLength(fittedArchive) <= 128 * 1024 * 1024);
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

test("stops autoscan retries when Chrome invalidates the extension context", async () => {
  const invalidated = new Error("Extension context invalidated.");
  const storageLocal = {
    get: async () => { throw invalidated; },
    set: async () => { throw invalidated; },
    remove: async () => { throw invalidated; },
  };
  const hooks = loadHooks([], storageLocal);
  let scheduledTimers = 0;
  hooks.__window.setTimeout = () => {
    scheduledTimers += 1;
    return scheduledTimers;
  };

  await hooks.autoScanQueue();

  assert.equal(hooks.isExtensionContextInvalidated(), true);
  assert.equal(scheduledTimers, 0);
});

test("passive collection handles context invalidation without an unhandled retry loop", async () => {
  const invalidated = new Error("Extension context invalidated.");
  const storageLocal = {
    get: async () => { throw invalidated; },
    set: async () => { throw invalidated; },
    remove: async () => { throw invalidated; },
  };
  const hooks = loadHooks([], storageLocal);
  hooks.__extractor.extractCase = () => ({
    nickname: "passive_user",
    appeal: "appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [{ time: "13:44", author: "passive_user", text: "message" }],
  });
  let scheduledTimers = 0;
  hooks.__window.setTimeout = (callback) => {
    scheduledTimers += 1;
    callback();
    return scheduledTimers;
  };

  hooks.scheduleCollection(0);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(hooks.isExtensionContextInvalidated(), true);
  const timersAfterInvalidation = scheduledTimers;
  hooks.scheduleCollection(0);
  hooks.scheduleAutoScan(0);
  assert.equal(scheduledTimers, timersAfterInvalidation);
});

test("passive collection never archives Twitch's transient Chat logs (0)", async () => {
  const epoch = "passive-zero-epoch";
  const archiveKey = `sudSasavotaPanelCasesV2:login:alpha:epoch:${epoch}`;
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch,
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
  };
  const storageLocal = {
    get: async (keys) => Object.fromEntries(
      (Array.isArray(keys) ? keys : [keys])
        .filter((key) => key in stored)
        .map((key) => [key, stored[key]]),
    ),
    set: async (values) => Object.assign(stored, values),
    remove: async () => undefined,
  };
  const hooks = loadHooks([], storageLocal);
  let item = {
    nickname: "late_chat_user",
    appeal: "appeal",
    bannedAt: "13:44 · 03.08.26",
    previousBans: 1,
    chat: [],
  };
  hooks.__extractor.extractCase = () => item;
  hooks.__document.body.innerText = "Chat logs (0)\nBanned: 13:44 · 03.08.26\nBans 1";
  const transientResult = await hooks.collectCurrent();
  assert.equal(transientResult, null);
  assert.equal(stored[archiveKey], undefined, "a transient zero must not be persisted passively");

  item = {
    ...item,
    chat: [{ time: "13:44", author: "late_chat_user", text: "late message" }],
  };
  hooks.__document.body.innerText = "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1";
  const hydratedResult = await hooks.collectCurrent();
  assert.equal(hydratedResult.stored, true);
  assert.equal(stored[archiveKey].cases[0].chat[0].text, "late message");
});

test("ignores version-2 progress and rescans evidence captured before hydration hardening", async () => {
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "progress-v3-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
    "sudSasavotaAutoScanProgressV1:login:alpha:epoch:progress-v3-epoch": {
      version: 2,
      epoch: "progress-v3-epoch",
      seenRowKeys: ["row:stale-complete"],
      processed: 1,
      complete: true,
      updatedAt: Date.now(),
    },
  };
  const clicks = new Uint16Array(1);
  const environment = createVirtualQueueEnvironment({ total: 1, stored, clickCounts: clicks });

  await environment.hooks.autoScanQueue();

  assert.equal(clicks[0], 1);
  assert.equal(stored[environment.progressKey].version, 3);
  assert.equal(stored[environment.progressKey].processed, 1);
  assert.equal(stored[environment.archiveKey].cases.length, 1);
});

test("does not save or mark a case seen before Twitch renders hydration markers", async () => {
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "no-markers-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
  };
  const clicks = new Uint16Array(1);
  const environment = createVirtualQueueEnvironment({
    total: 1,
    stored,
    clickCounts: clicks,
    hydrationBodyText: "",
    clockStepMs: 1_000,
  });

  await environment.hooks.autoScanQueue();

  assert.equal(stored[environment.archiveKey], undefined);
  assert.equal(stored[environment.progressKey].processed, 0);
  assert.equal(stored[environment.progressKey].complete, false);
});

test("stores all plain Twitch rows when the page URL keeps one stale request id", async () => {
  const total = 3;
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "sticky-url-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60_000,
    },
  };
  const clicks = new Uint16Array(total);
  const environment = createVirtualQueueEnvironment({
    total,
    stored,
    clickCounts: clicks,
    stickyRequestHint: "11",
    initialSelectedIndex: 2,
    keepListVisibleInDetail: true,
    asyncDetailPolls: 2,
  });

  await environment.hooks.autoScanQueue();

  assert.equal(stored[environment.progressKey].processed, 3);
  assert.equal(stored[environment.archiveKey].cases.length, 3);
  assert.equal(stored[environment.archiveKey].cases.every((item) => !item.requestHint), true);
  assert.deepEqual(
    new Set(stored[environment.archiveKey].cases.map((item) => item.nickname)),
    new Set(["user_0000", "user_0001", "user_0002"]),
  );
  assert.equal(clicks.every((count) => count === 1), true);

  if (sitePanelImport) {
    const imports = sitePanelImport.mergeTwitchPanelImports(
      [],
      sitePanelImport.parseTwitchPanelCases(stored[environment.archiveKey].cases),
    );
    for (let index = 0; index < total; index += 1) {
      const nickname = `user_${String(index).padStart(4, "0")}`;
      const imported = sitePanelImport.findTwitchPanelCase(nickname, imports, String(11 + index));
      assert.ok(imported);
      assert.equal(imported.requestHint, undefined);
      assert.equal(imported.chat[0].text, `message ${index}`);
    }
    assert.equal(sitePanelImport.findTwitchPanelCase("user_0001", imports, "11")?.chat[0].text, "message 1");
  }
});

test("does not mark a failed lower virtualized row complete and retries it on the next scan", async () => {
  const total = 30;
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "failed-lower-row-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60 * 60 * 1000,
    },
  };
  const clicks = new Uint16Array(total);
  const environment = createVirtualQueueEnvironment({
    total,
    stored,
    clickCounts: clicks,
    failFirstClicksForIndex: 25,
    failClickCount: 2,
    clockStepMs: 500,
  });

  await environment.hooks.autoScanQueue();
  assert.ok(stored[environment.progressKey], `missing progress; stored keys: ${Object.keys(stored).join(", ")}`);
  assert.equal(stored[environment.progressKey].processed, 29);
  assert.equal(stored[environment.progressKey].complete, false);
  assert.equal(clicks[25], 2);

  await environment.hooks.autoScanQueue();
  assert.equal(stored[environment.progressKey].processed, 30);
  assert.equal(stored[environment.progressKey].complete, true);
  assert.equal(clicks[25], 3);
  assert.equal(stored[environment.archiveKey].cases.length, 30);
  assert.equal(clicks.every((count, index) => count === (index === 25 ? 3 : 1)), true);
  assert.equal(new Set(stored[environment.archiveKey].cases.map((item) => item.nickname)).size, 30);
});

test("marks a tail batch complete after a transient row failure is recovered", async () => {
  const total = 3;
  const stored = {
    sudSasavotaPanelCaptureControlV1: {
      enabled: true,
      epoch: "transient-tail-epoch",
      broadcasterLogin: "alpha",
      expiresAt: Date.now() + 60 * 60 * 1000,
    },
  };
  const clicks = new Uint16Array(total);
  const environment = createVirtualQueueEnvironment({
    total,
    stored,
    clickCounts: clicks,
    failFirstClicksForIndex: 2,
    failClickCount: 1,
    clockStepMs: 500,
  });

  await environment.hooks.autoScanQueue();

  assert.equal(stored[environment.progressKey].processed, 3);
  assert.equal(stored[environment.progressKey].complete, true);
  assert.deepEqual(Array.from(clicks), [1, 1, 2]);
  assert.equal(stored[environment.archiveKey].cases.length, 3);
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
  assert.equal(stored[secondRun.archiveKey].cases.length, total);
  assert.equal(stored[secondRun.archiveKey].cases.every((item) => !item.requestHint), true);
  assert.equal(new Set(stored[secondRun.archiveKey].cases.map((item) => item.nickname)).size, total);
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
  const archiveKey = "sudSasavotaPanelCasesV2:login:alpha:epoch:virtual-epoch";
  const progressKey = "sudSasavotaAutoScanProgressV1:login:alpha:epoch:virtual-epoch";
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

  const body = new MockElement({
    text: "Chat logs (1)\nBanned: 13:44 · 03.08.26\nBans 1",
    rect: { left: 0, top: 0, right: 1_920, bottom: 1_080, width: 1_920, height: 1_080 },
  });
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
      chat: [{
        time: "13:44",
        author: `user_${String(selectedIndex).padStart(4, "0")}`,
        text: `message ${selectedIndex}`,
      }],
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
