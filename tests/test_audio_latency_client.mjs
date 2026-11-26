// 聲音延遲：演出模式的 10 ms Opus 封包、延遲測試的測試音與偵測、聲音路徑的掛勾。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PERFORMANCE_PTIME_MS, PerformanceMode, withAudioPtime } from "../static/js/performance.js";
import { LatencyListener, LatencyTone, audioResults, formatAudioSummary, summarizeAudio } from "../static/js/latency-audio.js";

const ANSWER = [
  "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:0", "a=rtpmap:96 VP8/90000",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1", "",
].join("\r\n");

test("ptime：只在聲音區段的 Opus 後面加 a=ptime；已有的換掉；沒有 Opus 或格式不明時原樣回傳", () => {
  const answer = { type: "answer", sdp: ANSWER };
  const result = withAudioPtime(answer, 10);
  assert.notEqual(result, answer);
  assert.match(result.sdp, /a=rtpmap:111 opus\/48000\/2\r\na=ptime:10\r\na=fmtp:111/);
  assert.doesNotMatch(result.sdp.split("m=audio")[0], /ptime/, "影像不動");
  assert.equal(withAudioPtime(result, 10), result, "已經是 10 ms 就回傳同一個物件");
  const twenty = withAudioPtime(result, 20);
  assert.equal((twenty.sdp.match(/a=ptime:/g) || []).length, 1, "換掉舊的，不重複");
  assert.match(twenty.sdp, /a=ptime:20/);
  for (const value of [{ type: "answer", sdp: ANSWER.replace("opus/48000/2", "PCMU/8000") }, { type: "answer", sdp: "answer-sdp" }, null]) {
    assert.equal(withAudioPtime(value, 10), value);
  }
});

test("演出模式：套用觀眾的 answer 前改成 10 ms 一包；一般模式不動", () => {
  const mode = new PerformanceMode({});
  const answer = { type: "answer", sdp: ANSWER };
  assert.equal(mode.answer(answer), answer, "一般模式");
  mode.performance = true;
  assert.match(mode.answer(answer).sdp, new RegExp(`a=ptime:${PERFORMANCE_PTIME_MS}`));
  assert.equal(PERFORMANCE_PTIME_MS, 10);
});

function fakeMixer() {
  const loaded = [];
  const connections = [];
  const destination = { name: "mix-destination" };
  const context = { audioWorklet: { addModule: async (url) => { loaded.push(url); } } };
  return { mixer: { context, destination }, loaded, connections };
}

test("測試音：開始時接進混音器並提示；每聲回報真正開始的時間；結束時拿掉並清掉提示", async () => {
  const f = fakeMixer();
  const ports = [];
  globalThis.AudioWorkletNode = class {
    constructor(context, name) {
      this.name = name;
      this.port = { onmessage: null, posted: [], postMessage(value) { this.posted.push(value); } };
      ports.push(this.port);
      this.disconnected = false;
    }
    connect(target) { f.connections.push(target); return target; }
    disconnect() { this.disconnected = true; }
  };
  try {
    const note = { textContent: "", hidden: true };
    const tone = new LatencyTone({ note }, { workletUrl: "/static/js/latency-audio-worklet.js" });
    let ensured = 0;
    tone.attach({ ensureMixer: () => { ensured += 1; return f.mixer; } });
    assert.equal(await tone.start(), true);
    assert.equal(tone.active, true);
    assert.equal(ensured, 1, "測試期間經混音器送出");
    assert.deepEqual(f.loaded, ["/static/js/latency-audio-worklet.js"]);
    assert.deepEqual(f.connections, [f.mixer.destination]);
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /測試音/);

    const beeping = tone.beep();
    assert.deepEqual(ports[0].posted, ["beep"]);
    const epoch = globalThis.performance.timeOrigin + 1234.5;
    ports[0].onmessage({ data: { started: epoch } });
    assert.ok(Math.abs((await beeping) - 1234.5) < 1e-6, "換成本機 performance.now() 時間");

    tone.stop();
    assert.equal(tone.active, false);
    assert.equal(note.hidden, true);
    assert.equal(await tone.beep(), null, "停止後不送");
    await tone.start();
    assert.equal(f.loaded.length, 1, "同一個混音器只載入一次");
    tone.stop();
  } finally {
    delete globalThis.AudioWorkletNode;
  }
});

