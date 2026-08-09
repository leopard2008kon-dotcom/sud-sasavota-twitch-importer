(function runSiteBridge() {
  "use strict";

  const CONTEXT_PING = "SUD_SASAVOTA_CONTEXT_PING";
  const EMBED_CONTEXT_REQUEST = "SUD_SASAVOTA_GET_EMBED_CONTEXT";
  const RESOLVE_REQUEST = "SUD_SASAVOTA_RESOLVE_REQUEST";
  const REMOVE_RESOLVED_REQUEST = "SUD_SASAVOTA_REMOVE_RESOLVED_REQUEST";
  const AUTH_COMPLETE = "SUD_SASAVOTA_EXTENSION_AUTH_COMPLETE";
  const EMBEDDED_BROADCASTER_ID = "0";

  function consumeExtensionAuthorization() {
    if (window.top !== window || new URLSearchParams(window.location.search).get("extension_auth") !== "connected") return;
    const session = new URLSearchParams(window.location.hash.slice(1)).get("sud_extension_session") || "";
    if (!/^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/.test(session) || session.length > 16_384) return;
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    void chrome.runtime.sendMessage({ type: AUTH_COMPLETE, session }).catch(() => undefined);
  }

  consumeExtensionAuthorization();

  const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
  const ID_PREFIX = "sudSasavotaPanelCasesV2:id:";
  const LOGIN_PREFIX = "sudSasavotaPanelCasesV2:login:";
  const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:login:";
  const SCAN_ERROR_PREFIX = "sudSasavotaAutoScanErrorV1:login:";
  const SCAN_HEALTH_PREFIX = "sudSasavotaAutoScanHealthV1:login:";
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
  let messageMutationQueue = Promise.resolve();

  function enqueueMessageMutation(task) {
    const pending = messageMutationQueue.then(task, task);
    messageMutationQueue = pending.catch(() => undefined);
    return pending;
  }

  function validEpoch(epoch) {
    return typeof epoch === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(epoch);
  }

  function epochKey(prefix, identity, epoch) {
    return validEpoch(epoch) ? `${prefix}${identity}:epoch:${epoch}` : "";
  }

  function matchingBindingEvidenceKey(key, binding) {
    return key === LEGACY_STORAGE_KEY
      || key === `${ID_PREFIX}${binding.broadcasterId}`
      || key.startsWith(`${ID_PREFIX}${binding.broadcasterId}:epoch:`)
      || key === `${LOGIN_PREFIX}${binding.broadcasterLogin}`
      || key.startsWith(`${LOGIN_PREFIX}${binding.broadcasterLogin}:epoch:`)
      || key === `${SCAN_PROGRESS_PREFIX}${binding.broadcasterLogin}`
      || key.startsWith(`${SCAN_PROGRESS_PREFIX}${binding.broadcasterLogin}:epoch:`)
      || key === `${SCAN_ERROR_PREFIX}${binding.broadcasterLogin}`
      || key.startsWith(`${SCAN_ERROR_PREFIX}${binding.broadcasterLogin}:epoch:`)
      || key === `${SCAN_HEALTH_PREFIX}${binding.broadcasterLogin}`
      || key.startsWith(`${SCAN_HEALTH_PREFIX}${binding.broadcasterLogin}:epoch:`);
  }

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
      && validEpoch(epoch)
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
      epoch: current ? current.epoch : crypto.randomUUID(),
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
      const idKey = epochKey(ID_PREFIX, binding.broadcasterId, captureEpoch);
      const loginKey = epochKey(LOGIN_PREFIX, binding.broadcasterLogin, captureEpoch);
      const stored = await chrome.storage.local.get([idKey, loginKey]);
      if (generation !== operationGeneration) return;
      const idArchive = validArchive(stored[idKey], captureEpoch);
      const loginArchive = validArchive(stored[loginKey], captureEpoch);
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
        broadcasterLogin: binding.broadcasterLogin,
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
      void enqueueMessageMutation(async () => {
        invalidateActiveCapture();
        try {
          await disableCapture();
          const stored = await chrome.storage.local.get(null);
          const keys = Object.keys(stored).filter((key) => (
            key === LEGACY_STORAGE_KEY
            || key.startsWith(ID_PREFIX)
            || key.startsWith(LOGIN_PREFIX)
            || key.startsWith(SCAN_PROGRESS_PREFIX)
            || key.startsWith(SCAN_ERROR_PREFIX)
            || key.startsWith(SCAN_HEALTH_PREFIX)
          ));
          await chrome.storage.local.remove(keys);
        } finally {
          window.postMessage({
            source: "sud-sasavota-extension",
            type: "ALL_PANEL_CASES_CLEARED",
          }, window.location.origin);
        }
      }).catch(() => undefined);
      return;
    }

    if (event.data.type === "REQUEST_TWITCH_VERDICT") {
      const requestId = typeof event.data.requestId === "string" ? event.data.requestId.trim() : "";
      const userLogin = typeof event.data.userLogin === "string" ? event.data.userLogin.trim().toLowerCase() : "";
      const verdict = event.data.verdict;
      const nonce = typeof event.data.nonce === "string" ? event.data.nonce : "";
      if (
        (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId) && !/^[a-z0-9_]{2,25}$/.test(userLogin))
        || (verdict !== "unban" && verdict !== "uphold")
        || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)
      ) return;
      void chrome.runtime.sendMessage({ type: RESOLVE_REQUEST, requestId, userLogin, verdict, nonce })
        .then((result) => {
          window.postMessage({
            source: "sud-sasavota-extension",
            type: "TWITCH_VERDICT_RESULT",
            nonce,
            ok: result?.ok === true,
            authRequired: result?.authRequired === true,
            error: typeof result?.error === "string" ? result.error.slice(0, 300) : undefined,
          }, window.location.origin);
        })
        .catch(() => {
          window.postMessage({
            source: "sud-sasavota-extension",
            type: "TWITCH_VERDICT_RESULT",
            nonce,
            ok: false,
            error: "Расширение не ответило. Перезагрузите его и повторите попытку.",
          }, window.location.origin);
        });
      return;
    }

    if (event.data.type === "FORGET_RESOLVED_TWITCH_CASE") {
      const requestId = typeof event.data.requestId === "string" ? event.data.requestId.trim() : "";
      const userLogin = typeof event.data.userLogin === "string" ? event.data.userLogin.trim().toLowerCase() : "";
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId) && !/^[a-z0-9_]{2,25}$/.test(userLogin)) return;
      void chrome.runtime.sendMessage({ type: REMOVE_RESOLVED_REQUEST, requestId, userLogin }).catch(() => undefined);
      return;
    }

    if (event.data.type === "REQUEST_PANEL_CASES" || event.data.type === "REQUEST_EMBEDDED_PANEL_CASES") {
      const embedded = event.data.type === "REQUEST_EMBEDDED_PANEL_CASES";
      void enqueueMessageMutation(async () => {
        const binding = embedded
          ? await chrome.runtime.sendMessage({ type: EMBED_CONTEXT_REQUEST }).then((context) => (
              context?.ok === true && /^[a-z0-9_]{2,25}$/.test(context.broadcasterLogin)
                ? {
                    broadcasterId: EMBEDDED_BROADCASTER_ID,
                    broadcasterLogin: context.broadcasterLogin,
                    expiresAt: Date.now() + EVIDENCE_TTL_MS,
                  }
                : null
            ))
          : validBinding(event.data);
        if (!binding) return;
        const generation = ++operationGeneration;
        activeBinding = null;
        activeCaptureEpoch = "";
        queuedBinding = null;
        resetSentCases();
        const control = await enableCapture(binding, generation);
        if (!control || generation !== operationGeneration) return;
        activeBinding = binding;
        activeCaptureEpoch = control.epoch;
        await sendCases(binding, generation, control.epoch);
      }).catch(() => undefined);
    } else if (event.data.type === "CLEAR_PANEL_CASES") {
      const binding = validAccountBinding(event.data);
      if (!binding) return;
      void enqueueMessageMutation(async () => {
        invalidateActiveCapture();
        try {
          await disableCapture();
          const stored = await chrome.storage.local.get(null);
          const keys = Object.keys(stored).filter((key) => matchingBindingEvidenceKey(key, binding));
          await chrome.storage.local.remove(keys);
        } finally {
          window.postMessage({
            source: "sud-sasavota-extension",
            type: "PANEL_CASES_CLEARED",
            broadcasterId: binding.broadcasterId,
          }, window.location.origin);
        }
      }).catch(() => undefined);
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
    const idKey = epochKey(ID_PREFIX, activeBinding.broadcasterId, activeCaptureEpoch);
    const loginKey = epochKey(LOGIN_PREFIX, activeBinding.broadcasterLogin, activeCaptureEpoch);
    if (changes[idKey] || changes[loginKey]) {
      void chrome.storage.local.get(CAPTURE_CONTROL_KEY).then((stored) => {
        const control = validCaptureControl(stored[CAPTURE_CONTROL_KEY], activeBinding);
        if (control) void sendCases(activeBinding, operationGeneration, control.epoch);
      });
    }
  });

  chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type !== CONTEXT_PING) return undefined;
    sendResponse({ ready: true, context: "site-bridge" });
    return false;
  });
})();
