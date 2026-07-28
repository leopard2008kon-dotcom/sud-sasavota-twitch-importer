(function runTwitchPanelImporter() {
  "use strict";

  if (!globalThis.SudPanelExtractor) return;
  if (!/\/unban-requests/i.test(location.pathname)) {
    const routeObserver = new MutationObserver(() => {
      if (/\/unban-requests/i.test(location.pathname)) location.reload();
    });
    routeObserver.observe(document.documentElement, { childList: true, subtree: true });
    return;
  }

  const STORAGE_KEY = "sudSasavotaPanelCasesV1";
  const AUTO_SCAN_KEY = "sudSasavotaAutoScanV1";
  let debounceTimer = 0;
  let lastFingerprint = "";
  let autoScanStarted = false;

  function fingerprint(item) {
    return JSON.stringify({
      nickname: item.nickname.toLowerCase(),
      appeal: item.appeal,
      bannedAt: item.bannedAt,
      chat: item.chat,
      requestHint: item.requestHint,
    });
  }

  async function storeCase(item) {
    const nextFingerprint = fingerprint(item);
    if (nextFingerprint === lastFingerprint) return false;
    lastFingerprint = nextFingerprint;

    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const cases = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
    const key = item.nickname.toLowerCase();
    const previousIndex = cases.findIndex((entry) => String(entry?.nickname ?? "").toLowerCase() === key);
    const previous = previousIndex >= 0 ? cases[previousIndex] : null;
    const shouldReplace = !previous || item.chat.length >= (Array.isArray(previous.chat) ? previous.chat.length : 0);
    if (!shouldReplace) return false;

    const nextCases = cases.slice(0, 199);
    if (previousIndex >= 0) nextCases.splice(previousIndex, 1);
    nextCases.unshift(item);
    await chrome.storage.local.set({ [STORAGE_KEY]: nextCases });
    return true;
  }

  async function collectCurrent() {
    const item = globalThis.SudPanelExtractor.extractCase(document, location);
    if (!item) return null;
    await storeCase(item);
    return item;
  }

  function scheduleCollection(delay = 700) {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => void collectCurrent(), delay);
  }

  function visible(element) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 1 && rect.height > 1 && style.display !== "none" && style.visibility !== "hidden";
  }

  function discoverRequestTargets() {
    const selectors = [
      'a[href*="/unban-requests"][href*="id="]',
      '[data-a-target*="unban-request-list-item"]',
      '[data-test-selector*="unban-request-list-item"]',
      '[role="option"]',
      '[role="group"] button',
    ];
    const targets = Array.from(document.querySelectorAll(selectors.join(",")))
      .filter((element) => visible(element))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const text = globalThis.SudPanelExtractor.normalize(element.innerText || element.textContent);
        return rect.left < Math.min(460, innerWidth * 0.35) && rect.height < 150 && text.length >= 2;
      });

    const unique = new Map();
    for (const target of targets) {
      const href = target instanceof HTMLAnchorElement ? target.href : "";
      const text = globalThis.SudPanelExtractor.normalize(target.innerText || target.textContent);
      const key = href || text;
      if (key && !unique.has(key)) unique.set(key, { key, target });
    }
    return Array.from(unique.values()).slice(0, 100);
  }

  function findBackToListButton() {
    return document.querySelector('button[aria-label="Вернуться к просмотру списка"]');
  }

  function waitForRequestList(timeout = 3_500) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const check = () => {
        const targets = discoverRequestTargets();
        if (targets.length > 0 || Date.now() - startedAt >= timeout) return resolve(targets);
        window.setTimeout(check, 180);
      };
      window.setTimeout(check, 220);
    });
  }

  function waitForDifferentCase(previousFingerprint, timeout = 3_500) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const check = () => {
        const item = globalThis.SudPanelExtractor.extractCase(document, location);
        if (item && fingerprint(item) !== previousFingerprint) return resolve(item);
        if (Date.now() - startedAt >= timeout) return resolve(item);
        window.setTimeout(check, 180);
      };
      window.setTimeout(check, 260);
    });
  }

  async function autoScanQueue() {
    if (autoScanStarted || document.hidden) return;
    const settings = await chrome.storage.local.get(AUTO_SCAN_KEY);
    if (settings[AUTO_SCAN_KEY] === false) return;
    autoScanStarted = true;
    const initialItem = await collectCurrent();
    const startedOnDetail = Boolean(initialItem);
    let targets = discoverRequestTargets();
    if (targets.length === 0 && startedOnDetail) {
      findBackToListButton()?.click();
      targets = await waitForRequestList();
    }
    if (targets.length === 0) return;

    const targetKeys = targets.map((entry) => entry.key);
    const initialNickname = initialItem?.nickname.toLowerCase() || "";
    let previousFingerprint = initialItem ? fingerprint(initialItem) : "";

    for (const key of targetKeys) {
      const currentTarget = discoverRequestTargets().find((entry) => entry.key === key);
      if (!currentTarget) continue;
      currentTarget.target.click();
      const item = await waitForDifferentCase(previousFingerprint);
      if (!item) continue;
      previousFingerprint = fingerprint(item);
      await storeCase(item);
      findBackToListButton()?.click();
      await waitForRequestList();
    }

    if (startedOnDetail && initialNickname) {
      const initialTarget = discoverRequestTargets().find((entry) => entry.key.toLowerCase().includes(initialNickname));
      initialTarget?.target.click();
    }
  }

  const observer = new MutationObserver(() => scheduleCollection());
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  scheduleCollection(250);
  window.setTimeout(() => void autoScanQueue(), 1_800);
})();
