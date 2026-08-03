(function runSiteBridge() {
  "use strict";

  const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
  const ID_PREFIX = "sudSasavotaPanelCasesV2:id:";
  const LOGIN_PREFIX = "sudSasavotaPanelCasesV2:login:";
  const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:login:";
  const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
  const ARCHIVE_VERSION = 1;
  const MAX_ARCHIVED_CASES = 5_000;
  const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
  let activeBinding = null;
  let syncing = false;
  let queuedBinding = null;
  let operationGeneration = 0;
  let activeCaptureEpoch = "";
  let sentEpoch = "";
  let sentBroadcasterId = "";
  let sentCaseSignatures = new Map();

  function validAccountBinding(data) {
    const broadcasterId = typeof data?.broadcasterId === "string" ? data.broadcasterId.trim() : "";
    const broadcasterLogin = typeof data?.broadcasterLogin === "string" ? data.broadcasterLogin.trim().toLowerCase() : "";
    return /^\d{1,32}$/.test(broadcasterId) && /^[a-z0-9_]{2,25}$/.test(broadcasterLogin)
      ? { broadcasterId, broadcasterLogin }
      : null;
  }

  function validBinding(data) {
    const account = validAccountBinding(data);
    const expiresAt = Number(data?.expiresAt);
    const now = Date.now();
    return account && Number.isFinite(expiresAt) && expiresAt > now && expiresAt <= now + EVIDENCE_TTL_MS
      ? { ...account, expiresAt }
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

  function validCaptureControl(value, expectedBinding = null, now = Date.now()) {
    const expiresAt = Number(value?.expiresAt);
    const epoch = typeof value?.epoch === "string" ? value.epoch : "";
    const broadcasterId = typeof value?.broadcasterId === "string" ? value.broadcasterId : "";
    const broadcasterLogin = typeof value?.broadcasterLogin === "string" ? value.broadcasterLogin : "";
    return value?.enabled === true
      && epoch
      && /^\d{1,32}$/.test(broadcasterId)
      && /^[a-z0-9_]{2,25}$/.test(broadcasterLogin)
      && (!expectedBinding
        || (broadcasterId === expectedBinding.broadcasterId
          && broadcasterLogin === expectedBinding.broadcasterLogin))
      && Number.isFinite(expiresAt)
      && expiresAt > now
      && expiresAt <= now + EVIDENCE_TTL_MS
      ? { epoch, expiresAt, broadcasterId, broadcasterLogin }
      : null;
  }

  async function enableCapture(binding, generation) {
    const boundedExpiry = Math.min(binding.expiresAt, Date.now() + EVIDENCE_TTL_MS);
    const stored = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
    if (generation !== operationGeneration) return null;
    const current = validCaptureControl(stored[CAPTURE_CONTROL_KEY], binding);
    const control = {
      enabled: true,
      epoch: current && current.expiresAt === boundedExpiry ? current.epoch : crypto.randomUUID(),
      expiresAt: boundedExpiry,
      broadcasterId: binding.broadcasterId,
      broadcasterLogin: binding.broadcasterLogin,
    };
    await chrome.storage.local.set({ [CAPTURE_CONTROL_KEY]: control });
    if (generation !== operationGeneration) {
      const stored = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
      if (stored[CAPTURE_CONTROL_KEY]?.epoch === control.epoch) await disableCapture();
      return null;
    }
    return control;
  }

  async function disableCapture() {
    await chrome.storage.local.set({
      [CAPTURE_CONTROL_KEY]: {
        enabled: false,
        epoch: crypto.randomUUID(),
        expiresAt: 0,
      },
    });
  }

  function caseKey(item) {
    const hint = String(item?.requestHint ?? "").trim();
    return hint ? `request:${hint}` : `nickname:${String(item?.nickname ?? "").trim().toLowerCase()}`;
  }

  function mergeCases(...groups) {
    const merged = new Map();
    for (const item of groups.flat()) {
      if (!item || typeof item !== "object") continue;
      const key = caseKey(item);
      const previous = merged.get(key);
      const previousChat = Array.isArray(previous?.chat) ? previous.chat : [];
      const incomingChat = Array.isArray(item.chat) ? item.chat : [];
      merged.set(key, previous ? {
        ...previous,
        ...item,
        appeal: item.appeal || previous.appeal,
        bannedAt: item.bannedAt || previous.bannedAt,
        bannedAtIso: item.bannedAtIso || previous.bannedAtIso,
        previousBans: item.previousBans ?? previous.previousBans,
        chat: incomingChat.length >= previousChat.length ? incomingChat : previousChat,
      } : { ...item, chat: incomingChat });
    }
    return Array.from(merged.values()).slice(0, MAX_ARCHIVED_CASES);
  }

  function caseSignature(item) {
    let hash = 2_166_136_261;
    const add = (value) => {
      const text = String(value ?? "");
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16_777_619);
      }
      hash ^= 0xff;
      hash = Math.imul(hash, 16_777_619);
    };
    for (const field of [
      item?.nickname,
      item?.requestHint,
      item?.appeal,
      item?.bannedAt,
      item?.bannedAtIso,
      item?.previousBans,
      item?.importedAt,
    ]) add(field);
    const chat = Array.isArray(item?.chat) ? item.chat : [];
    add(chat.length);
    for (const line of chat) {
      add(line?.time);
      add(line?.author);
      add(line?.text);
    }
    return `${hash >>> 0}:${chat.length}:${String(item?.appeal ?? "").length}`;
  }

  function resetSentCases() {
    sentEpoch = "";
    sentBroadcasterId = "";
    sentCaseSignatures = new Map();
  }

  function invalidateActiveCapture() {
    operationGeneration += 1;
    activeBinding = null;
    activeCaptureEpoch = "";
    queuedBinding = null;
    resetSentCases();
  }

  async function sendCases(binding, generation, captureEpoch) {
    if (generation !== operationGeneration) return;
    if (binding.expiresAt <= Date.now()) {
      activeBinding = null;
      queuedBinding = null;
      await disableCapture();
      return;
    }
    if (syncing) {
      queuedBinding = { binding, generation, captureEpoch };
      return;
    }
    syncing = true;
    try {
      const idKey = `${ID_PREFIX}${binding.broadcasterId}`;
      const loginKey = `${LOGIN_PREFIX}${binding.broadcasterLogin}`;
      const stored = await chrome.storage.local.get([idKey, loginKey]);
      if (generation !== operationGeneration) return;
      const idArchive = validArchive(stored[idKey], captureEpoch);
      const loginArchive = validArchive(stored[loginKey], captureEpoch);
      const invalidKeys = [
        stored[idKey] !== undefined && !idArchive ? idKey : null,
        stored[loginKey] !== undefined && !loginArchive ? loginKey : null,
      ].filter(Boolean);
      if (invalidKeys.length > 0) await chrome.storage.local.remove(invalidKeys);
      const idCases = idArchive?.cases ?? [];
      const loginCases = loginArchive?.cases ?? [];
      const cases = mergeCases(idCases, loginCases);
      if (
        generation !== operationGeneration
        || !activeBinding
        || activeBinding.broadcasterId !== binding.broadcasterId
      ) return;
      const nextSignatures = new Map(cases.map((item) => [caseKey(item), caseSignature(item)]));
      const mustReplace = sentEpoch !== captureEpoch
        || sentBroadcasterId !== binding.broadcasterId
        || sentCaseSignatures.size > nextSignatures.size
        || Array.from(sentCaseSignatures.keys()).some((key) => !nextSignatures.has(key));
      const payloadCases = mustReplace
        ? cases
        : cases.filter((item) => sentCaseSignatures.get(caseKey(item)) !== nextSignatures.get(caseKey(item)));
      if (!mustReplace && payloadCases.length === 0) return;
      const confirmed = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
      const confirmedControl = validCaptureControl(confirmed[CAPTURE_CONTROL_KEY], binding);
      if (
        generation !== operationGeneration
        || !confirmedControl
        || confirmedControl.epoch !== captureEpoch
        || activeCaptureEpoch !== captureEpoch
      ) return;
      window.postMessage({
        source: "sud-sasavota-extension",
        type: "TWITCH_PANEL_CASES",
        broadcasterId: binding.broadcasterId,
        mode: mustReplace ? "replace" : "merge",
        cases: payloadCases,
      }, window.location.origin);
      sentEpoch = captureEpoch;
      sentBroadcasterId = binding.broadcasterId;
      sentCaseSignatures = nextSignatures;
    } catch {
      // The site remains usable if extension storage is temporarily unavailable.
    } finally {
      syncing = false;
      if (queuedBinding) {
        const next = queuedBinding;
        queuedBinding = null;
        void sendCases(next.binding, next.generation, next.captureEpoch);
      }
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.source !== "sud-sasavota-site") return;

    if (event.data.type === "CLEAR_ALL_PANEL_CASES") {
      invalidateActiveCapture();
      void (async () => {
        await disableCapture();
        const stored = await chrome.storage.local.get(null);
        const keys = Object.keys(stored).filter((key) => (
          key === LEGACY_STORAGE_KEY
          || key.startsWith(ID_PREFIX)
          || key.startsWith(LOGIN_PREFIX)
          || key.startsWith(SCAN_PROGRESS_PREFIX)
        ));
        await chrome.storage.local.remove(keys);
      })().catch(() => undefined).then(() => {
          window.postMessage({
            source: "sud-sasavota-extension",
            type: "ALL_PANEL_CASES_CLEARED",
          }, window.location.origin);
        });
      return;
    }

    if (event.data.type === "REQUEST_PANEL_CASES") {
      const binding = validBinding(event.data);
      if (!binding) return;
      const generation = ++operationGeneration;
      activeBinding = null;
      activeCaptureEpoch = "";
      queuedBinding = null;
      resetSentCases();
      void (async () => {
        const control = await enableCapture(binding, generation);
        if (!control || generation !== operationGeneration) return;
        activeBinding = binding;
        activeCaptureEpoch = control.epoch;
        await sendCases(binding, generation, control.epoch);
      })().catch(() => undefined);
    } else if (event.data.type === "CLEAR_PANEL_CASES") {
      const binding = validAccountBinding(event.data);
      if (!binding) return;
      invalidateActiveCapture();
      void (async () => {
        await disableCapture();
        await chrome.storage.local.remove([
          `${ID_PREFIX}${binding.broadcasterId}`,
          `${LOGIN_PREFIX}${binding.broadcasterLogin}`,
          `${SCAN_PROGRESS_PREFIX}${binding.broadcasterLogin}`,
          LEGACY_STORAGE_KEY,
        ]);
      })().catch(() => undefined).then(() => {
        window.postMessage({
          source: "sud-sasavota-extension",
          type: "PANEL_CASES_CLEARED",
          broadcasterId: binding.broadcasterId,
        }, window.location.origin);
      });
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes[CAPTURE_CONTROL_KEY] && activeBinding) {
      const control = validCaptureControl(changes[CAPTURE_CONTROL_KEY].newValue, activeBinding);
      if (!control || control.epoch !== activeCaptureEpoch) {
        invalidateActiveCapture();
        return;
      }
    }
    if (!activeBinding) return;
    const idKey = `${ID_PREFIX}${activeBinding.broadcasterId}`;
    const loginKey = `${LOGIN_PREFIX}${activeBinding.broadcasterLogin}`;
    if (changes[idKey] || changes[loginKey]) {
      void chrome.storage.local.get(CAPTURE_CONTROL_KEY).then((stored) => {
        const control = validCaptureControl(stored[CAPTURE_CONTROL_KEY], activeBinding);
        if (control) void sendCases(activeBinding, operationGeneration, control.epoch);
      });
    }
  });
})();
