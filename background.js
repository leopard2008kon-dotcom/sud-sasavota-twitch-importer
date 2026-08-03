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

// A manually reloaded/unpacked extension starts a fresh worker without
// reinjecting content scripts into already open tabs. A health-check avoids
// leaving those tabs with a dead `Extension context invalidated` script.
scheduleBootstrap();
