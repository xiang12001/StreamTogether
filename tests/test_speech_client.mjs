/** 斗內語音測試：使用假的 speechSynthesis，不實際發出聲音。 */
import assert from "node:assert/strict";
import test from "node:test";

import { GiftSpeaker, MAX_SPEECH_QUEUE, SPEECH_LANG, SPEECH_TIMEOUT_MS, giftSpeechText } from "../static/js/speech.js";

// 每個測試檔各自一個 Node 程序；以假計時器取代真的 30 秒逾時，測試結束不留待執行的計時器。
const timers = new Map();
let timerId = 0;
globalThis.setTimeout = (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; };
globalThis.clearTimeout = (id) => { timers.delete(id); };

class FakeUtterance {
  constructor(text) {
    this.text = text;
    this.lang = "";
    this.voice = null;
    this.onend = null;
    this.onerror = null;
  }
}

// 假的語音合成：記錄 speak／cancel，測試以 finish／fail 模擬念完或被瀏覽器擋下。
function fakeSynth({ voices = [] } = {}) {
  return {
    spoken: [], cancelCount: 0, voices,
    speak(utterance) { this.spoken.push(utterance); },
    cancel() { this.cancelCount += 1; },
    getVoices() { return this.voices; },
    finish() { this.spoken.at(-1).onend?.({}); },
    fail(error) { this.spoken.at(-1).onerror?.({ error }); },
  };
}

function makeSpeaker({ active = true, ...options } = {}) {
  const synth = fakeSynth(options);
  const state = { hasBeenActive: active };
  const blocked = [];
  const speaker = new GiftSpeaker({
    synth, Utterance: FakeUtterance, activation: () => state, onBlockedChange: (value) => blocked.push(value), ...options,
  });
  return { speaker, synth, state, blocked };
}

const gift = (sender, name = "火箭", message = null) => ({ sender, gift: { name, emoji: "🚀", price: 200 }, message });

test("念出「某某送了某禮物，新台幣 N 元：留言」；沒有留言時只念送禮與金額；價格不是正整數時不念金額", () => {
  assert.equal(giftSpeechText(gift("小明", "火箭", "加油加油")), "小明送了火箭，新台幣 200 元：加油加油");
  assert.equal(giftSpeechText(gift("小明", "玫瑰")), "小明送了玫瑰，新台幣 200 元");
  assert.equal(giftSpeechText(gift("小明", "玫瑰", "   ")), "小明送了玫瑰，新台幣 200 元");
  assert.equal(giftSpeechText(gift("小明", "玫瑰", 123)), "小明送了玫瑰，新台幣 200 元");
  const priced = (price) => ({ sender: "小明", gift: { name: "皇冠", emoji: "👑", price } });
  assert.equal(giftSpeechText(priced(1000)), "小明送了皇冠，新台幣 1000 元", "語音不加千分位");
  for (const price of [undefined, null, 0, -5, 1.5, "500"]) assert.equal(giftSpeechText(priced(price)), "小明送了皇冠", String(price));
  for (const data of [null, {}, { sender: "甲" }, { sender: 1, gift: { name: "火箭" } }, gift(" ", "火箭")]) {
    assert.equal(giftSpeechText(data), "");
  }
});

test("使用 zh-TW 並優先選 zh-TW 語音，一次念一則，念完才念下一則", () => {
  const voices = [{ lang: "en-US", name: "English" }, { lang: "zh-CN", name: "簡體" }, { lang: "zh_TW", name: "臺灣" }];
  const { speaker, synth } = makeSpeaker({ voices });
  assert.equal(speaker.supported, true);
  assert.equal(speaker.say(gift("甲", "火箭", "第一則")), true);
  assert.equal(speaker.say(gift("乙", "玫瑰")), true);
  assert.equal(synth.spoken.length, 1);
  assert.equal(synth.spoken[0].text, "甲送了火箭，新台幣 200 元：第一則");
  assert.equal(synth.spoken[0].lang, SPEECH_LANG);
  assert.equal(synth.spoken[0].voice.name, "臺灣");
  synth.finish();
  assert.deepEqual(synth.spoken.map((item) => item.text), ["甲送了火箭，新台幣 200 元：第一則", "乙送了玫瑰，新台幣 200 元"]);
  // 一般錯誤（例如乙被其他語音中斷）略過這則，接著念下一則，不顯示啟用提示。
  speaker.say(gift("丙"));
  assert.equal(synth.spoken.length, 2);
  synth.fail("interrupted");
  assert.equal(synth.spoken.length, 3);
  assert.equal(synth.spoken.at(-1).text, "丙送了火箭，新台幣 200 元");
  assert.equal(speaker.blocked, false);
});

