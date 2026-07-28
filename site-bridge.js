(function runSiteBridge() {
  "use strict";

  const STORAGE_KEY = "sudSasavotaPanelCasesV1";

  async function sendCases() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    window.postMessage(
      {
        source: "sud-sasavota-extension",
        type: "TWITCH_PANEL_CASES",
        cases: Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [],
      },
      window.location.origin,
    );
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.source === "sud-sasavota-site" && event.data?.type === "REQUEST_PANEL_CASES") {
      void sendCases();
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[STORAGE_KEY]) void sendCases();
  });

  void sendCases();
})();
