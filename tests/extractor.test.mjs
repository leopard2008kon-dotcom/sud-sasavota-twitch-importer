import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../extractor.js", import.meta.url), "utf8");
const sandbox = { globalThis: {}, URL };
vm.runInNewContext(source, sandbox, { filename: "extractor.js" });
const extractor = sandbox.globalThis.SudPanelExtractor;

test("parses the ban timestamp shown by Twitch", () => {
  const result = extractor.parseBanDate({
    body: { innerText: "Забанен\n14:13 • 28.07.26\nБаны\n2" },
  });

  assert.equal(result.bannedAt, "14:13 · 28.07.26");
  assert.match(result.bannedAtIso, /^2026-07-28T/);
});

test("reads the previous-ban count only from Twitch's visible summary row", () => {
  const records = [
    { text: "Забанен", x: 710, y: 90, bottom: 110, width: 70, height: 20 },
    { text: "Баны", x: 1_250, y: 90, bottom: 110, width: 55, height: 20 },
    { text: "3", x: 1_255, y: 118, bottom: 138, width: 12, height: 20 },
    { text: "Отстранения", x: 1_490, y: 90, bottom: 110, width: 110, height: 20 },
    { text: "Журналы чата (17)", x: 325, y: 170, bottom: 190, width: 160, height: 20 },
    { text: "Баны", x: 325, y: 250, bottom: 270, width: 55, height: 20 },
    { text: "9999", x: 325, y: 278, bottom: 298, width: 40, height: 20 },
  ];
  assert.equal(extractor.findPreviousBans(records), 3);
  assert.equal(extractor.findPreviousBans(records.slice(4)), undefined);
});

test("removes the Twitch timestamp and nickname from a chat row", () => {
  assert.equal(
    extractor.stripChatPrefix("03:44 kostasmostas: сообщение из чата", "kostasmostas"),
    "сообщение из чата",
  );
});

test("keeps the real author of a moderation log row", () => {
  assert.deepEqual(
    JSON.parse(JSON.stringify(extractor.parseChatRow("14:13 satropik банит kostasmostas", "kostasmostas"))),
    { time: "14:13", author: "satropik", text: "банит kostasmostas" },
  );
});

test("keeps the extension scoped to unban requests", () => {
  const result = extractor.extractCase(
    {},
    { pathname: "/moderator/channel/home", href: "https://www.twitch.tv/moderator/channel/home" },
  );
  assert.equal(result, null);
});

test("parses a rendered Twitch moderation panel text", () => {
  const result = extractor.parsePanelText(`
kostasmostas
Учетная запись создана 12 часов назад
Забанен
14:13 • 28.07.26
Журналы чата (2)
03:44 kostasmostas: первое сообщение
14:08 kostasmostas: второе сообщение (Удалено: satropik)
я не знал что это запретка
Отклонить
Разбанить
`, "https://www.twitch.tv/popout/moderator/satropik/unban-requests?id=11");

  assert.equal(result.nickname, "kostasmostas");
  assert.equal(result.appeal, "я не знал что это запретка");
  assert.equal(result.bannedAt, "14:13 · 28.07.26");
  assert.equal(result.requestHint, "11");
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.chat)),
    [
      { time: "03:44", author: "kostasmostas", text: "первое сообщение" },
      { time: "14:08", author: "kostasmostas", text: "второе сообщение (Удалено: satropik)", flagged: true },
    ],
  );
});

test("keeps only the latest 30 visible Twitch chat messages", () => {
  const rows = Array.from({ length: 35 }, (_, index) => (
    `${String(index).padStart(2, "0")}:00 kostasmostas: message-${index}`
  )).join("\n");
  const result = extractor.parsePanelText(`
kostasmostas
Учетная запись создана сегодня
Журналы чата (35)
${rows}
appeal
Отклонить
Разбанить
  `, "https://www.twitch.tv/popout/moderator/satropik/unban-requests?id=11");

  assert.equal(result.chat.length, 30);
  assert.equal(result.chat[0].text, "message-5");
  assert.equal(result.chat[29].text, "message-34");
});

test("preserves repeated identical Twitch messages as distinct chat rows", () => {
  const container = {
    children: [
      { innerText: "13:44 ongodlevell: same message" },
      { innerText: "13:44 ongodlevell: same message" },
    ],
  };
  const result = extractor.findAccessibleChat(
    { querySelector: () => container },
    "ongodlevell",
  );

  assert.equal(result.chat.length, 2);
  assert.equal(result.chat[0].text, "same message");
  assert.equal(result.chat[1].text, "same message");
});

test("reads the current Twitch chat container and infers the ban moment", () => {
  const container = {
    children: [
      { innerText: "28.07.2026" },
      { innerText: "AutoMod: Сообщение задержано\nongodlevell: запрещённая фраза" },
      { innerText: "17:30ongodlevell: сообщение(Удалено: satropik)" },
      { innerText: "18:18satropik банит ongodlevell" },
    ],
  };
  const result = extractor.findAccessibleChat(
    { querySelector: (selector) => selector.includes("Сообщения в чате") ? container : null },
    "ongodlevell",
  );

  assert.equal(result.bannedAt, "18:18 · 28.07.2026");
  assert.match(result.bannedAtIso, /^2026-07-28T/);
  assert.equal(result.chat.length, 4);
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.chat[2])),
    { time: "17:30", author: "ongodlevell", text: "сообщение(Удалено: satropik)", flagged: true },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.chat[3])),
    { time: "18:18", author: "satropik", text: "банит ongodlevell" },
  );
});

test("keeps the latest 30 rows on Twitch's primary accessible chat path", () => {
  const messages = Array.from({ length: 34 }, (_, index) => ({
    innerText: `${String(index % 24).padStart(2, "0")}:${String(index).padStart(2, "0")} ongodlevell: message-${index}${index === 33 ? " (Удалено: satropik)" : ""}`,
  }));
  const container = {
    children: [
      { innerText: "03.08.2026" },
      ...messages,
      { innerText: "18:18 satropik банит ongodlevell" },
    ],
  };
  const result = extractor.findAccessibleChat(
    { querySelector: (selector) => selector.includes("Сообщения в чате") ? container : null },
    "ongodlevell",
  );

  assert.equal(result.chat.length, 30);
  assert.equal(result.chat[0].text, "message-5");
  assert.equal(result.chat[28].flagged, true);
  assert.equal(result.chat[29].text, "банит ongodlevell");
  assert.equal(result.bannedAt, "18:18 · 03.08.2026");
});
