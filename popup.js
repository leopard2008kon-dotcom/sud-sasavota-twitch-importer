const STORAGE_PREFIX = "sudSasavotaPanelCasesV2:";
const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:";
const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
const AUTO_SCAN_KEY = "sudSasavotaAutoScanV1";
const ARCHIVE_VERSION = 1;
const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
const status = document.querySelector("#status");
const clearButton = document.querySelector("#clear");
const toggleScanButton = document.querySelector("#toggle-scan");

async function refresh() {
  const stored = await chrome.storage.local.get(null);
  const now = Date.now();
  const control = stored[CAPTURE_CONTROL_KEY];
  const controlExpiry = Number(control?.expiresAt);
  const activeEpoch = control?.enabled === true
    && typeof control.epoch === "string"
    && typeof control.broadcasterId === "string"
    && /^\d{1,32}$/.test(control.broadcasterId)
    && typeof control.broadcasterLogin === "string"
    && /^[a-z0-9_]{2,25}$/.test(control.broadcasterLogin)
    && Number.isFinite(controlExpiry)
    && controlExpiry > now
    && controlExpiry <= now + EVIDENCE_TTL_MS
    ? control.epoch
    : null;
  const expiredKeys = [];
  const cases = [];
  for (const [key, value] of Object.entries(stored)) {
    if (!key.startsWith(STORAGE_PREFIX)) continue;
    const expiresAt = Number(value?.expiresAt);
    if (
      value?.version !== ARCHIVE_VERSION
      || value.epoch !== activeEpoch
      || !Array.isArray(value.cases)
      || !Number.isFinite(expiresAt)
      || expiresAt <= now
      || expiresAt > now + EVIDENCE_TTL_MS
    ) {
      expiredKeys.push(key);
      continue;
    }
    cases.push(...value.cases);
  }
  if (stored[LEGACY_STORAGE_KEY] !== undefined) expiredKeys.push(LEGACY_STORAGE_KEY);
  if (expiredKeys.length > 0) await chrome.storage.local.remove(expiredKeys);
  const messageCount = cases.reduce((total, item) => total + (Array.isArray(item?.chat) ? item.chat.length : 0), 0);
  const progressKey = control?.broadcasterLogin
    ? `${SCAN_PROGRESS_PREFIX}login:${control.broadcasterLogin}`
    : "";
  const progress = progressKey ? stored[progressKey] : null;
  const processed = progress?.epoch === activeEpoch && Number.isSafeInteger(progress.processed)
    ? Math.max(0, progress.processed)
    : cases.length;
  const progressText = processed > 0
    ? ` Автоскан: обработано ${processed}${progress?.complete === true ? ", очередь просмотрена" : ""}.`
    : "";
  status.textContent = cases.length > 0
    ? `Сохранено дел: ${cases.length}. Строк чата: ${messageCount}.${progressText}`
    : `Пока ничего не сохранено. Откройте панель апелляций Twitch.${progressText}`;
  const scanEnabled = stored[AUTO_SCAN_KEY] !== false;
  toggleScanButton.textContent = scanEnabled ? "Приостановить автоскан" : "Продолжить автоскан";
  toggleScanButton.setAttribute("aria-pressed", scanEnabled ? "false" : "true");
}

toggleScanButton.addEventListener("click", async () => {
  toggleScanButton.disabled = true;
  const stored = await chrome.storage.local.get(AUTO_SCAN_KEY);
  await chrome.storage.local.set({ [AUTO_SCAN_KEY]: stored[AUTO_SCAN_KEY] === false });
  await refresh();
  toggleScanButton.disabled = false;
});

clearButton.addEventListener("click", async () => {
  clearButton.disabled = true;
  const stored = await chrome.storage.local.get(null);
  const keys = Object.keys(stored).filter((key) => (
    key.startsWith(STORAGE_PREFIX)
    || key.startsWith(SCAN_PROGRESS_PREFIX)
    || key === LEGACY_STORAGE_KEY
  ));
  await chrome.storage.local.set({
    [CAPTURE_CONTROL_KEY]: {
      enabled: false,
      epoch: crypto.randomUUID(),
      expiresAt: 0,
    },
  });
  await chrome.storage.local.remove(keys);
  await refresh();
  clearButton.disabled = false;
});

void refresh();