test("關閉或不支援語音時不動作；關閉時停止並清空", () => {
  const { speaker, synth } = makeSpeaker({ enabled: false });
  assert.equal(speaker.say(gift("甲")), false);
  assert.equal(synth.spoken.length, 0);
  speaker.setEnabled(true);
  speaker.say(gift("甲"));
  speaker.say(gift("乙"));
  speaker.setEnabled(false);
  assert.equal(synth.cancelCount, 1);
  assert.equal(speaker.queue.length, 0);
  synth.finish();
  assert.equal(synth.spoken.length, 1, "關閉後不再念佇列中的下一則");
  const unsupported = new GiftSpeaker({ synth: undefined, Utterance: undefined });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.say(gift("甲")), false);
  unsupported.clear();
});

test("頁面還沒被點過時先顯示提示並保留佇列，點一下後依序念出", () => {
  const { speaker, synth, state, blocked } = makeSpeaker({ active: false });
  speaker.say(gift("甲", "火箭", "先到"));
  speaker.say(gift("乙", "玫瑰"));
  assert.equal(synth.spoken.length, 0);
  assert.equal(speaker.blocked, true);
  assert.deepEqual(blocked, [true]);
  state.hasBeenActive = true;
  speaker.unlock();
  assert.equal(speaker.blocked, false);
  assert.deepEqual(blocked, [true, false]);
  assert.equal(synth.spoken[0].text, "甲送了火箭，新台幣 200 元：先到");
  synth.finish();
  assert.equal(synth.spoken[1].text, "乙送了玫瑰，新台幣 200 元");
  // 沒被擋時 unlock 不動作。
  speaker.unlock();
  assert.deepEqual(blocked, [true, false]);
});

test("瀏覽器回報 not-allowed 時改為被擋狀態，這則放回佇列最前面", () => {
  // 沒有 userActivation API 的瀏覽器只能從 not-allowed 錯誤得知被擋。
  const { speaker, synth, blocked } = makeSpeaker({ activation: () => undefined });
  speaker.say(gift("甲", "火箭", "被擋"));
  speaker.say(gift("乙"));
  synth.fail("not-allowed");
  assert.equal(speaker.blocked, true);
  assert.deepEqual(blocked, [true]);
  assert.deepEqual(speaker.queue, ["甲送了火箭，新台幣 200 元：被擋", "乙送了火箭，新台幣 200 元"]);
  speaker.unlock();
  assert.equal(synth.spoken.at(-1).text, "甲送了火箭，新台幣 200 元：被擋");
});

test("佇列最多 10 則，太多時丟掉最舊的；clear 取消語音並解除提示", () => {
  assert.equal(MAX_SPEECH_QUEUE, 10);
  const { speaker, synth, blocked } = makeSpeaker({ active: false });
  for (let index = 0; index < MAX_SPEECH_QUEUE + 3; index += 1) speaker.say(gift(`觀眾${index}`));
  assert.equal(speaker.queue.length, MAX_SPEECH_QUEUE);
  assert.equal(speaker.queue[0], "觀眾3送了火箭，新台幣 200 元");
  speaker.clear();
  assert.equal(speaker.queue.length, 0);
  assert.equal(synth.cancelCount, 1);
  assert.equal(speaker.blocked, false);
  assert.deepEqual(blocked, [true, false]);
});

test("瀏覽器沒有回報念完時，30 秒後取消這則並接著念下一則；正常念完或 clear 會清掉計時器", () => {
  timers.clear();
  const { speaker, synth } = makeSpeaker();
  speaker.say(gift("甲", "火箭", "卡住"));
  speaker.say(gift("乙"));
  assert.equal(timers.size, 1);
  const [[id, watchdog]] = timers;
  assert.equal(watchdog.delay, SPEECH_TIMEOUT_MS);
  timers.delete(id);
  watchdog.callback();
  assert.equal(synth.cancelCount, 1);
  assert.equal(synth.spoken.at(-1).text, "乙送了火箭，新台幣 200 元");
  // 被取消的那則之後才回報 canceled，不影響目前這則。
  synth.spoken[0].onerror?.({ error: "canceled" });
  assert.equal(speaker.current, synth.spoken[1]);
  assert.equal(timers.size, 1);
  synth.finish();
  assert.equal(timers.size, 0, "念完清掉計時器");
  speaker.say(gift("丙"));
  speaker.clear();
  assert.equal(timers.size, 0, "clear 清掉計時器");
});

test("speak 丟出例外時不卡住，下一則仍可念", () => {
  const { speaker, synth } = makeSpeaker();
  let throwing = true;
  const original = synth.speak.bind(synth);
  synth.speak = (utterance) => { if (throwing) throw new Error("test-only speak failure"); original(utterance); };
  speaker.say(gift("甲"));
  assert.equal(speaker.current, null);
  throwing = false;
  speaker.say(gift("乙"));
  assert.equal(synth.spoken.at(-1).text, "乙送了火箭，新台幣 200 元");
});
