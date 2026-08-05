(function runCourtEmbed() {
  "use strict";

  const COURT_URL = "https://sud-sasavota.vercel.app/?embed=twitch";
  const ROOT_ID = "sud-sasavota-twitch-court";
  const LAUNCHER_ID = "sud-sasavota-twitch-launcher";
  const OPEN_KEY = "sudSasavotaCourtOpenV1";
  const TOGGLE_MESSAGE = "SUD_SASAVOTA_TOGGLE_COURT";
  let courtRoot = null;
  let launcher = null;

  function createButton(label, className, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", handler);
    return button;
  }

  function ensureLauncher() {
    if (launcher?.isConnected) return launcher;
    launcher = createButton("ОТКРЫТЬ СУД", "sud-twitch-launcher", () => void setCourtOpen(true));
    launcher.id = LAUNCHER_ID;
    launcher.setAttribute("aria-label", "Открыть Суд Сасавота внутри Twitch");
    document.documentElement.append(launcher);
    return launcher;
  }

  function buildCourt() {
    const root = document.createElement("section");
    root.id = ROOT_ID;
    root.className = "sud-twitch-court";
    root.setAttribute("aria-label", "Суд Сасавота");

    const toolbar = document.createElement("header");
    toolbar.className = "sud-twitch-court__toolbar";

    const title = document.createElement("strong");
    title.textContent = "СУД САСАВОТА 141";

    const actions = document.createElement("div");
    actions.className = "sud-twitch-court__actions";
    actions.append(
      createButton("Открыть отдельно", "sud-twitch-court__secondary", () => {
        window.open(COURT_URL, "_blank", "noopener,noreferrer");
      }),
      createButton("Вернуться к Twitch", "sud-twitch-court__close", () => void setCourtOpen(false)),
    );

    toolbar.append(title, actions);

    const frame = document.createElement("iframe");
    frame.className = "sud-twitch-court__frame";
    frame.src = COURT_URL;
    frame.title = "Суд Сасавота — разбор апелляций";
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.setAttribute(
      "sandbox",
      "allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts",
    );

    root.append(toolbar, frame);
    return root;
  }

  async function setCourtOpen(open) {
    ensureLauncher();
    if (open) {
      if (!courtRoot?.isConnected) {
        courtRoot = buildCourt();
        document.documentElement.append(courtRoot);
      }
      courtRoot.hidden = false;
      launcher.hidden = true;
      document.documentElement.classList.add("sud-twitch-court-open");
    } else {
      courtRoot?.remove();
      courtRoot = null;
      launcher.hidden = false;
      document.documentElement.classList.remove("sud-twitch-court-open");
    }
    try {
      await chrome.storage.local.set({ [OPEN_KEY]: open });
    } catch {
      // The visible state still works if Chrome invalidates an old content script.
    }
    return open;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== TOGGLE_MESSAGE) return undefined;
    void setCourtOpen(!courtRoot?.isConnected).then((open) => sendResponse({ open }));
    return true;
  });

  ensureLauncher();
  void chrome.storage.local.get(OPEN_KEY).then((stored) => {
    // Open inside Twitch by default. An explicit close is remembered.
    if (stored[OPEN_KEY] !== false) void setCourtOpen(true);
  }).catch(() => undefined);
})();
