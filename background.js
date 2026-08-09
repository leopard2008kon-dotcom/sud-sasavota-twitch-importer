const DEFAULTS = {
  sudSasavotaAutoScanV1: true,
};
const STORAGE_PREFIX = "sudSasavotaPanelCasesV2:";
const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:";
const SCAN_ERROR_PREFIX = "sudSasavotaAutoScanErrorV1:";
const SCAN_HEALTH_PREFIX = "sudSasavotaAutoScanHealthV1:";
const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
const EVIDENCE_PREFIXES = [
  STORAGE_PREFIX,
  SCAN_PROGRESS_PREFIX,
  SCAN_ERROR_PREFIX,
  SCAN_HEALTH_PREFIX,
];
const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
const EXPIRY_ALARM = "sudSasavotaEvidenceExpiryV1";
const CONTEXT_PING = "SUD_SASAVOTA_CONTEXT_PING";
const EMBED_CONTEXT_REQUEST = "SUD_SASAVOTA_GET_EMBED_CONTEXT";
const RESOLVE_REQUEST = "SUD_SASAVOTA_RESOLVE_REQUEST";
const REMOVE_RESOLVED_REQUEST = "SUD_SASAVOTA_REMOVE_RESOLVED_REQUEST";
const AUTH_COMPLETE = "SUD_SASAVOTA_EXTENSION_AUTH_COMPLETE";
const EXTENSION_SESSION_KEY = "sudSasavotaExtensionSessionV1";
const SITE_ORIGIN = "https://sud-sasavota.vercel.app";
const CONTENT_SCRIPT_URLS = [
  "https://www.twitch.tv/*unban-requests*",
  "https://dashboard.twitch.tv/*unban-requests*",
  "https://sud-sasavota.vercel.app/*",
];
const BOOTSTRAP_COOLDOWN_MS = 5_000;
const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
let bootstrapPromise = null;
let lastBootstrapAt = 0;
let prunePromise = null;
let pruneRequested = false;

function broadcasterLoginFromTwitchUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== "https://www.twitch.tv" && url.origin !== "https://dashboard.twitch.tv") return "";
    const parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part).toLowerCase());
    if (!parts.includes("unban-requests")) return "";
    if (parts[0] === "popout" && parts[1] === "moderator") return parts[2] || "";
    if (parts[0] === "moderator") return parts[1] || "";
    if (parts[0] === "u") return parts[1] || "";
    return "";
  } catch {
    return "";
  }
}

function validEncryptedSession(value) {
  return typeof value === "string"
    && value.length <= 16_384
    && /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/.test(value);
}

function validVerdictMessage(message) {
  const requestId = typeof message?.requestId === "string" ? message.requestId.trim() : "";
  const userLogin = typeof message?.userLogin === "string" ? message.userLogin.trim().toLowerCase() : "";
  const verdict = message?.verdict;
  const nonce = typeof message?.nonce === "string" ? message.nonce : "";
  return (/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || /^[a-z0-9_]{2,25}$/.test(userLogin))
    && (verdict === "unban" || verdict === "uphold")
    && /^[A-Za-z0-9_-]{8,128}$/.test(nonce)
    ? { requestId, userLogin, verdict, nonce }
    : null;
}

async function beginExtensionAuthorization() {
  await chrome.tabs.create({ url: `${SITE_ORIGIN}/api/auth/twitch?extension=1` });
}

async function resolveTwitchRequest(message, sender) {
  const verdict = validVerdictMessage(message);
  const broadcasterLogin = broadcasterLoginFromTwitchUrl(sender.tab?.url || "");
  if (!verdict || !/^[a-z0-9_]{2,25}$/.test(broadcasterLogin)) {
    return { ok: false, nonce: verdict?.nonce || "", error: "Вердикт разрешён только внутри открытой панели апелляций Twitch." };
  }

  const stored = await chrome.storage.session.get(EXTENSION_SESSION_KEY);
  const encryptedSession = stored[EXTENSION_SESSION_KEY];
  if (!validEncryptedSession(encryptedSession)) {
    await beginExtensionAuthorization();
    return {
      ok: false,
      nonce: verdict.nonce,
      authRequired: true,
      error: "Подтвердите доступ в открывшемся окне Twitch, затем повторите удар.",
    };
  }

  try {
    const response = await fetch(`${SITE_ORIGIN}/api/twitch/extension/resolve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Sud-Extension ${encryptedSession}`,
      },
      body: JSON.stringify({
        requestId: verdict.requestId,
        userLogin: verdict.userLogin,
        verdict: verdict.verdict,
        broadcasterLogin,
      }),
    });
    const payload = await response.json().catch(() => null);
    if (response.status === 401) {
      await chrome.storage.session.remove(EXTENSION_SESSION_KEY);
      await beginExtensionAuthorization();
      return {
        ok: false,
        nonce: verdict.nonce,
        authRequired: true,
        error: payload?.error || "Авторизация истекла. Подтвердите доступ и повторите удар.",
      };
    }
    if (!response.ok || payload?.ok !== true) {
      return { ok: false, nonce: verdict.nonce, error: payload?.error || "Twitch не принял вердикт." };
    }
    if (validEncryptedSession(payload.extensionSession)) {
      await chrome.storage.session.set({ [EXTENSION_SESSION_KEY]: payload.extensionSession });
    }
    return { ok: true, nonce: verdict.nonce, status: payload.status };
  } catch {
    return { ok: false, nonce: verdict.nonce, error: "Не удалось связаться с Twitch. Повторите попытку." };
  }
}

