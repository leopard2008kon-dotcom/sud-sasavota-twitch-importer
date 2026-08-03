const DEFAULTS = {
  sudSasavotaAutoScanV1: true,
};
const STORAGE_PREFIX = "sudSasavotaPanelCasesV2:";
const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:";
const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
const ARCHIVE_VERSION = 1;
const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
const EXPIRY_ALARM = "sudSasavotaEvidenceExpiryV1";

function validControl(value, now = Date.now()) {
  const expiresAt = Number(value?.expiresAt);
  return value?.enabled === true
    && typeof value.epoch === "string"
    && value.epoch
    && typeof value.broadcasterId === "string"
    && /^\d{1,32}$/.test(value.broadcasterId)
    && typeof value.broadcasterLogin === "string"
    && /^[a-z0-9_]{2,25}$/.test(value.broadcasterLogin)
    && Number.isFinite(expiresAt)
    && expiresAt > now
    && expiresAt <= now + EVIDENCE_TTL_MS
    ? {
        epoch: value.epoch,
        expiresAt,
        broadcasterId: value.broadcasterId,
        broadcasterLogin: value.broadcasterLogin,
      }
    : null;
}

function validArchive(value, control, now = Date.now()) {
  const expiresAt = Number(value?.expiresAt);
  return Boolean(control)
    && value?.version === ARCHIVE_VERSION
    && value.epoch === control.epoch
    && Array.isArray(value.cases)
    && Number.isFinite(expiresAt)
    && expiresAt > now
    && expiresAt <= control.expiresAt;
}

function validScanProgress(value, control, now = Date.now()) {
  const updatedAt = Number(value?.updatedAt);
  return Boolean(control)
    && value?.version === 1
    && value.epoch === control.epoch
    && Array.isArray(value.seenRowKeys)
    && Number.isFinite(updatedAt)
    && updatedAt <= now + 60_000
    && updatedAt > now - EVIDENCE_TTL_MS;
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
  const now = Date.now();
  const control = validControl(stored[CAPTURE_CONTROL_KEY], now);
  const keys = Object.entries(stored).flatMap(([key, value]) => {
    if (key === LEGACY_STORAGE_KEY) return [key];
    if (key.startsWith(SCAN_PROGRESS_PREFIX)) {
      return validScanProgress(value, control, now) ? [] : [key];
    }
    if (!key.startsWith(STORAGE_PREFIX)) return [];
    return validArchive(value, control, now) ? [] : [key];
  });
  if (keys.length > 0) await chrome.storage.local.remove(keys);

  const rawControl = stored[CAPTURE_CONTROL_KEY];
  if (rawControl?.enabled === true && !control) {
    await chrome.storage.local.set({
      [CAPTURE_CONTROL_KEY]: { enabled: false, epoch: crypto.randomUUID(), expiresAt: 0 },
    });
  }
  await scheduleExpiryAlarm(await chrome.storage.local.get(null));
}

async function initializeExtension() {
  await pruneExpiredEvidence();
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const missing = Object.fromEntries(
    Object.entries(DEFAULTS).filter(([key]) => stored[key] === undefined),
  );
  if (Object.keys(missing).length > 0) await chrome.storage.local.set(missing);
}

chrome.runtime.onInstalled.addListener(() => {
  void initializeExtension();
});

chrome.runtime.onStartup.addListener(() => {
  void pruneExpiredEvidence();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void pruneExpiredEvidence();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (
    changes[CAPTURE_CONTROL_KEY]
    || Object.keys(changes).some((key) => key.startsWith(STORAGE_PREFIX))
    || Object.keys(changes).some((key) => key.startsWith(SCAN_PROGRESS_PREFIX))
  ) {
    void pruneExpiredEvidence();
  }
});
