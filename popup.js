const STORAGE_PREFIX = "sudSasavotaPanelCasesV2:";
const SCAN_PROGRESS_PREFIX = "sudSasavotaAutoScanProgressV1:";
const LEGACY_STORAGE_KEY = "sudSasavotaPanelCasesV1";
const CAPTURE_CONTROL_KEY = "sudSasavotaPanelCaptureControlV1";
const AUTO_SCAN_KEY = "sudSasavotaAutoScanV1";
const SCAN_ERROR_PREFIX = "sudSasavotaAutoScanErrorV1:";
const SCAN_HEALTH_PREFIX = "sudSasavotaAutoScanHealthV1:";
const SCAN_PROGRESS_VERSION = 3;
const ARCHIVE_VERSION = 1;
const EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
const status = document.querySelector("#status");
const clearButton = document.querySelector("#clear");
const toggleScanButton = document.querySelector("#toggle-scan");
const toggleCourtButton = document.querySelector("#toggle-court");
const TOGGLE_COURT_MESSAGE = "SUD_SASAVOTA_TOGGLE_COURT";

function validEpoch(epoch) {
  return typeof epoch === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(epoch);
}

async function refresh() {
  const stored = await chrome.storage.local.get(null);
  const now = Date.now();
  const control = stored[CAPTURE_CONTROL_KEY];
  const controlExpiry = Number(control?.expiresAt);
  const activeEpoch = control?.enabled === true
    && validEpoch(control.epoch)
    && typeof control.broadcasterId === "string"
    && /^\d{1,32}$/.test(control.broadcasterId)
    && typeof control.broadcasterLogin === "string"
    && /^[a-z0-9_]{2,25}$/.test(control.broadcasterLogin)
    && Number.isFinite(controlExpiry)
    && controlExpiry > now
    && controlExpiry <= now + EVIDENCE_TTL_MS
    ? control.epoch
    : null;
  const cases = [];
  const archiveKey = activeEpoch
    ? `${STORAGE_PREFIX}login:${control.broadcasterLogin}:epoch:${activeEpoch}`
    : "";
  for (const [key, value] of Object.entries(stored)) {
    if (!archiveKey || key !== archiveKey) continue;
    const expiresAt = Number(value?.expiresAt);
    if (
      value?.version !== ARCHIVE_VERSION
      || value.epoch !== activeEpoch
      || !Array.isArray(value.cases)
      || !Number.isFinite(expiresAt)
      || expiresAt <= now
      || expiresAt > now + EVIDENCE_TTL_MS
    ) {
      continue;
    }
    cases.push(...value.cases);
  }
  const messageCount = cases.reduce((total, item) => total + (Array.isArray(item?.chat) ? item.chat.length : 0), 0);
  const progressKey = control?.broadcasterLogin
    ? `${SCAN_PROGRESS_PREFIX}login:${control.broadcasterLogin}:epoch:${activeEpoch}`
    : "";
  const progress = progressKey ? stored[progressKey] : null;
  const processed = progress?.version === SCAN_PROGRESS_VERSION
    && progress.epoch === activeEpoch
    && Number.isSafeInteger(progress.processed)
    ? Math.max(0, progress.processed)
    : cases.length;
  const progressText = processed > 0
    ? ` Автоскан: обработано ${processed}${progress?.complete === true ? ", очередь просмотрена" : ""}.`
    : "";
  const rawScanError = control?.broadcasterLogin
    ? stored[`${SCAN_ERROR_PREFIX}login:${control.broadcasterLogin}:epoch:${activeEpoch}`]
    : null;
  const scanHealth = control?.broadcasterLogin
    ? stored[`${SCAN_HEALTH_PREFIX}login:${control.broadcasterLogin}:epoch:${activeEpoch}`]
    : null;
  const scanError = rawScanError?.epoch === activeEpoch
    && (
      scanHealth?.epoch !== activeEpoch
      || Number(scanHealth.occurredAt) < Number(rawScanError.occurredAt)
    )
    ? rawScanError
    : null;
  const errorText = scanError?.message
    ? ` Ошибка автоскана (${scanError.stage || "unknown"}): ${String(scanError.message).slice(0, 160)}.`
    : "";
  status.textContent = cases.length > 0
    ? `Сохранено дел: ${cases.length}. Строк чата: ${messageCount}.${progressText}${errorText}`
    : `Пока ничего не сохранено. Откройте панель апелляций Twitch.${progressText}${errorText}`;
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

toggleCourtButton.addEventListener("click", async () => {
  toggleCourtButton.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!Number.isInteger(tab?.id) || !/\/unban-requests(?:[/?#]|$)/i.test(tab.url || "")) {
      status.textContent = "Сначала откройте страницу апелляций Twitch.";
      return;
    }
    const response = await chrome.tabs.sendMessage(tab.id, { type: TOGGLE_COURT_MESSAGE });
    toggleCourtButton.textContent = response?.open
      ? "Закрыть Суд внутри Twitch"
      : "Открыть Суд внутри Twitch";
    window.close();
  } catch {
    status.textContent = "Обновите вкладку Twitch и попробуйте ещё раз.";
  } finally {
    toggleCourtButton.disabled = false;
  }
});

clearButton.addEventListener("click", async () => {
  clearButton.disabled = true;
  const stored = await chrome.storage.local.get(null);
  const keys = Object.keys(stored).filter((key) => (
    key.startsWith(STORAGE_PREFIX)
    || key.startsWith(SCAN_PROGRESS_PREFIX)
    || key.startsWith(SCAN_ERROR_PREFIX)
    || key.startsWith(SCAN_HEALTH_PREFIX)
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