test("測試音：瀏覽器不支援 AudioWorklet 時說明並只量畫面", async () => {
  const note = { textContent: "", hidden: true };
  const tone = new LatencyTone({ note });
  tone.attach({ ensureMixer: () => ({ context: {}, destination: {} }) });
  assert.equal(await tone.start(), false);
  assert.match(note.textContent, /只量畫面延遲/);
  assert.equal(await tone.beep(), null);
});

test("聲音延遲：每個編號取送出後第一次偵測到的時間；換算伺服器時間；沒偵測到或沒校正時說明", () => {
  const clock = { offset: 1000, errorMs: 1 };
  const marks = new Map([[1, 2000], [2, 3000], [3, 4000]]);
  // 本機時間：送出在 1000、2000、3000；偵測到 1060、2072（第三聲沒偵測到），另有一個早於送出很多的雜訊。
  const results = audioResults(marks, [500, 1060, 2072], clock);
  assert.deepEqual(results.map((item) => [item.seq, item.status, Math.round(item.latencyMs ?? -1)]),
    [[1, "measured", 60], [2, "measured", 72], [3, "missing", -1]]);
  const summary = summarizeAudio(results);
  assert.deepEqual([summary.count, summary.samples, Math.round(summary.averageMs)], [2, 3, 66]);
  assert.match(formatAudioSummary(summary, { count: 3, averageMs: 50 }), /平均 66 ms（最小 60、最大 72；成功 2／3 次），聲音比畫面晚 16 ms/);
  assert.match(formatAudioSummary(summary, { count: 3, averageMs: 80 }), /聲音比畫面早 14 ms/);
  assert.match(formatAudioSummary({ count: 0, samples: 0 }), /沒有送出測試音/);
  assert.match(formatAudioSummary({ count: 0, samples: 3 }), /沒有偵測到測試音/);
  assert.match(formatAudioSummary({ count: 0, samples: 0 }, null, { needsGesture: true }), /點一下頁面/);
  assert.deepEqual(audioResults(marks, [1060], null).map((item) => item.status), ["no-clock", "no-clock", "no-clock"]);
});

test("觀看頁：沒有聲音軌時說明不支援；收到標記與校正後顯示結果", async () => {
  const summary = { textContent: "", hidden: true };
  const listener = new LatencyListener({ summary });
  assert.equal(await listener.start({ video: { srcObject: null } }), false);
  assert.match(summary.textContent, /無法偵測/);
  listener.reset();
  listener.unsupported = false;
  listener.setClock({ offset: 0, errorMs: 1 });
  listener.mark({ seq: 1, audio_sent_at: 100 });
  listener.mark({ seq: 1, audio_sent_at: 999 });
  listener.mark({ seq: "2", audio_sent_at: 100 });
  listener.detections.push(170);
  listener.videoSummary = { count: 1, averageMs: 50 };
  listener.render();
  assert.match(summary.textContent, /平均 70 ms.*成功 1／1 次.*聲音比畫面晚 20 ms/);
});

test("主播頁與觀看頁：只經掛勾使用；不需要混音時直接送麥克風；延遲測試送 audio_sent_at", () => {
  const broadcast = readFileSync(new URL("../static/js/broadcast.js", import.meta.url), "utf8");
  assert.match(broadcast, /function mixerNeeded\(\)/);
  assert.match(broadcast, /mixer\.playing \|\| musicBusy \|\| sliderValue\(micVolume, DEFAULT_MIC_VOLUME\) !== DEFAULT_MIC_VOLUME/);
  assert.match(broadcast, /StreamTogetherLatencyTone\?\.active/);
  assert.match(broadcast, /audio_sent_at: at \+ run\.clock\.offset/);
  assert.match(broadcast, /StreamTogetherPerformance\?\.answer\?\.\(data\.description\) \?\? data\.description/);
  assert.doesNotMatch(broadcast, /getElementById\("latency-tone-note"\)/);
  const watch = readFileSync(new URL("../static/js/watch.js", import.meta.url), "utf8");
  for (const hook of ["start?.({ video })", "setClock?.(clock)", "mark?.(data)", "finish?.(run.results.summary())"]) {
    assert.ok(watch.includes(`StreamTogetherLatencyAudio?.${hook}`), hook);
  }
  for (const [page, script, id] of [["broadcast", "broadcast.js", "latency-tone-note"], ["watch", "watch.js", "latency-audio-summary"]]) {
    const html = readFileSync(new URL(`../templates/${page}.html`, import.meta.url), "utf8");
    assert.ok(html.indexOf("js/latency-audio.js") < html.indexOf(`js/${script}`), `${page}：先載入 latency-audio.js`);
    assert.match(html, new RegExp(`id="${id}"[^>]*hidden`));
  }
});
