/** 延遲量測模式的影像 degradationPreference（docs/reports/latency-final-report.md 第 8 節）：量測模式開著時鏡頭保持解析度，
 * 關閉時回到原本的設定；位元率上限、起始位元率與其他模式都不變。假的鏡頭與主播頁，不開瀏覽器。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { LATENCY_MODE_KEY, LatencyModeHost, MEASURE_DEGRADATION_PREFERENCE, startBitrateFor } from "../static/js/latency-mode.js";
import { MEASURE_CAPTURE } from "../static/js/measure-mode.js";
import { DEGRADATION_PREFERENCE, SCREEN_DEGRADATION_PREFERENCE } from "../static/js/webrtc-common.js";

function storageFor(mode) {
  const data = new Map([[LATENCY_MODE_KEY, JSON.stringify({ mode, resolution: "auto", fps: "auto" })]]);
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)) };
}

// 直播中的主播頁：鏡頭支援 applyConstraints；記下 rebalance（重新套用每位觀眾的 sender 參數）的次數。
function liveHost(mode) {
  const control = new LatencyModeHost({ radios: [] }, { storage: storageFor(mode), send: async () => ({ ok: true }), setTimer: () => 1, clearTimer: () => {} });
  const calls = { rebalance: 0 };
  const camera = { applyConstraints: async () => {}, getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }) };
  control.attach({ live: () => "s1", camera: () => camera, sessions: () => [], rebalance: async () => { calls.rebalance += 1; }, captureChanged: () => {}, busy: () => false });
  return { control, calls };
}

test("量測模式開著時鏡頭改成保持解析度，關閉後回到保持影格率；兩次都立即重新套用", async () => {
  assert.equal(MEASURE_DEGRADATION_PREFERENCE, "maintain-resolution");
  assert.equal(DEGRADATION_PREFERENCE, "maintain-framerate", "量測模式以外的鏡頭設定不變");
  const { control, calls } = liveHost("low");
  assert.equal(control.degradation(DEGRADATION_PREFERENCE), DEGRADATION_PREFERENCE);
  await control.setMeasure(MEASURE_CAPTURE);
  assert.equal(control.degradation(DEGRADATION_PREFERENCE), "maintain-resolution");
  assert.equal(calls.rebalance, 1, "開啟時立即重新套用每位觀眾的 sender 參數，不必重新連線");
  await control.setMeasure(null);
  assert.equal(control.degradation(DEGRADATION_PREFERENCE), DEGRADATION_PREFERENCE);
  assert.equal(calls.rebalance, 2, "關閉時也立即套用");
});

test("一般、低延遲、超低延遲：量測模式關著時照原本的設定；分享螢幕一律保持解析度", async () => {
  for (const mode of ["normal", "low", "ultra"]) {
    const { control } = liveHost(mode);
    assert.equal(control.degradation(DEGRADATION_PREFERENCE), DEGRADATION_PREFERENCE, mode);
    assert.equal(control.degradation(SCREEN_DEGRADATION_PREFERENCE), SCREEN_DEGRADATION_PREFERENCE, mode);
    await control.setMeasure(MEASURE_CAPTURE);
    assert.equal(control.degradation(SCREEN_DEGRADATION_PREFERENCE), SCREEN_DEGRADATION_PREFERENCE, mode);
  }
});

test("量測模式不改位元率上限與起始位元率（6 Mbps 沒有採用）", async () => {
  for (const mode of ["normal", "low", "ultra"]) {
    const { control } = liveHost(mode);
    const counts = [1, 2, 3, 5];
    const before = counts.map((count) => control.bitrate(count));
    const start = counts.map((count) => startBitrateFor(control.choice, count, control.codec(count)));
    await control.setMeasure(MEASURE_CAPTURE);
    assert.deepEqual(counts.map((count) => control.bitrate(count)), before, mode);
    assert.deepEqual(counts.map((count) => startBitrateFor(control.choice, count, control.codec(count))), start, mode);
    if (mode !== "normal") assert.equal(control.bitrate(1), 4_000_000, `${mode}：1 位觀眾仍是 4 Mbps`);
  }
});

test("broadcast.js：每位觀眾的 sender 參數經 latency-mode 決定 degradationPreference，沒載入時照原本的設定", () => {
  const source = readFileSync(new URL("../static/js/broadcast.js", import.meta.url), "utf8");
  assert.match(source, /globalThis\.StreamTogetherLatencyMode\?\.degradation\?\.\(videoPreference\) \?\? videoPreference/);
  assert.match(source, /return \{ \.\.\.limits, degradationPreference \};/);
});
