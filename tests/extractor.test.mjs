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
