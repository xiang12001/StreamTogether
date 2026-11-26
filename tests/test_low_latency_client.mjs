// 低延遲播放：觀看頁回覆 offer 前，把聲音的 msid 改成不屬於任何 stream，影像與聲音不強制對齊。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { withoutAudioSync } from "../static/js/webrtc-common.js";
import { LOW_LATENCY_KEY, LowLatencyPlayback, noteText, readPreference } from "../static/js/low-latency.js";

const OFFER = [
  "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1", "a=msid-semantic: WMS stream-a",
  "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:0", "a=msid:stream-a video-track", "a=rtpmap:96 VP8/90000",
  "a=ssrc:111 msid:stream-a video-track",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "a=msid:stream-a audio-track", "a=rtpmap:111 opus/48000/2",
  "a=ssrc:222 msid:stream-a audio-track", "",
].join("\r\n");

test("withoutAudioSync：只把聲音區段的 msid 改成「-」，影像照舊；重複套用不再變", () => {
  const offer = { type: "offer", sdp: OFFER };
  const result = withoutAudioSync(offer);
  assert.notEqual(result, offer, "回傳新的物件，不改原本的 offer");
  assert.equal(offer.sdp, OFFER);
  assert.equal(result.type, "offer");
  assert.match(result.sdp, /m=video[^]*a=msid:stream-a video-track[^]*a=ssrc:111 msid:stream-a video-track/);
  assert.match(result.sdp, /m=audio[^]*a=msid:- audio-track/);
  assert.match(result.sdp, /a=ssrc:222 msid:- audio-track/);
  assert.doesNotMatch(result.sdp, /msid:stream-a audio-track/);
  assert.equal(result.sdp.split("\r\n").length, OFFER.split("\r\n").length, "行數不變");
  assert.equal(withoutAudioSync(result), result, "已經改過就回傳同一個物件");
});

test("withoutAudioSync：沒有聲音、沒有 SDP 或格式不明時原樣回傳", () => {
  const videoOnly = { type: "offer", sdp: OFFER.split("m=audio")[0] };
  assert.equal(withoutAudioSync(videoOnly), videoOnly);
  const fake = { type: "offer", sdp: "offer-sdp" };
  assert.equal(withoutAudioSync(fake), fake);
  assert.equal(withoutAudioSync(null), null);
  const odd = { type: "offer" };
  assert.equal(withoutAudioSync(odd), odd);
  const lf = { type: "offer", sdp: OFFER.replaceAll("\r\n", "\n") };
  assert.match(withoutAudioSync(lf).sdp, /a=msid:- audio-track/, "只有 \\n 換行也能處理");
});

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, value), data };
}

function elements() {
  const listeners = {};
  return {
    toggle: { checked: true, addEventListener: (name, callback) => { listeners[name] = callback; } },
    note: { textContent: "" },
    retry: { disabled: false, clicks: 0, click() { this.clicks += 1; } },
    fire: (name) => listeners[name](),
  };
}

test("偏好：預設開啟；存成 0 才關閉；讀不到儲存空間時也是開啟", () => {
  assert.equal(readPreference(memoryStorage()), true);
  assert.equal(readPreference(memoryStorage({ [LOW_LATENCY_KEY]: "0" })), false);
  assert.equal(readPreference({ getItem() { throw new Error("blocked"); } }), true);
  assert.equal(readPreference(undefined), true);
});

test("頁面：開啟時回覆的 offer 不對齊影音；切換時記住並重新連線一次，直播外不重連", () => {
  const el = elements();
  const storage = memoryStorage();
  const playback = new LowLatencyPlayback(el, { storage });
  const offer = { type: "offer", sdp: OFFER };
  assert.equal(el.toggle.checked, true);
  assert.equal(el.note.textContent, noteText(true));
  assert.match(playback.offer(offer).sdp, /a=msid:- audio-track/);

  el.toggle.checked = false;
  el.fire("change");
  assert.equal(storage.data.get(LOW_LATENCY_KEY), "0");
  assert.equal(el.retry.clicks, 1, "直播中切換時重新連線，新的設定才會套用");
  assert.equal(playback.offer(offer), offer, "關閉時用原本的 offer");
  assert.equal(el.note.textContent, noteText(false));

  el.retry.disabled = true;
  el.toggle.checked = true;
  el.fire("change");
  assert.equal(el.retry.clicks, 1, "沒有直播時不重連");
  assert.equal(storage.data.get(LOW_LATENCY_KEY), "1");

  const restored = new LowLatencyPlayback(elements(), { storage: memoryStorage({ [LOW_LATENCY_KEY]: "0" }) });
  assert.equal(restored.enabled, false);
  assert.equal(restored.el.toggle.checked, false, "下次開頁沿用上次的選擇");
});

test("觀看頁：low-latency.js 在 watch.js 之前載入、勾選預設開啟；watch.js 只經掛勾使用", () => {
  const page = readFileSync(new URL("../templates/watch.html", import.meta.url), "utf8");
  const at = page.indexOf("js/low-latency.js");
  assert.ok(at > 0 && at < page.indexOf("js/watch.js"));
  assert.match(page, /<input id="low-latency" type="checkbox" checked/);
  const watch = readFileSync(new URL("../static/js/watch.js", import.meta.url), "utf8");
  assert.match(watch, /StreamTogetherLowLatency\?\.offer\?\.\(data\.description\) \?\? data\.description/);
  assert.doesNotMatch(watch, /getElementById\("low-latency/);
  assert.doesNotMatch(watch, /from "\.\/low-latency\.js"/, "watch.js 不 import 新檔案");
});
