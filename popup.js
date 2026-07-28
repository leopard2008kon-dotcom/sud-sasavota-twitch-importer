const STORAGE_KEY = "sudSasavotaPanelCasesV1";
const status = document.querySelector("#status");
const clearButton = document.querySelector("#clear");

async function refresh() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const cases = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
  const messageCount = cases.reduce((total, item) => total + (Array.isArray(item?.chat) ? item.chat.length : 0), 0);
  status.textContent = cases.length > 0
    ? `Сохранено дел: ${cases.length}. Строк чата: ${messageCount}.`
    : "Пока ничего не сохранено. Откройте панель апелляций Twitch.";
}

clearButton.addEventListener("click", async () => {
  clearButton.disabled = true;
  await chrome.storage.local.set({ [STORAGE_KEY]: [] });
  await refresh();
  clearButton.disabled = false;
});

void refresh();
