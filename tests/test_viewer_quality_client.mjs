/** 觀眾自選畫質的純函式：代號、縮小倍率、位元率上限與說明文字；不需要瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

const test = (name, body) => nodeTest(name, { timeout: 5000 }, body);
const source = await readFile(new URL("../static/js/viewer-quality.js", import.meta.url), "utf8");
const commonSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const {
  AUTO_QUALITY, QUALITY_CODES, QUALITY_LEVELS, REFERENCE_SHORT_EDGE, QUALITY_PREFERENCE_KEY,
  QUALITY_UNSUPPORTED_MESSAGE, isQuality, normalizeQuality, resolutionScale, qualityLimits, qualityLabel,
  loadQualityPreference, storeQualityPreference, qualityNoteText,
} = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const { videoBitrateForViewers, VIDEO_MAX_BITRATE_BPS } = await import(
  `data:text/javascript;base64,${Buffer.from(commonSource).toString("base64")}`
);

test("代號只有四種且與伺服器一致，未知值一律當作自動", () => {
  assert.deepEqual(QUALITY_CODES, ["auto", "high", "medium", "low"]);
  assert.equal(AUTO_QUALITY, "auto");
  for (const code of QUALITY_CODES) assert.equal(normalizeQuality(code), code);
  for (const value of ["ultra", "LOW", "", null, undefined, 3, "__proto__", "constructor", "toString"]) {
    assert.equal(isQuality(value), false, String(value));
    assert.equal(normalizeQuality(value), "auto", String(value));
  }
  assert.ok(Object.isFrozen(QUALITY_LEVELS) && Object.isFrozen(QUALITY_LEVELS.low));
  assert.deepEqual(QUALITY_CODES.map(qualityLabel), ["自動", "高", "中", "低"]);
});

test("以目前 720p 輸出為基準：高不縮、中 480p、低 360p，位元率 1.5 Mbps／800 kbps／400 kbps", () => {
  const size = { width: 1280, height: 720 };
  const autoBitrate = videoBitrateForViewers(1);
  assert.equal(autoBitrate, VIDEO_MAX_BITRATE_BPS);
  assert.deepEqual(qualityLimits("auto", { autoBitrate, size }), { maxBitrate: 2_500_000 });
  assert.deepEqual(qualityLimits("high", { autoBitrate, size }), { maxBitrate: 1_500_000 });
  assert.deepEqual(qualityLimits("medium", { autoBitrate, size }), { maxBitrate: 800_000, scaleResolutionDownBy: 1.5 });
  assert.deepEqual(qualityLimits("low", { autoBitrate, size }), { maxBitrate: 400_000, scaleResolutionDownBy: 2 });
  assert.equal(REFERENCE_SHORT_EDGE, 720);
  assert.equal(resolutionScale("low", null), 2, "讀不到尺寸時以 720p 估算");
  assert.equal(resolutionScale("medium", { width: 0, height: 720 }), 1.5);
});

test("以短邊計算：手機直拍、螢幕分享與較小的來源", () => {
  assert.equal(resolutionScale("low", { width: 720, height: 1280 }), 2, "直拍與橫拍相同");
  assert.equal(resolutionScale("medium", { width: 1920, height: 1080 }), 2.25, "1080p 螢幕分享縮到 480p");
  assert.equal(resolutionScale("high", { width: 2560, height: 1440 }), 1, "高永遠不縮");
  assert.equal(resolutionScale("medium", { width: 640, height: 480 }), 1, "來源已是 480p 時不再縮");
  assert.equal(resolutionScale("low", { width: 640, height: 480 }), 1.333);
  assert.equal(resolutionScale("low", { width: 320, height: 240 }), 1, "不放大");
  assert.deepEqual(qualityLimits("medium", { autoBitrate: 2_500_000, size: { width: 640, height: 480 } }),
    { maxBitrate: 800_000 }, "不需要縮小時不帶 scaleResolutionDownBy");
});

test("只能往下調：任何觀眾數與來源尺寸，位元率都不超過自動、縮小倍率都 ≥ 1", () => {
  const sizes = [null, { width: 1280, height: 720 }, { width: 720, height: 1280 }, { width: 1920, height: 1080 },
    { width: 640, height: 480 }, { width: 320, height: 180 }, { width: 3840, height: 2160 }];
  for (const count of [0, 1, 2, 3, 4, 6, 12, 50]) {
    const autoBitrate = videoBitrateForViewers(count);
    for (const size of sizes) {
      let previous = Infinity;
      for (const code of QUALITY_CODES) {
        const limits = qualityLimits(code, { autoBitrate, size });
        assert.ok(limits.maxBitrate <= autoBitrate, `${code}／${count} 人`);
        assert.ok(limits.maxBitrate <= previous, `${code} 不高於上一級`);
        previous = limits.maxBitrate;
        if ("scaleResolutionDownBy" in limits) assert.ok(limits.scaleResolutionDownBy > 1);
      }
    }
  }
  assert.deepEqual(qualityLimits("high", { autoBitrate: 500_000 }), { maxBitrate: 500_000 }, "觀眾多時高與自動相同");
  assert.deepEqual(qualityLimits("not-a-code", { autoBitrate: 1_000_000 }), { maxBitrate: 1_000_000 });
});

test("偏好存在這個瀏覽器；未知值或封鎖網站資料時當作自動", () => {
  const values = new Map();
  const storage = { getItem: (key) => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)) };
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const install = (value) => Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value });
  try {
    install(storage);
    assert.equal(loadQualityPreference(), "auto");
    storeQualityPreference("low");
    assert.equal(values.get(QUALITY_PREFERENCE_KEY), "low");
    assert.equal(loadQualityPreference(), "low");
    storeQualityPreference("__proto__");
    assert.equal(values.get(QUALITY_PREFERENCE_KEY), "auto", "只存合法代號");
    values.set(QUALITY_PREFERENCE_KEY, "ultra");
    assert.equal(loadQualityPreference(), "auto");
    install({ getItem() { throw new Error("test-only blocked"); }, setItem() { throw new Error("test-only blocked"); } });
    assert.equal(loadQualityPreference(), "auto");
    assert.doesNotThrow(() => storeQualityPreference("low"));
    install(undefined);
    assert.equal(loadQualityPreference(), "auto");
    assert.doesNotThrow(() => storeQualityPreference("low"));
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete globalThis.localStorage;
  }
});

test("說明文字依連線、送出、開播與主播回報顯示", () => {
  const base = { desired: "medium", accepted: "medium", sending: false, connected: true, live: true, paired: true, applied: null, notice: "" };
  assert.match(qualityNoteText({ ...base, desired: "auto", accepted: "auto" }), /^自動：與其他觀眾相同/);
  assert.equal(qualityNoteText({ ...base, connected: false }), "連線後套用「中」。");
  assert.equal(qualityNoteText({ ...base, sending: true }), "正在送出「中」…");
  assert.equal(qualityNoteText({ ...base, accepted: "auto" }), "正在送出「中」…");
  assert.equal(qualityNoteText({ ...base, live: false, paired: false }), "已記住「中」，開播後由主播端套用。");
  assert.equal(qualityNoteText({ ...base, paired: false }), "等待主播端套用「中」…", "直播中、影音連線建立中");
  assert.equal(qualityNoteText(base), "等待主播端套用「中」…");
  assert.equal(qualityNoteText({ ...base, applied: "low" }), "等待主播端套用「中」…", "回報的不是目前選擇時不算");
  assert.match(qualityNoteText({ ...base, applied: "medium" }), /^已套用「中」：主播只為你降低畫質，其他觀眾不受影響/);
  assert.match(qualityNoteText({ ...base, desired: "auto", accepted: "auto", notice: QUALITY_UNSUPPORTED_MESSAGE }),
    /^主播端的瀏覽器不支援調整畫質，已改回「自動」。自動：/);
  assert.match(qualityNoteText(null), /^自動：/);
});
