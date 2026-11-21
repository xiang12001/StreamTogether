/** 主題控制器：使用隔離 VM 與假 DOM，不操作瀏覽器、帳號或實際儲存。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../static/js/platform.js", import.meta.url), "utf8");

function harness({ stored = null, dark = true, blocked = false, legacy = false, mainId = "watch-page" } = {}) {
  const events = {}, systemEvents = {}, buttonEvents = {}, attributes = {}, writes = [];
  const root = { dataset: {} };
  const main = {
    id: mainId,
    hasAttribute: () => false,
    setAttribute: (name, value) => { attributes[`main-${name}`] = value; },
  };
  const button = {
    hidden: true,
    textContent: "",
    setAttribute: (name, value) => { attributes[name] = value; },
    addEventListener: (name, handler) => { buttonEvents[name] = handler; },
  };
  const skip = { setAttribute: (name, value) => { attributes[`skip-${name}`] = value; } };
  const system = { matches: dark };
  if (legacy) system.addListener = (handler) => { systemEvents.change = handler; };
  else system.addEventListener = (name, handler) => { systemEvents[name] = handler; };
  const localStorage = {
    getItem() { if (blocked) throw new Error("test storage disabled"); return stored; },
    setItem(name, value) { if (blocked) throw new Error("test storage disabled"); writes.push([name, value]); },
  };
  const window = {
    localStorage,
    matchMedia: () => system,
    addEventListener: (name, handler) => { events[name] = handler; },
  };
  const document = {
    documentElement: root,
    getElementById: (id) => id === "theme-toggle" ? button : id === "skip-navigation" ? skip : null,
    querySelector: () => main,
  };
  runInNewContext(source, { window, document });
  return { root, button, attributes, writes, events, buttonEvents, system, systemEvents, main };
}

test("主題依系統初始化，切換更新可存取名稱並保存合法值", () => {
  const page = harness();
  assert.equal(page.root.dataset.theme, "dark");
  assert.equal(page.button.hidden, false);
  assert.equal(page.attributes["aria-pressed"], "true");
  assert.equal(page.attributes["aria-label"], "切換為淺色模式");
  assert.equal(page.attributes["skip-href"], "#watch-page");
  page.buttonEvents.click();
  assert.equal(page.root.dataset.theme, "light");
  assert.equal(page.attributes["aria-pressed"], "false");
  assert.equal(page.attributes["aria-label"], "切換為深色模式");
  assert.deepEqual(page.writes, [["streamtogether.theme", "light"]]);
});

test("已保存的使用者選擇優先於系統主題變更", () => {
  const page = harness({ stored: "dark", dark: false });
  assert.equal(page.root.dataset.theme, "dark");
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});

test("非法儲存字串不寫入 DOM，未指定偏好時追蹤系統主題", () => {
  const page = harness({ stored: '<img src=x onerror="alert(1)">', dark: false });
  assert.equal(page.root.dataset.theme, "light");
  assert.equal(page.button.textContent, "☾ 深色");
  page.system.matches = true;
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});

test("儲存被停用或拋出例外仍能在本頁切換", () => {
  const page = harness({ blocked: true });
  page.buttonEvents.click();
  assert.equal(page.root.dataset.theme, "light");
  assert.deepEqual(page.writes, []);
});

test("只同步主題儲存鍵；跨分頁清除或非法值恢復系統主題", () => {
  const page = harness();
  page.events.storage({ key: "unrelated", newValue: "light" });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "light" });
  assert.equal(page.root.dataset.theme, "light");
  page.events.storage({ key: "streamtogether.theme", newValue: null });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "invalid" });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "light" });
  page.events.storage({ key: null, newValue: null });
  assert.equal(page.root.dataset.theme, "dark");
});

test("舊 Safari 使用 addListener，略過導覽保留播放器 id 或建立可聚焦主內容", () => {
  const page = harness({ legacy: true, dark: false, mainId: "" });
  assert.equal(page.main.id, "main-content");
  assert.equal(page.attributes["skip-href"], "#main-content");
  assert.equal(page.attributes["main-tabindex"], "-1");
  page.system.matches = true;
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});
