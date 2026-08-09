(function runTwitchPanelImporter() {
  "use strict";

  if (!globalThis.SudPanelExtractor) return;

  function broadcasterLoginFromPath(pathname) {
    let parts;
    try {
      parts = pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part).toLowerCase());
    } catch {
      return "";
    }
    if (!parts.includes("unban-requests")) return "";
    if (parts[0] === "popout" && parts[1] === "moderator") return parts[2] || "";
    if (parts[0] === "moderator") return parts[1] || "";
    if (parts[0] === "u") return parts[1] || "";
    return "";
  }

  const broadcasterLogin = broadcasterLoginFromPath(location.pathname);
  if (!/^[a-z0-9_]{2,25}$/.test(broadcasterLogin)) return;

  const STORAGE_PREFIX = `sudSasavotaPanelCasesV2:login:${broadcasterLogin}:epoch:`;
  const AUTO_SCAN_KEY = "sudSasavotaAutoScanV1";
  const AUTO_SCAN_PROGRESS_PREFIX = `sudSasavotaAutoScanProgressV1:login:${broadcasterLogin}:epoch:`;
  const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
  const SCAN_ERROR_PREFIX = `sudSasavotaAutoScanErrorV1:login:${broadcasterLogin}:epoch:`;
  const SCAN_HEALTH_PREFIX = `sudSasavotaAutoScanHealthV1:login:${broadcasterLogin}:epoch:`;
  const CONTEXT_PING = "SUD_SASAVOTA_CONTEXT_PING";
  const ARCHIVE_VERSION = 1;
  const SCAN_PROGRESS_VERSION = 3;
  const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
  const SCAN_CLICK_DELAY_MS = 750;
  const SCAN_SCROLL_DELAY_MS = 900;
  const SCAN_BATCH_SIZE = 64;
  const MAX_SCAN_CASES = 5_000;
  const MAX_CASE_BYTES = 1024 * 1024;
  const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
  const MAX_STAGNANT_SCROLLS = 4;
  let debounceTimer = 0;
  let lastFingerprint = "";
  let autoScanStarted = false;
  let autoScanAttempts = 0;
  let autoScanTimer = 0;
  let activeCaptureEpoch = null;
  let autoScanRunId = 0;
  let extensionContextInvalidated = false;
  let pageObserver = null;

  function validEpoch(epoch) {
    return typeof epoch === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(epoch);
  }

  function epochKey(prefix, epoch) {
    return validEpoch(epoch) ? `${prefix}${epoch}` : "";
  }

  function isInvalidatedContextError(error) {
    return /extension context invalidated|context invalidated/i.test(String(error?.message || error || ""));
  }

  function markExtensionContextInvalidated(error) {
    if (!isInvalidatedContextError(error)) return false;
    extensionContextInvalidated = true;
    autoScanRunId += 1;
    window.clearTimeout(debounceTimer);
    window.clearTimeout(autoScanTimer);
    debounceTimer = 0;
    autoScanTimer = 0;
    pageObserver?.disconnect?.();
    console.info("[Sud Twitch Importer] Waiting for background tab recovery after extension reload");
    return true;
  }

  function validCaptureControl(value, now = Date.now()) {
    if (!value || typeof value !== "object" || value.enabled !== true) return null;
    const epoch = typeof value.epoch === "string" ? value.epoch : "";
    const expiresAt = Number(value.expiresAt);
    const captureBroadcasterLogin = typeof value.broadcasterLogin === "string"
      ? value.broadcasterLogin.toLowerCase()
      : "";
    return validEpoch(epoch)
      && captureBroadcasterLogin === broadcasterLogin
      && Number.isFinite(expiresAt)
      && expiresAt > now
      && expiresAt <= now + EVIDENCE_TTL_MS
      ? { epoch, expiresAt, broadcasterLogin: captureBroadcasterLogin }
      : null;
  }

  function validArchive(value, expectedEpoch, now = Date.now()) {
    const expiresAt = Number(value?.expiresAt);
    return value?.version === ARCHIVE_VERSION
      && Array.isArray(value.cases)
      && value.epoch === expectedEpoch
      && Number.isFinite(expiresAt)
      && expiresAt > now
      && expiresAt <= now + EVIDENCE_TTL_MS
      ? { expiresAt, cases: value.cases }
      : null;
  }

  function fingerprint(item) {
    return JSON.stringify({
      nickname: item.nickname.toLowerCase(),
      appeal: item.appeal,
      bannedAt: item.bannedAt,
      previousBans: item.previousBans,
      chat: item.chat,
      requestHint: item.requestHint,
    });
  }

  function caseStorageKey(item) {
    const requestHint = String(item?.requestHint ?? "").trim();
    if (requestHint) return `request:${requestHint}`;
    return `nickname:${String(item?.nickname ?? "").trim().toLowerCase()}`;
  }

  function mergeCapturedCase(previous, item) {
    const previousChat = Array.isArray(previous?.chat) ? previous.chat : [];
    const incomingChat = Array.isArray(item.chat) ? item.chat : [];
    return previous
      ? {
        ...previous,
        ...item,
        appeal: item.appeal || previous.appeal,
        bannedAt: item.bannedAt || previous.bannedAt,
        bannedAtIso: item.bannedAtIso || previous.bannedAtIso,
        previousBans: item.previousBans ?? previous.previousBans,
        chat: incomingChat.length >= previousChat.length ? incomingChat : previousChat,
      }
      : { ...item, chat: incomingChat };
  }

  function hasTrustedNicknameCase(cases, item) {
    if (String(item?.requestHint ?? "").trim()) return false;
    const normalizedNickname = String(item?.nickname ?? "").trim().toLowerCase();
    return cases.some((candidate) => (
      String(candidate?.requestHint ?? "").trim()
      && String(candidate?.nickname ?? "").trim().toLowerCase() === normalizedNickname
    ));
  }

  function unverifiedSnapshot(item) {
    if (!item || typeof item !== "object") return null;
    const snapshot = { ...item };
    delete snapshot.requestHint;
    return snapshot;
  }

  function verifiedSnapshot(item, expectedIdentity) {
    if (!item || typeof item !== "object") return null;
    const snapshot = { ...item };
    const verifiedRequestHint = String(expectedIdentity?.requestHint || "").trim();
    if (verifiedRequestHint) snapshot.requestHint = verifiedRequestHint;
    else delete snapshot.requestHint;
    return snapshot;
  }

  function utf8ByteLength(value) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text).byteLength;
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
        } else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  function fitCaseToByteBudget(item) {
    const candidate = {
      ...item,
      appeal: String(item?.appeal || ""),
      chat: Array.isArray(item?.chat) ? [...item.chat] : [],
    };
    while (candidate.chat.length > 0 && utf8ByteLength(candidate) > MAX_CASE_BYTES) candidate.chat.shift();
    if (utf8ByteLength(candidate) <= MAX_CASE_BYTES) return candidate;
    let low = 0;
    let high = candidate.appeal.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      candidate.appeal = String(item.appeal || "").slice(0, middle);
      if (utf8ByteLength(candidate) <= MAX_CASE_BYTES) low = middle;
      else high = middle - 1;
    }
    candidate.appeal = String(item.appeal || "").slice(0, low);
    return utf8ByteLength(candidate) <= MAX_CASE_BYTES ? candidate : null;
  }

  function fitArchiveToByteBudget(cases) {
    const fitted = [];
    let bytes = 2;
    for (const item of cases) {
      const fittedCase = fitCaseToByteBudget(item);
      if (!fittedCase) continue;
      const caseBytes = utf8ByteLength(fittedCase);
      const separatorBytes = fitted.length > 0 ? 1 : 0;
      if (bytes + separatorBytes + caseBytes > MAX_ARCHIVE_BYTES) continue;
      fitted.push(fittedCase);
      bytes += separatorBytes + caseBytes;
      if (fitted.length >= MAX_SCAN_CASES) break;
    }
    return fitted;
  }

  async function storeCases(items, expectedRunId = null, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return false;
    if (expectedRunId !== null && expectedRunId !== autoScanRunId) return false;
    const controlState = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
    const control = validCaptureControl(controlState[CAPTURE_CONTROL_KEY]);
    if (!control) {
      activeCaptureEpoch = null;
      return false;
    }
    const storageKey = epochKey(STORAGE_PREFIX, control.epoch);
    const stored = await chrome.storage.local.get(storageKey);
    activeCaptureEpoch = control.epoch;
    const archive = validArchive(stored[storageKey], control.epoch);
    let nextCases = fitArchiveToByteBudget(archive?.cases ?? []);
    let changed = false;
    let latestFingerprint = "";
    for (const item of items) {
      if (!item?.nickname) continue;
      const incomingKey = caseStorageKey(item);
      const replaceTrustedNickname = options.replaceTrustedNickname === true
        && !String(item?.requestHint ?? "").trim();
      if (hasTrustedNicknameCase(nextCases, item) && !replaceTrustedNickname) continue;
      if (replaceTrustedNickname) {
        const normalizedNickname = String(item.nickname).trim().toLowerCase();
        const withoutLegacyIds = nextCases.filter((candidate) => !(
          String(candidate?.requestHint ?? "").trim()
          && String(candidate?.nickname ?? "").trim().toLowerCase() === normalizedNickname
        ));
        if (withoutLegacyIds.length !== nextCases.length) changed = true;
        nextCases = withoutLegacyIds;
      }
      const previousIndex = nextCases.findIndex((entry) => caseStorageKey(entry) === incomingKey);
      const previous = previousIndex >= 0 ? nextCases[previousIndex] : null;
      const nextItem = fitCaseToByteBudget(mergeCapturedCase(previous, item));
      if (!nextItem) continue;
      const nextFingerprint = fingerprint(nextItem);
      if (previous && fingerprint(previous) === nextFingerprint) continue;
      if (previousIndex >= 0) nextCases.splice(previousIndex, 1);
      nextCases.unshift(nextItem);
      latestFingerprint = nextFingerprint;
      changed = true;
    }
    if (!changed) return false;
    nextCases = fitArchiveToByteBudget(nextCases);
    const confirmed = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
    const confirmedControl = validCaptureControl(confirmed[CAPTURE_CONTROL_KEY]);
    if (
      !confirmedControl
      || confirmedControl.epoch !== control.epoch
      || activeCaptureEpoch !== control.epoch
      || (expectedRunId !== null && expectedRunId !== autoScanRunId)
    ) {
      return false;
    }
    await chrome.storage.local.set({
      [storageKey]: {
        version: ARCHIVE_VERSION,
        epoch: control.epoch,
        expiresAt: Math.min(control.expiresAt, Date.now() + EVIDENCE_TTL_MS),
        cases: nextCases,
      },
    });
    lastFingerprint = latestFingerprint;
    return true;
  }

  async function storeCase(item) {
    return storeCases([item]);
  }

  async function collectCurrent(options = {}) {
    const extracted = globalThis.SudPanelExtractor.extractCase(document, location);
    const item = unverifiedSnapshot(extracted);
    if (!item) return null;
    const hydration = detailHydrationReadiness(item);
    if (
      hydration.blocking
      || (hydration.expectedChatCount === 0 && options.allowSettledZero !== true)
    ) return null;
    const stored = await storeCase(item);
    return { item, stored };
  }

  async function storedCaseKeys(expectedEpoch) {
    const storageKey = epochKey(STORAGE_PREFIX, expectedEpoch);
    if (!storageKey) return new Set();
    const stored = await chrome.storage.local.get(storageKey);
    const archive = validArchive(stored[storageKey], expectedEpoch);
    return new Set((archive?.cases ?? []).map(caseStorageKey));
  }

  function scheduleCollection(delay = 700) {
    if (extensionContextInvalidated) return;
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = 0;
      if (extensionContextInvalidated || autoScanStarted) return;
      void collectCurrent().catch((error) => {
        if (!markExtensionContextInvalidated(error)) {
          console.error("[Sud Twitch Importer] Passive collection failed", error);
        }
      });
    }, delay);
  }

  function visible(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 1 && rect.height > 1 && style.display !== "none" && style.visibility !== "hidden";
  }

  function normalizeText(element) {
    return globalThis.SudPanelExtractor.normalize(element?.innerText || element?.textContent || "");
  }

  function controlText(element) {
    return globalThis.SudPanelExtractor.normalize([
      normalizeText(element),
      element?.getAttribute?.("aria-label") || "",
      element?.getAttribute?.("title") || "",
      element?.getAttribute?.("data-a-target") || "",
      element?.getAttribute?.("data-test-selector") || "",
    ].join(" "));
  }

  const DECISION_PATTERN = /(?:^|\s)(?:approve|accept|deny|reject|unban|uphold|resolve|\u0440\u0430\u0437\u0431\u0430\u043d\u0438\u0442\u044c|\u043e\u0442\u043a\u043b\u043e\u043d\u0438\u0442\u044c|\u043e\u0434\u043e\u0431\u0440\u0438\u0442\u044c|\u043e\u0441\u0442\u0430\u0432\u0438\u0442\u044c\s+(?:\u0431\u0430\u043d|\u0432\s+\u0431\u0430\u043d\u0435)|\u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c)(?:\s|$)/i;
  const REQUEST_ROW_PATTERN = /^[a-z0-9_]{2,25}\s+\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|\u0441\u0435\u043a\u0443\u043d\u0434\S*|\u043c\u0438\u043d\u0443\u0442\S*|\u0447\u0430\u0441\S*|\u0434\u043d\S*|\u043d\u0435\u0434\u0435\u043b\S*)\s+(?:ago|\u043d\u0430\u0437\u0430\u0434)\s*[\u2022\u00b7]\s*\S/i;

  function isDecisionControl(element) {
    const button = element?.closest?.("button,[role=button]") || element;
    const explicitLabel = globalThis.SudPanelExtractor.normalize([
      button?.getAttribute?.("aria-label") || "",
      button?.getAttribute?.("title") || "",
      button?.getAttribute?.("data-a-target") || "",
      button?.getAttribute?.("data-test-selector") || "",
    ].join(" "));
    if (DECISION_PATTERN.test(explicitLabel)) return true;
    const visibleText = normalizeText(button);
    return !REQUEST_ROW_PATTERN.test(visibleText) && DECISION_PATTERN.test(visibleText);
  }

  function leftListBoundary() {
    const viewportWidth = Number(globalThis.innerWidth || document.defaultView?.innerWidth || 1_200);
    return Math.min(560, viewportWidth * 0.46);
  }

  function looksLikeRequestRowButton(element) {
    if (!visible(element) || isDecisionControl(element)) return false;
    const rect = element.getBoundingClientRect();
    const rawText = String(element.innerText || element.textContent || "");
    const text = globalThis.SudPanelExtractor.normalize(rawText);
    const role = element.getAttribute?.("role") || "";
    if (rect.left >= leftListBoundary() || rect.right > leftListBoundary() + 32) return false;
    if (rect.width < 120 || rect.height < 38 || rect.height > 180 || text.length < 3) return false;
    if (element.getAttribute?.("aria-haspopup") || /^(tab|menuitem|option)$/i.test(role)) return false;
    if (/^(?:select|choose|filter|sort|search|back|next|previous|load|show|more|\u0432\u044b\u0431\u0440\u0430\u0442\u044c|\u0444\u0438\u043b\u044c\u0442\u0440|\u0441\u043e\u0440\u0442\u0438\u0440\u043e\u0432\u043a\u0430|\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044c|\u043f\u043e\u043a\u0430\u0437\u0430\u0442\u044c|\u0435\u0449\u0435|\u0435\u0449\u0451|\u043d\u0430\u0437\u0430\u0434)(?:\s|$)/i.test(text)) return false;
    return REQUEST_ROW_PATTERN.test(text);
  }

  function isScrollableListContainer(element) {
    if (!visible(element) || element === document.body || element === document.documentElement) return false;
    const rect = element.getBoundingClientRect();
    if (rect.left >= leftListBoundary() || rect.right > leftListBoundary() + 48 || rect.height < 100) return false;
    const style = getComputedStyle(element);
    const canScroll = Number(element.scrollHeight) > Number(element.clientHeight) + 8
      || /^(auto|scroll)$/i.test(style.overflowY || "");
    const role = element.getAttribute?.("role") || "";
    return canScroll || /^(list|listbox)$/i.test(role);
  }

  function findRequestListScroller() {
    const rowButtons = Array.from(document.querySelectorAll("button"))
      .filter((element) => looksLikeRequestRowButton(element));
    const candidates = new Map();
    for (const button of rowButtons) {
      let ancestor = button.parentElement;
      while (ancestor && ancestor !== document.body) {
        if (isScrollableListContainer(ancestor)) {
          const entry = candidates.get(ancestor) || { element: ancestor, count: 0 };
          entry.count += 1;
          candidates.set(ancestor, entry);
          break;
        }
        ancestor = ancestor.parentElement;
      }
    }
    const ranked = Array.from(candidates.values()).sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      const aRect = a.element.getBoundingClientRect();
      const bRect = b.element.getBoundingClientRect();
      return (aRect.width * aRect.height) - (bRect.width * bRect.height);
    });
    if (!ranked[0]) return null;
    if (ranked[1] && ranked[1].count === ranked[0].count) return null;
    return ranked[0]?.element || null;
  }

  function hashString(value) {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ code, 0x85ebca6b);
    }
    return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
  }

  function stableTargetKey(target) {
    const href = target?.getAttribute?.("href") || "";
    const explicitId = ["data-request-id", "data-id", "data-key"]
      .map((name) => target?.getAttribute?.(name) || "")
      .find(Boolean);
    if (href) {
      try {
        const url = new URL(href, location.href);
        const id = url.searchParams.get("id");
        if (id) return `request:${id}`;
        return `href:${url.pathname}${url.search}`;
      } catch {
        // A text-derived key below is still scoped to this broadcaster and capture epoch.
      }
    }
    if (explicitId) return `request:${explicitId}`;
    const stableText = normalizeText(target)
      .toLowerCase()
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
      .replace(/(^|\s)\d+\s*(?:seconds?|minutes?|hours?|days?|weeks?|\u0441\u0435\u043a\u0443\u043d\u0434\S*|\u043c\u0438\u043d\u0443\u0442\S*|\u0447\u0430\u0441\S*|\u0434\u043d\S*|\u043d\u0435\u0434\u0435\u043b\S*)\s*(?:ago|\u043d\u0430\u0437\u0430\u0434)(?=\s|[\u2022\u00b7]|$)/gi, "$1")
      .replace(/\s+/g, " ")
      .trim();
    return stableText ? `row:${hashString(stableText)}` : "";
  }

  function expectedIdentityForTarget(entry) {
    const text = normalizeText(entry?.target);
    const nickname = REQUEST_ROW_PATTERN.test(text)
      ? (text.match(/^([a-z0-9_]{2,25})\s+/i)?.[1] || "").toLowerCase()
      : "";
    const requestHint = String(entry?.key || "").startsWith("request:")
      ? String(entry.key).slice("request:".length)
      : "";
    const separatorIndex = [text.indexOf("•"), text.indexOf("·")]
      .filter((index) => index >= 0)
      .sort((a, b) => a - b)[0] ?? -1;
    const appeal = separatorIndex >= 0 ? normalizeText({ textContent: text.slice(separatorIndex + 1) }) : "";
    return nickname || requestHint ? { nickname, requestHint, appeal } : null;
  }

  function matchesExpectedIdentity(item, expectedIdentity) {
    if (!item) return false;
    const expectedNickname = String(expectedIdentity?.nickname || "").toLowerCase();
    const expectedRequestHint = String(expectedIdentity?.requestHint || "");
    if (!expectedNickname && !expectedRequestHint) return false;
    // Twitch can shorten the appeal in the queue while showing the full text
    // in the detail panel. The URL id can also remain sticky in Mod View.
    // A pending unban queue has only one request per nickname, so a changed
    // detail nickname is the strongest stable signal available for plain rows.
    if (expectedNickname) return String(item.nickname || "").toLowerCase() === expectedNickname;
    // A URL-only id is not sufficient in Twitch Mod View: its query string can
    // remain unchanged while a different request is shown.
    return false;
  }

  function detailHydrationReadiness(item) {
    const bodyText = globalThis.SudPanelExtractor.normalize(document.body?.innerText || "");
    const chatCountMatch = bodyText.match(/(?:\u0416\u0443\u0440\u043d\u0430\u043b\u044b\s+\u0447\u0430\u0442\u0430|Chat logs)\s*\((\d+)\)/i);
    const expectedChatCount = chatCountMatch ? Number(chatCountMatch[1]) : null;
    const pageShowsBanDate = /(?:\u0417\u0430\u0431\u0430\u043d\u0435\u043d|Banned):?[\s\S]{0,80}?\d{1,2}:\d{2}\s*[\u2022\u00b7]\s*\d{2}\.\d{2}\.\d{2,4}/i.test(bodyText);
    const pageShowsBanCount = /(?:\u0411\u0430\u043d\u044b|Bans)\s+\d{1,4}(?:\s|$)/i.test(bodyText);
    if (expectedChatCount === null || !pageShowsBanDate || !pageShowsBanCount) {
      return { ready: false, blocking: true, expectedChatCount: null, requiredChatLines: null };
    }
    const requiredChatLines = expectedChatCount;
    const chat = Array.isArray(item?.chat) ? item.chat : [];
    const expectedNickname = String(item?.nickname || "").toLowerCase();
    const chatIdentityReady = requiredChatLines === 0 || chat.some((line) => (
      String(line?.author || "").toLowerCase() === expectedNickname
    ));
    const chatReady = chat.length >= requiredChatLines && chatIdentityReady;
    const historyReady = findLoadPreviousChatButton() === null;
    const dateReady = Boolean(item?.bannedAt);
    const bansReady = item?.previousBans !== undefined;
    const ready = chatReady && historyReady && dateReady && bansReady;
    return { ready, blocking: !ready, expectedChatCount, requiredChatLines };
  }

  function findLoadPreviousChatButton() {
    return Array.from(document.querySelectorAll?.("button") ?? []).find((button) => {
      if (!visible(button) || isDecisionControl(button)) return false;
      const text = controlText(button);
      if (!/^(?:load previous|load earlier|загрузить предыдущие|показать предыдущие)(?:\s|$)/i.test(text)) return false;
      const rect = button.getBoundingClientRect();
      return rect.left >= leftListBoundary() && rect.height <= 90;
    }) || null;
  }

  async function markScanHealthy() {
    const key = epochKey(SCAN_HEALTH_PREFIX, activeCaptureEpoch);
    if (!key) return;
    await chrome.storage.local.set({
      [key]: {
        version: 1,
        epoch: activeCaptureEpoch || "",
        occurredAt: Date.now(),
      },
    });
  }

  async function reportScanError(error, stage) {
    const diagnostic = {
      version: 1,
      epoch: activeCaptureEpoch || "",
      stage,
      name: String(error?.name || "Error").slice(0, 80),
      message: String(error?.message || error || "Unknown error").slice(0, 240),
      occurredAt: Date.now(),
    };
    console.error("[Sud Twitch Importer] Auto-scan failed", diagnostic, error);
    try {
      const key = epochKey(SCAN_ERROR_PREFIX, activeCaptureEpoch);
      if (key) await chrome.storage.local.set({ [key]: diagnostic });
    } catch (storageError) {
      // The console record remains available when an extension update has
      // invalidated this content-script and storage can no longer be reached.
      console.error("[Sud Twitch Importer] Could not persist scan diagnostics", storageError);
    }
  }

  function discoverRequestTargets(scroller = findRequestListScroller()) {
    const knownSelector = [
      'a[href*="/unban-requests"][href*="id="]',
      '[data-a-target*="unban-request-list-item"]',
      '[data-test-selector*="unban-request-list-item"]',
    ].join(",");
    const knownTargets = Array.from(document.querySelectorAll(knownSelector));
    const plainButtons = scroller
      ? Array.from(scroller.querySelectorAll("button")).filter((element) => looksLikeRequestRowButton(element))
      : [];
    const unique = new Map();
    for (const target of [...knownTargets, ...plainButtons]) {
      if (!visible(target) || isDecisionControl(target)) continue;
      const rect = target.getBoundingClientRect();
      if (rect.left >= leftListBoundary() || rect.height > 180) continue;
      const isKnown = target.matches?.(knownSelector) === true;
      if (!isKnown && (!scroller || !scroller.contains(target))) continue;
      const key = stableTargetKey(target);
      if (key && !unique.has(key)) unique.set(key, { key, target, isKnown });
    }
    return Array.from(unique.values());
  }

  function findBackToListButton() {
    return Array.from(document.querySelectorAll("button")).find((button) => {
      if (!visible(button) || isDecisionControl(button)) return false;
      return /(?:back|return|\u0432\u0435\u0440\u043d\u0443\u0442\u044c\u0441\u044f|\u043d\u0430\u0437\u0430\u0434).*(?:list|requests|\u0441\u043f\u0438\u0441\u043e\u043a|\u0437\u0430\u043f\u0440\u043e\u0441)/i.test(controlText(button));
    }) || null;
  }

  function delay(milliseconds) {
    return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
  }

  async function currentCapture(expectedEpoch = "") {
    const stored = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
    const control = validCaptureControl(stored[CAPTURE_CONTROL_KEY]);
    if (!control || (expectedEpoch && control.epoch !== expectedEpoch)) return null;
    activeCaptureEpoch = control.epoch;
    return control;
  }

  function newScanProgress(control) {
    return {
      version: SCAN_PROGRESS_VERSION,
      epoch: control.epoch,
      seenRowKeys: [],
      processed: 0,
      complete: false,
      updatedAt: Date.now(),
    };
  }

  async function loadScanProgress(control) {
    const progressKey = epochKey(AUTO_SCAN_PROGRESS_PREFIX, control.epoch);
    const stored = await chrome.storage.local.get(progressKey);
    const value = stored[progressKey];
    if (value?.version !== SCAN_PROGRESS_VERSION || value.epoch !== control.epoch || !Array.isArray(value.seenRowKeys)) {
      return newScanProgress(control);
    }
    const seenRowKeys = Array.from(new Set(value.seenRowKeys.filter((key) => typeof key === "string"))).slice(0, MAX_SCAN_CASES);
    return {
      version: SCAN_PROGRESS_VERSION,
      epoch: control.epoch,
      seenRowKeys,
      processed: seenRowKeys.length,
      complete: value.complete === true,
      updatedAt: Number(value.updatedAt) || Date.now(),
    };
  }

  async function saveScanProgress(control, progress, expectedRunId = null) {
    if (expectedRunId !== null && expectedRunId !== autoScanRunId) return false;
    if (!await currentCapture(control.epoch)) return false;
    if (expectedRunId !== null && expectedRunId !== autoScanRunId) return false;
    const progressKey = epochKey(AUTO_SCAN_PROGRESS_PREFIX, control.epoch);
    if (!progressKey) return false;
    await chrome.storage.local.set({
      [progressKey]: {
        ...progress,
        version: SCAN_PROGRESS_VERSION,
        epoch: control.epoch,
        seenRowKeys: progress.seenRowKeys.slice(0, MAX_SCAN_CASES),
        processed: Math.min(progress.seenRowKeys.length, MAX_SCAN_CASES),
        updatedAt: Date.now(),
      },
    });
    return true;
  }

  function waitForRequestList(timeout = 4_500) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const check = () => {
        const scroller = findRequestListScroller();
        const targets = discoverRequestTargets(scroller);
        if (targets.length > 0 || Date.now() - startedAt >= timeout) return resolve({ scroller, targets });
        window.setTimeout(check, 200);
      };
      window.setTimeout(check, 250);
    });
  }

  function waitForDifferentCase(previousFingerprint, expectedIdentity = {}, timeout = 3_500) {
    if (typeof expectedIdentity === "number") {
      timeout = expectedIdentity;
      expectedIdentity = {};
    }
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let deadline = startedAt + timeout;
      const maximumDeadline = startedAt + 90_000;
      let bestItem = null;
      let bestScore = -1;
      let candidateFingerprint = "";
      let stablePolls = 0;
      let lastChatLoadAt = 0;
      const check = () => {
        const item = globalThis.SudPanelExtractor.extractCase(document, location);
        const itemFingerprint = item ? fingerprint(item) : "";
        if (item && itemFingerprint !== previousFingerprint && matchesExpectedIdentity(item, expectedIdentity)) {
          const score = (Array.isArray(item.chat) ? item.chat.length * 10 : 0)
            + (item.bannedAt ? 4 : 0)
            + (item.previousBans !== undefined ? 2 : 0)
            + (item.appeal ? 1 : 0);
          if (score >= bestScore) {
            bestItem = item;
            bestScore = score;
          }
          if (itemFingerprint === candidateFingerprint) {
            stablePolls += 1;
          } else {
            candidateFingerprint = itemFingerprint;
            stablePolls = 1;
          }
          const hydration = detailHydrationReadiness(bestItem);
          const loadPrevious = findLoadPreviousChatButton();
          if (hydration.requiredChatLines !== null && loadPrevious && Date.now() - lastChatLoadAt >= 450) {
              lastChatLoadAt = Date.now();
              deadline = Math.min(maximumDeadline, Math.max(deadline, lastChatLoadAt + 5_000));
              loadPrevious.click();
          }
          // Twitch may briefly render `Chat logs (0)` before the real history
          // arrives. Zero-chat cases are therefore accepted only after the
          // complete timeout; a non-zero hydrated case may finish early.
          if (hydration.ready && hydration.expectedChatCount > 0 && stablePolls >= 4) {
            return resolve(bestItem);
          }
        }
        if (Date.now() >= deadline) return resolve(bestItem);
        window.setTimeout(check, 180);
      };
      window.setTimeout(check, 260);
    });
  }

  async function enrichCapturedCase(item, expectedIdentity) {
    if (!item) return null;
    let enriched = item;
    let stablePolls = 0;
    let previousEnrichedFingerprint = fingerprint(enriched);
    for (let poll = 0; poll < 4; poll += 1) {
      await delay(240);
      const candidate = globalThis.SudPanelExtractor.extractCase(document, location);
      if (!matchesExpectedIdentity(candidate, expectedIdentity)) continue;
      enriched = mergeCapturedCase(enriched, candidate);
      const nextFingerprint = fingerprint(enriched);
      stablePolls = nextFingerprint === previousEnrichedFingerprint ? stablePolls + 1 : 0;
      previousEnrichedFingerprint = nextFingerprint;
      if (detailHydrationReadiness(enriched).ready && stablePolls >= 2) break;
    }
    return enriched;
  }

  async function safelyActivateTarget(entry, scroller, control, runId) {
    if (runId !== autoScanRunId || !await currentCapture(control.epoch)) return false;
    if (!entry?.target || isDecisionControl(entry.target) || !visible(entry.target)) return false;
    const current = discoverRequestTargets(scroller)
      .find((candidate) => candidate.target === entry.target && candidate.key === entry.key);
    if (!current) return false;
    if (!current.isKnown && (!scroller || !scroller.contains(current.target))) return false;
    current.target.scrollIntoView?.({ block: "center", inline: "nearest" });
    await delay(80);
    if (runId !== autoScanRunId || !await currentCapture(control.epoch)) return false;
    if (isDecisionControl(current.target) || !visible(current.target)) return false;
    const revalidated = discoverRequestTargets(scroller)
      .find((candidate) => candidate.target === current.target && candidate.key === entry.key);
    if (!revalidated || stableTargetKey(revalidated.target) !== entry.key) return false;
    if (!revalidated.isKnown && (!scroller || !scroller.contains(revalidated.target))) return false;
    revalidated.target.click();
    return true;
  }

  async function safelyReturnToList(control, runId) {
    const button = findBackToListButton();
    if (!button || isDecisionControl(button)) return false;
    if (runId !== autoScanRunId || !await currentCapture(control.epoch)) return false;
    button.click();
    await waitForRequestList();
    return true;
  }

  async function scrollRequestList(scroller, control, runId) {
    if (!scroller || runId !== autoScanRunId || !await currentCapture(control.epoch)) return false;
    const before = Number(scroller.scrollTop) || 0;
    const maximum = Math.max(0, Number(scroller.scrollHeight) - Number(scroller.clientHeight));
    const step = Math.max(240, Math.floor(Number(scroller.clientHeight) * 0.78));
    scroller.scrollTop = Math.min(maximum, before + step);
    if (typeof Event === "function") scroller.dispatchEvent?.(new Event("scroll", { bubbles: true }));
    await delay(SCAN_SCROLL_DELAY_MS);
    return Number(scroller.scrollTop) !== before || Number(scroller.scrollHeight) > maximum + Number(scroller.clientHeight);
  }

  async function autoScanQueue() {
    if (autoScanStarted || extensionContextInvalidated) return;
    autoScanStarted = true;
    let scanStage = "bootstrap";
    try {
      const stored = await chrome.storage.local.get([AUTO_SCAN_KEY, CAPTURE_CONTROL_KEY]);
      if (stored[AUTO_SCAN_KEY] === false) return;
      const control = validCaptureControl(stored[CAPTURE_CONTROL_KEY]);
      if (!control) return;
      activeCaptureEpoch = control.epoch;
      const runId = ++autoScanRunId;
      scanStage = "collect-current";

      const initialCapture = await collectCurrent();
      const initialItem = initialCapture?.item ?? null;
      let previousFingerprint = "";
      let scroller = findRequestListScroller();
      let targets = discoverRequestTargets(scroller);
      if (targets.length === 0 && initialItem) {
        await safelyReturnToList(control, runId);
        const list = await waitForRequestList();
        scroller = list.scroller;
        targets = list.targets;
      }
      if (targets.length === 0) {
        autoScanAttempts += 1;
        return;
      }
      autoScanAttempts = 0;

      const progress = await loadScanProgress(control);
      scanStage = "scan-queue";
      const seen = new Set(progress.seenRowKeys);
      const queuedKeys = new Set();
      const pendingBatch = [];
      const failures = new Map();
      const wasComplete = progress.complete;
      let stagnantScrolls = 0;
      let reachedEnd = false;
      const flushPending = async () => {
        if (pendingBatch.length === 0) return true;
        if (runId !== autoScanRunId) return false;
        const batch = pendingBatch.splice(0);
        if (!await currentCapture(control.epoch)) return false;
        await storeCases(batch.map((entry) => entry.item), runId, { replaceTrustedNickname: true });
        if (runId !== autoScanRunId || !await currentCapture(control.epoch)) return false;
        const confirmedKeys = await storedCaseKeys(control.epoch);
        for (const entry of batch) {
          queuedKeys.delete(entry.key);
          if (confirmedKeys.has(caseStorageKey(entry.item))) {
            seen.add(entry.key);
            failures.delete(entry.key);
          } else failures.set(entry.key, (failures.get(entry.key) || 0) + 1);
        }
        progress.seenRowKeys = Array.from(seen);
        progress.processed = seen.size;
        return saveScanProgress(control, progress, runId);
      };

      if (scroller && Number(scroller.scrollTop) > 0) {
        scroller.scrollTop = 0;
        if (typeof Event === "function") scroller.dispatchEvent?.(new Event("scroll", { bubbles: true }));
        await delay(SCAN_SCROLL_DELAY_MS);
      }
      targets = discoverRequestTargets(findRequestListScroller() || scroller);
      if (wasComplete && targets.length > 0 && targets.every((entry) => seen.has(entry.key))) {
        return;
      }
      progress.complete = false;

      while (runId === autoScanRunId && seen.size + queuedKeys.size < MAX_SCAN_CASES) {
        if (!await currentCapture(control.epoch)) break;
        scroller = findRequestListScroller() || scroller;
        targets = discoverRequestTargets(scroller);
        const next = targets.find((entry) => (
          !seen.has(entry.key)
          && !queuedKeys.has(entry.key)
          && (failures.get(entry.key) || 0) < 2
        ));

        if (next) {
          const expectedIdentity = expectedIdentityForTarget(next);
          if (!expectedIdentity) {
            failures.set(next.key, (failures.get(next.key) || 0) + 1);
            continue;
          }
          const clicked = await safelyActivateTarget(next, scroller, control, runId);
          if (!clicked) {
            failures.set(next.key, (failures.get(next.key) || 0) + 1);
            continue;
          }
          const capturedItem = await waitForDifferentCase(previousFingerprint, expectedIdentity, 5_000);
          if (runId !== autoScanRunId || !await currentCapture(control.epoch)) break;
          scanStage = "enrich-case";
          const extractedItem = await enrichCapturedCase(capturedItem, expectedIdentity);
          scanStage = "scan-queue";
          const item = detailHydrationReadiness(extractedItem).blocking
            ? null
            : verifiedSnapshot(extractedItem, expectedIdentity);
          if (!item) {
            failures.set(next.key, (failures.get(next.key) || 0) + 1);
          } else {
            previousFingerprint = fingerprint(item);
            pendingBatch.push({ key: next.key, item });
            queuedKeys.add(next.key);
            if (pendingBatch.length >= SCAN_BATCH_SIZE) await flushPending();
            stagnantScrolls = 0;
          }
          await delay(SCAN_CLICK_DELAY_MS);
          if (discoverRequestTargets(findRequestListScroller()).length === 0) {
            await safelyReturnToList(control, runId);
          }
          continue;
        }

        if (!scroller) break;
        const keysBefore = new Set(targets.map((entry) => entry.key));
        const moved = await scrollRequestList(scroller, control, runId);
        const nextScroller = findRequestListScroller() || scroller;
        const afterTargets = discoverRequestTargets(nextScroller);
        const discoveredNewRow = afterTargets.some((entry) => !keysBefore.has(entry.key));
        stagnantScrolls = moved || discoveredNewRow ? 0 : stagnantScrolls + 1;
        scroller = nextScroller;
        if (stagnantScrolls >= MAX_STAGNANT_SCROLLS) {
          reachedEnd = true;
          break;
        }
      }
      if (runId === autoScanRunId) {
        if (!await flushPending()) return;
        progress.complete = reachedEnd
          && failures.size === 0
          && pendingBatch.length === 0
          && queuedKeys.size === 0;
        progress.seenRowKeys = Array.from(seen);
        progress.processed = seen.size;
        await saveScanProgress(control, progress, runId);
        await markScanHealthy();
      }
    } catch (error) {
      autoScanAttempts += 1;
      if (!markExtensionContextInvalidated(error)) await reportScanError(error, scanStage);
    } finally {
      autoScanStarted = false;
      if (extensionContextInvalidated) return;
      try {
        const settings = await chrome.storage.local.get(AUTO_SCAN_KEY);
        const nextControl = await currentCapture();
        if (settings[AUTO_SCAN_KEY] !== false && nextControl) {
          const retryDelay = autoScanAttempts > 0
            ? Math.min(60_000, 2_500 * (2 ** Math.min(autoScanAttempts - 1, 5)))
            : 30_000;
          scheduleAutoScan(retryDelay);
        }
      } catch (error) {
        if (!markExtensionContextInvalidated(error)) scheduleAutoScan(2_500);
      }
    }
  }

  function scheduleAutoScan(delay = 500) {
    if (extensionContextInvalidated || autoScanStarted || autoScanTimer) return;
    autoScanTimer = window.setTimeout(() => {
      autoScanTimer = 0;
      void autoScanQueue();
    }, delay);
  }

  if (globalThis.__SUD_TEST_HOOKS__ && typeof globalThis.__SUD_TEST_HOOKS__ === "object") {
    Object.assign(globalThis.__SUD_TEST_HOOKS__, {
      autoScanQueue,
      broadcasterLoginFromPath,
      caseStorageKey,
      collectCurrent,
      detailHydrationReadiness,
      findLoadPreviousChatButton,
      discoverRequestTargets,
      enrichCapturedCase,
      hasTrustedNicknameCase,
      fitArchiveToByteBudget,
      fitCaseToByteBudget,
      findRequestListScroller,
      expectedIdentityForTarget,
      isDecisionControl,
      looksLikeRequestRowButton,
      stableTargetKey,
      matchesExpectedIdentity,
      isExtensionContextInvalidated: () => extensionContextInvalidated,
      isInvalidatedContextError,
      scheduleAutoScan,
      scheduleCollection,
      storeCases,
      unverifiedSnapshot,
      verifiedSnapshot,
      utf8ByteLength,
      validCaptureControl,
      waitForDifferentCase,
    });
  }

  chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type !== CONTEXT_PING) return undefined;
    sendResponse({ ready: true, context: "twitch-panel" });
    return false;
  });

  pageObserver = new MutationObserver(() => {
    scheduleCollection();
    scheduleAutoScan();
  });
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes[AUTO_SCAN_KEY]) {
      autoScanRunId += 1;
      window.clearTimeout(autoScanTimer);
      autoScanTimer = 0;
      if (changes[AUTO_SCAN_KEY].newValue !== false && activeCaptureEpoch && !autoScanStarted) {
        autoScanAttempts = 0;
        scheduleAutoScan(100);
      }
    }
    if (!changes[CAPTURE_CONTROL_KEY]) return;
    const nextControl = validCaptureControl(changes[CAPTURE_CONTROL_KEY].newValue);
    const nextEpoch = nextControl?.epoch ?? null;
    if (nextEpoch !== activeCaptureEpoch) {
      activeCaptureEpoch = nextEpoch;
      autoScanRunId += 1;
      autoScanAttempts = 0;
      lastFingerprint = "";
      window.clearTimeout(autoScanTimer);
      autoScanTimer = 0;
      if (nextEpoch && !autoScanStarted) scheduleAutoScan(100);
    }
  });
  pageObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleAutoScan(100);
  });
  scheduleCollection(250);
  scheduleAutoScan(1_800);
})();