async function removeResolvedRequest(message, sender) {
  const requestId = typeof message?.requestId === "string" ? message.requestId.trim() : "";
  const userLogin = typeof message?.userLogin === "string" ? message.userLogin.trim().toLowerCase() : "";
  const broadcasterLogin = broadcasterLoginFromTwitchUrl(sender.tab?.url || "");
  if (
    (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId) && !/^[a-z0-9_]{2,25}$/.test(userLogin))
    || !/^[a-z0-9_]{2,25}$/.test(broadcasterLogin)
  ) {
    return { ok: false };
  }
  const stored = await chrome.storage.local.get(null);
  const controlSnapshot = stored[CAPTURE_CONTROL_KEY];
  const control = validCaptureControl(controlSnapshot);
  if (!control || controlSnapshot.broadcasterLogin !== broadcasterLogin) return { ok: false };

  const updates = {};
  for (const [key, archive] of Object.entries(stored)) {
    if (!key.startsWith(STORAGE_PREFIX) || !key.endsWith(`:epoch:${control.epoch}`)) continue;
    if (archive?.epoch !== control.epoch || !Array.isArray(archive.cases)) continue;
    const cases = archive.cases.filter((item) => (
      (!requestId || String(item?.requestHint || "") !== requestId)
      && (!userLogin || String(item?.nickname || "").trim().toLowerCase() !== userLogin)
    ));
    if (cases.length !== archive.cases.length) updates[key] = { ...archive, cases };
  }
  if (Object.keys(updates).length > 0) await chrome.storage.local.set(updates);
  return { ok: true };
}

function validEpoch(epoch) {
  return typeof epoch === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(epoch);
}

function validCaptureControl(value, now = Date.now()) {
  const expiresAt = Number(value?.expiresAt);
  return value?.enabled === true
    && validEpoch(value.epoch)
    && typeof value.broadcasterId === "string"
    && /^\d{1,32}$/.test(value.broadcasterId)
    && typeof value.broadcasterLogin === "string"
    && /^[a-z0-9_]{2,25}$/.test(value.broadcasterLogin)
    && Number.isFinite(expiresAt)
    && expiresAt > now
    && expiresAt <= now + EVIDENCE_TTL_MS
    ? { epoch: value.epoch, expiresAt }
    : null;
}

function evidenceEpoch(key) {
  if (!EVIDENCE_PREFIXES.some((prefix) => key.startsWith(prefix))) return null;
  const marker = ":epoch:";
  const markerIndex = key.lastIndexOf(marker);
  if (markerIndex < 0) return "";
  const identityStart = EVIDENCE_PREFIXES.find((prefix) => key.startsWith(prefix))?.length ?? 0;
  const epoch = key.slice(markerIndex + marker.length);
  return markerIndex > identityStart && validEpoch(epoch) ? epoch : "";
}

function sameControlSnapshot(left, right) {
  return left?.enabled === right?.enabled
    && left?.epoch === right?.epoch
    && left?.expiresAt === right?.expiresAt
    && left?.broadcasterId === right?.broadcasterId
    && left?.broadcasterLogin === right?.broadcasterLogin;
}

async function scheduleExpiryAlarm(stored) {
  await chrome.alarms.clear(EXPIRY_ALARM);
  const now = Date.now();
  const expiries = Object.entries(stored).flatMap(([key, value]) => {
    if (key === CAPTURE_CONTROL_KEY && value?.enabled === true) return [Number(value.expiresAt)];
    if (key.startsWith(STORAGE_PREFIX)) return [Number(value?.expiresAt)];
    return [];
  }).filter((expiresAt) => Number.isFinite(expiresAt) && expiresAt > now);
  if (expiries.length > 0) {
    await chrome.alarms.create(EXPIRY_ALARM, { when: Math.min(...expiries) });
  }
}

