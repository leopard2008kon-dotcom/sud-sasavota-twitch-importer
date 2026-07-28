const DEFAULTS = {
  sudSasavotaPanelCasesV1: [],
  sudSasavotaAutoScanV1: true,
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(Object.keys(DEFAULTS), (stored) => {
    const missing = Object.fromEntries(
      Object.entries(DEFAULTS).filter(([key]) => stored[key] === undefined),
    );
    if (Object.keys(missing).length > 0) chrome.storage.local.set(missing);
  });
});
