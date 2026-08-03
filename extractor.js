(function attachExtractor(global) {
  "use strict";

  const USERNAME_PATTERN = /^[a-z0-9_]{2,25}$/i;
  const TIME_PATTERN = /^(\d{1,2}:\d{2})\s*/;
  const MAX_CHAT_LINES = 30;
  const UI_TEXT = new Set([
    "Отклонить",
    "Разбанить",
    "Далее: завершить",
    "Комментарии модераторов",
    "Журналы чата",
    "Баны",
    "Отстранения",
    "Забанен",
    "Забанен:",
  ]);

  function normalize(value) {
    return String(value ?? "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isVisible(element, view) {
    if (!(element instanceof view.Element)) return false;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && rect.bottom > 0 && rect.top < view.innerHeight;
  }

  function visibleRecords(document) {
    const view = document.defaultView;
    if (!view) return [];
    return Array.from(document.querySelectorAll("span, p, strong, time, div, button, h1, h2, h3"))
      .filter((element) => isVisible(element, view))
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          element,
          text: normalize(element.innerText || element.textContent),
          x: rect.left,
          y: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      })
      .filter((record) => record.text && record.text.length <= 800);
  }

  function linesFromBody(document) {
    return String(document.body?.innerText ?? "")
      .split(/\r?\n/)
      .map(normalize)
      .filter(Boolean);
  }

  function findNickname(document, records) {
    const lines = linesFromBody(document);
    const accountIndex = lines.findIndex((line) => /Учетная запись создана/i.test(line));
    if (accountIndex > 0 && USERNAME_PATTERN.test(lines[accountIndex - 1])) return lines[accountIndex - 1];

    const accountRecord = records.find((record) => /Учетная запись создана/i.test(record.text));
    if (accountRecord) {
      const candidate = records
        .filter((record) => USERNAME_PATTERN.test(record.text) && record.y <= accountRecord.y && accountRecord.y - record.y < 80)
        .sort((a, b) => Math.abs(a.y - accountRecord.y) - Math.abs(b.y - accountRecord.y))[0];
      if (candidate) return candidate.text;
    }

    const requestTitle = document.querySelector('[data-a-target*="unban"][data-a-target*="user"], [data-test-selector*="unban"][data-test-selector*="user"]');
    const requestTitleText = normalize(requestTitle?.textContent);
    return USERNAME_PATTERN.test(requestTitleText) ? requestTitleText : "";
  }

  function parseBanDate(document) {
    return parseBanDateText(String(document.body?.innerText ?? ""));
  }

  function parseBanDateText(text) {
    const match = text.match(/Забанен\s*\n?\s*(\d{1,2}:\d{2})\s*[•·]\s*(\d{2}\.\d{2}\.\d{2,4})/i);
    if (!match) return {};

    const [, time, date] = match;
    const [day, month, rawYear] = date.split(".").map(Number);
    const [hours, minutes] = time.split(":").map(Number);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const parsed = new Date(year, month - 1, day, hours, minutes);
    return {
      bannedAt: `${time} · ${date}`,
      bannedAtIso: Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined,
    };
  }

  function findPreviousBans(records) {
    const chatTab = records
      .filter((record) => /^(Журналы чата|Chat logs)/i.test(record.text))
      .sort((a, b) => a.y - b.y)[0];
    const summaryLabels = records.filter((record) => (
      /^(Забанен:?|Banned:?)$/i.test(record.text)
      || /^(Отстранения|Suspensions)$/i.test(record.text)
    ));
    const banLabels = records
      .filter((record) => /^(Баны|Bans)$/i.test(record.text))
      .filter((record) => record.x > 250)
      .filter((record) => !chatTab || record.y < chatTab.y)
      .filter((record) => summaryLabels.some((summary) => Math.abs(summary.y - record.y) <= 90))
      .sort((a, b) => a.height - b.height || a.y - b.y);

    for (const label of banLabels) {
      const candidates = records
        .filter((record) => /^\d{1,4}$/.test(record.text))
        .filter((record) => record.y >= label.bottom - 2 && record.y - label.bottom <= 60)
        .filter((record) => {
          const center = record.x + record.width / 2;
          return center >= label.x - 30 && center <= label.x + label.width + 70;
        })
        .sort((a, b) => (a.y - label.bottom) - (b.y - label.bottom));
      if (candidates.length === 0) continue;
      const count = Number(candidates[0].text);
      if (Number.isSafeInteger(count)) return count;
    }
    return undefined;
  }

  function parsePanelText(text, href) {
    const lines = String(text ?? "").split(/\r?\n/).map(normalize).filter(Boolean);
    const accountIndex = lines.findIndex((line) => /Учетная запись создана/i.test(line));
    const nickname = accountIndex > 0 && USERNAME_PATTERN.test(lines[accountIndex - 1]) ? lines[accountIndex - 1] : "";
    const decisionIndex = lines.findIndex((line) => /^(Отклонить|Разбанить)(\s|$)/i.test(line));
    let appeal = "";
    if (decisionIndex > 0) {
      for (let index = decisionIndex - 1; index >= Math.max(0, decisionIndex - 12); index -= 1) {
        const candidate = lines[index];
        if (candidate === nickname || UI_TEXT.has(candidate) || TIME_PATTERN.test(candidate) || /^AutoMod\s*:/i.test(candidate)) continue;
        if (candidate.length >= 2 && candidate.length <= 5_000) {
          appeal = candidate;
          break;
        }
      }
    }

    const tabIndex = lines.findIndex((line) => /^Журналы чата/i.test(line));
    const chatEnd = decisionIndex > tabIndex ? decisionIndex : lines.length;
    const chat = [];
    const seen = new Set();
    if (tabIndex >= 0) {
      for (const line of lines.slice(tabIndex + 1, chatEnd)) {
        if (!TIME_PATTERN.test(line) && !/^AutoMod\s*:/i.test(line)) continue;
        const parsedRow = parseChatRow(line, nickname);
        const key = `${parsedRow.time}|${parsedRow.author}|${parsedRow.text}`;
        if (!parsedRow.text || seen.has(key)) continue;
        seen.add(key);
        chat.push({
          ...parsedRow,
          flagged: /AutoMod|удалено|задержано|заблокированн/i.test(line) || undefined,
        });
        if (chat.length > MAX_CHAT_LINES) chat.shift();
      }
    }

    return {
      nickname,
      appeal,
      ...parseBanDateText(String(text ?? "")),
      chat,
      requestHint: href ? new URL(href).searchParams.get("id") || "" : "",
    };
  }

  function findAppeal(document, records, nickname) {
    const headingAppeal = Array.from(document.querySelectorAll("h6"))
      .filter((element) => isVisible(element, document.defaultView))
      .map((element) => normalize(element.innerText || element.textContent))
      .filter((text) => text && !/^(Отклонить|Разбанить)$/i.test(text))
      .sort((a, b) => b.length - a.length)[0];
    if (headingAppeal) return headingAppeal;

    const formValue = Array.from(document.querySelectorAll("textarea, input"))
      .filter((element) => isVisible(element, document.defaultView))
      .map((element) => normalize(element.value))
      .filter((value) => value.length >= 2 && value.length <= 5_000)
      .sort((a, b) => b.length - a.length)[0];
    if (formValue) return formValue;

    const decisionButtons = records.filter((record) => /^(Отклонить|Разбанить)(\s|$)/i.test(record.text));
    const buttonY = decisionButtons.length > 0 ? Math.min(...decisionButtons.map((record) => record.y)) : document.defaultView.innerHeight;
    const candidates = records.filter((record) => {
      if (record.y >= buttonY || record.y < buttonY - 230 || record.x < 260 || record.height > 130) return false;
      if (record.text === nickname || UI_TEXT.has(record.text) || TIME_PATTERN.test(record.text)) return false;
      if (/^(AutoMod|\d{1,2}\.\d{1,2}\.\d{2,4})/i.test(record.text)) return false;
      return record.text.length >= 2 && record.text.length <= 5_000;
    });

    return candidates.sort((a, b) => {
      const distance = Math.abs(buttonY - a.bottom) - Math.abs(buttonY - b.bottom);
      return distance || b.text.length - a.text.length;
    })[0]?.text ?? "";
  }

  function stripChatPrefix(text, nickname) {
    let result = text.replace(TIME_PATTERN, "").trim();
    const escaped = nickname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`^${escaped}\\s*:?\\s*`, "i"), "");
    return normalize(result);
  }

  function parseChatRow(text, nickname) {
    const time = text.match(TIME_PATTERN)?.[1] ?? "";
    const withoutTime = text.replace(TIME_PATTERN, "").trim();
    const authorMatch = withoutTime.match(/^([a-z0-9_]{2,25})\s*:?\s+(.+)$/i);
    if (authorMatch) return { time, author: authorMatch[1], text: normalize(authorMatch[2]) };
    if (/^AutoMod\s*:/i.test(withoutTime)) {
      return { time, author: "AutoMod", text: normalize(withoutTime.replace(/^AutoMod\s*:\s*/i, "")) };
    }
    return { time, author: nickname || undefined, text: stripChatPrefix(text, nickname) };
  }

  function isoFromPanelDate(dateText, timeText) {
    const dateMatch = normalize(dateText).match(/^(\d{2})\.(\d{2})\.(\d{2,4})$/);
    const timeMatch = normalize(timeText).match(/^(\d{1,2}):(\d{2})$/);
    if (!dateMatch || !timeMatch) return undefined;
    const [, day, month, rawYear] = dateMatch;
    const year = Number(rawYear) < 100 ? 2000 + Number(rawYear) : Number(rawYear);
    const parsed = new Date(year, Number(month) - 1, Number(day), Number(timeMatch[1]), Number(timeMatch[2]));
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
  }

  function findAccessibleChat(document, nickname) {
    const container = document.querySelector('[aria-label="Сообщения в чате от пользователя"]');
    if (!container) return { chat: [] };

    let activeDate = "";
    let lastBan = null;
    const chat = [];
    const seen = new Set();
    const escapedNickname = nickname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const banPattern = new RegExp(`^(\\d{1,2}:\\d{2})\\s*[a-z0-9_]{2,25}\\s+банит\\s+${escapedNickname}$`, "i");

    for (const child of Array.from(container.children)) {
      const rawText = String(child.innerText || child.textContent || "").trim();
      if (!rawText) continue;
      const childFlagged = /AutoMod|удалено|задержано|заблокированн/i.test(rawText);
      const dateLine = normalize(rawText);
      if (/^\d{2}\.\d{2}\.\d{2,4}$/.test(dateLine)) {
        activeDate = dateLine;
        continue;
      }

      for (const rawLine of rawText.split(/\r?\n/)) {
        const line = normalize(rawLine);
        if (!line) continue;
        const banMatch = line.match(banPattern);
        if (banMatch && activeDate) {
          lastBan = {
            bannedAt: `${banMatch[1]} · ${activeDate}`,
            bannedAtIso: isoFromPanelDate(activeDate, banMatch[1]),
          };
        }
        if (!TIME_PATTERN.test(line) && !/^(AutoMod|[a-z0-9_]{2,25})\s*:/i.test(line) && !banMatch) continue;

        const parsedRow = parseChatRow(line, nickname);
        const key = `${parsedRow.time}|${parsedRow.author}|${parsedRow.text}`;
        if (!parsedRow.text || seen.has(key)) continue;
        seen.add(key);
        chat.push({
          ...parsedRow,
          flagged: childFlagged || undefined,
        });
        if (chat.length > MAX_CHAT_LINES) chat.shift();
      }
    }

    return { chat, ...(lastBan || {}) };
  }

  function findChat(document, records, nickname) {
    const tab = records
      .filter((record) => /^Журналы чата/i.test(record.text))
      .sort((a, b) => a.height - b.height)[0];
    if (!tab) return [];

    const decisionButtons = records.filter((record) => /^(Отклонить|Разбанить)(\s|$)/i.test(record.text));
    const bottom = decisionButtons.length > 0 ? Math.min(...decisionButtons.map((record) => record.y)) - 80 : document.defaultView.innerHeight;
    const rowCandidates = records.filter((record) => (
      record.y > tab.bottom
      && record.y < bottom
      && record.x > 250
      && record.height <= 85
      && (TIME_PATTERN.test(record.text) || /^AutoMod\s*:/i.test(record.text))
    ));

    const byRow = new Map();
    for (const record of rowCandidates) {
      const rowKey = Math.round(record.y / 4) * 4;
      const previous = byRow.get(rowKey);
      if (!previous || record.text.length > previous.text.length) byRow.set(rowKey, record);
    }

    const seen = new Set();
    return Array.from(byRow.values())
      .sort((a, b) => a.y - b.y)
      .flatMap((record) => {
        const parsedRow = parseChatRow(record.text, nickname);
        const key = `${parsedRow.time}|${parsedRow.author}|${parsedRow.text}`;
        if (!parsedRow.text || seen.has(key)) return [];
        seen.add(key);
        return [{
          ...parsedRow,
          flagged: /AutoMod|удалено|задержано|заблокированн/i.test(record.text) || undefined,
        }];
      })
      .slice(-MAX_CHAT_LINES);
  }

  function extractCase(document, location) {
    if (!/\/unban-requests/i.test(location.pathname)) return null;
    const fallback = parsePanelText(document.body?.innerText, location.href);
    const records = visibleRecords(document);
    const nickname = findNickname(document, records) || fallback.nickname;
    if (!nickname) return null;

    const detectedAppeal = findAppeal(document, records, nickname);
    const appeal = /Отклонить|Разбанить/i.test(detectedAppeal) ? fallback.appeal : detectedAppeal || fallback.appeal;
    const accessibleHistory = findAccessibleChat(document, nickname);
    const detectedChat = accessibleHistory.chat.length > 0 ? accessibleHistory.chat : findChat(document, records, nickname);
    const chat = detectedChat.length > 0 ? detectedChat : fallback.chat;
    const previousBans = findPreviousBans(records);
    const ban = fallback.bannedAt
      ? { bannedAt: fallback.bannedAt, bannedAtIso: fallback.bannedAtIso }
      : accessibleHistory.bannedAt
        ? { bannedAt: accessibleHistory.bannedAt, bannedAtIso: accessibleHistory.bannedAtIso }
        : parseBanDate(document);
    if (!appeal && chat.length === 0 && !ban.bannedAt) return null;

    return {
      version: 1,
      nickname,
      appeal,
      ...ban,
      previousBans,
      chat,
      importedAt: new Date().toISOString(),
      requestHint: fallback.requestHint,
    };
  }

  global.SudPanelExtractor = Object.freeze({
    extractCase,
    findAccessibleChat,
    findPreviousBans,
    normalize,
    parseBanDate,
    parseChatRow,
    parsePanelText,
    stripChatPrefix,
  });
})(globalThis);