async function pruneExpiredEvidence() {
  const stored = await chrome.storage.local.get(null);
  const controlSnapshot = stored[CAPTURE_CONTROL_KEY];
  const control = validCaptureControl(controlSnapshot);
  const staleKeys = Object.keys(stored).filter((key) => {
    if (key === LEGACY_STORAGE_KEY) return true;
    const epoch = evidenceEpoch(key);
    if (epoch === null) return false;
    // Current-epoch values are never removed from a background snapshot. All
    // readers validate their contents; deletion becomes safe after epoch
    // rotation because a new writer uses a physically different key.
    return !epoch || !control || epoch !== control.epoch;
  });
  if (staleKeys.length > 0) {
    const confirmed = await chrome.storage.local.get(CAPTURE_CONTROL_KEY);
    if (!sameControlSnapshot(controlSnapshot, confirmed[CAPTURE_CONTROL_KEY])) {
      pruneRequested = true;
      return;
    }
    await chrome.storage.local.remove(staleKeys);
    for (const key of staleKeys) delete stored[key];
  }
  await scheduleExpiryAlarm(stored);
}

function schedulePrune() {
  pruneRequested = true;
  if (prunePromise) return prunePromise;
  prunePromise = (async () => {
    while (pruneRequested) {
      pruneRequested = false;
      await pruneExpiredEvidence();
    }
  })()
    .catch((error) => console.error("[Sud Twitch Importer] Evidence cleanup failed", error))
    .finally(() => { prunePromise = null; });
  return prunePromise;
}

async function initializeExtension() {
  await schedulePrune();
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const missing = Object.fromEntries(
    Object.entries(DEFAULTS).filter(([key]) => stored[key] === undefined),
  );
  if (Object.keys(missing).length > 0) await chrome.storage.local.set(missing);
}

async function recoverInvalidatedContentScripts() {
  if (!chrome.tabs?.query || !chrome.tabs?.sendMessage || !chrome.tabs?.reload) return;
  const tabs = await chrome.tabs.query({ url: CONTENT_SCRIPT_URLS });
  await Promise.all(tabs.map(async (tab) => {
    if (!Number.isInteger(tab.id) || tab.status === "loading" || tab.discarded === true) return;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await chrome.tabs.sendMessage(tab.id, { type: CONTEXT_PING });
        if (response?.ready === true) return;
        lastError = new Error("Content-script did not confirm readiness");
      } catch (error) {
        lastError = error;
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.info("[Sud Twitch Importer] Recovering an invalidated content-script", {
      tabId: tab.id,
      reason: String(lastError?.message || lastError || "No response").slice(0, 160),
    });
    await chrome.tabs.reload(tab.id);
  }));
}

async function bootstrapExtension() {
  await initializeExtension();
  await recoverInvalidatedContentScripts();
}

function scheduleBootstrap() {
  if (bootstrapPromise || Date.now() - lastBootstrapAt < BOOTSTRAP_COOLDOWN_MS) return;
  lastBootstrapAt = Date.now();
  bootstrapPromise = bootstrapExtension()
    .catch((error) => console.error("[Sud Twitch Importer] Extension bootstrap failed", error))
    .finally(() => { bootstrapPromise = null; });
}

chrome.runtime.onInstalled.addListener(() => {
  scheduleBootstrap();
});

chrome.runtime.onStartup.addListener(() => {
  scheduleBootstrap();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void schedulePrune();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (
    changes[CAPTURE_CONTROL_KEY]
    || changes[LEGACY_STORAGE_KEY]
    || Object.keys(changes).some((key) => EVIDENCE_PREFIXES.some((prefix) => key.startsWith(prefix)))
  ) {
    void schedulePrune();
  }
});

chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type === EMBED_CONTEXT_REQUEST) {
    const broadcasterLogin = broadcasterLoginFromTwitchUrl(sender.tab?.url || "");
    sendResponse(
      /^[a-z0-9_]{2,25}$/.test(broadcasterLogin)
        ? { ok: true, broadcasterLogin }
        : { ok: false },
    );
    return false;
  }
  if (message?.type === RESOLVE_REQUEST) {
    void resolveTwitchRequest(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === REMOVE_RESOLVED_REQUEST) {
    void removeResolvedRequest(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === AUTH_COMPLETE) {
    const senderUrl = sender.tab?.url || "";
    let trustedSender = false;
    try {
      const url = new URL(senderUrl);
      trustedSender = url.origin === SITE_ORIGIN && url.searchParams.get("extension_auth") === "connected";
    } catch {
      trustedSender = false;
    }
    if (!trustedSender || !validEncryptedSession(message.session)) {
      sendResponse({ ok: false });
      return false;
    }
    void chrome.storage.session.set({ [EXTENSION_SESSION_KEY]: message.session }).then(async () => {
      sendResponse({ ok: true });
      if (Number.isInteger(sender.tab?.id)) await chrome.tabs.remove(sender.tab.id).catch(() => undefined);
    });
    return true;
  }
  return undefined;
});

// A manually reloaded/unpacked extension starts a fresh worker without
// reinjecting content scripts into already open tabs. A health-check avoids
// leaving those tabs with a dead `Extension context invalidated` script.
scheduleBootstrap();
