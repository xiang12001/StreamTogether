/** 音樂視覺化與背景音樂自動避讓（#63），主播後台。
 *
 * - 頻譜：開啟時在送出畫面的底部畫 32 條跟著聲音跳動的長條（畫進 canvas，觀眾看得到）。分析的是送給觀眾的混音
 *   （麥克風、背景音樂、分頁聲音、連麥來賓），由 AudioMixer.analyser() 提供；需要時才建立混音器。
 * - 自動避讓：主播講話（麥克風音量超過門檻約 0.06 秒）時背景音樂降到 30%，安靜約 0.7 秒後恢復；只在音樂播放中動作。
 *   預設開啟；演出模式開啟時預設關閉（唱歌時不能把伴奏壓小）。主播手動勾選後以手動為準。
 * - broadcast.js 只經 globalThis.StreamTogetherMusic 使用：attach（混音器、送出畫面）、visualizer()（給 FilterPipeline 的
 *   繪製函式或 null）與 sync()（每次更新畫面時呼叫）；沒載入時行為與原本相同。
 */

export const BAR_COUNT = 32;
export const DUCK_ON_LEVEL = 0.05;
export const DUCK_OFF_LEVEL = 0.03;
export const DUCK_ATTACK_MS = 60;
export const DUCK_RELEASE_MS = 700;
export const DUCK_INTERVAL_MS = 50;

/** 在畫面底部畫頻譜：高度約畫面的 18%，左右與底部留一點邊；bins 是 0～255 的頻率資料。 */
export function drawSpectrum(context, width, height, bins, bars = BAR_COUNT) {
  const area = Math.round(height * 0.18);
  const margin = Math.max(2, Math.round(height * 0.012));
  const gap = Math.max(1, Math.round((width / bars) * 0.25));
  const barWidth = Math.max(1, (width - gap * (bars + 1)) / bars);
  // 高頻幾乎沒有內容，只用前 3/4 的頻率。
  const usable = Math.max(bars, Math.floor(bins.length * 0.75));
  const step = usable / bars;
  context.fillStyle = "rgba(183, 156, 255, 0.85)";
  for (let index = 0; index < bars; index += 1) {
    let sum = 0;
    let count = 0;
    for (let bin = Math.floor(index * step); bin < Math.floor((index + 1) * step) && bin < bins.length; bin += 1) {
      sum += bins[bin];
      count += 1;
    }
    const value = count ? sum / count / 255 : 0;
    const barHeight = Math.max(2, Math.round(value * area));
    context.fillRect(Math.round(gap + index * (barWidth + gap)), height - margin - barHeight, Math.round(barWidth), barHeight);
  }
}

/** 講話判斷：超過門檻持續一下才壓低，低於門檻一段時間才恢復，中間的音量維持原狀（避免忽大忽小）。 */
export class DuckingController {
  constructor() {
    this.reset();
  }

  reset() {
    this.ducked = false;
    this.loudSince = null;
    this.quietSince = null;
  }

  update(level, now) {
    if (level >= DUCK_ON_LEVEL) {
      this.quietSince = null;
      this.loudSince ??= now;
      if (!this.ducked && now - this.loudSince >= DUCK_ATTACK_MS) this.ducked = true;
    } else if (level < DUCK_OFF_LEVEL) {
      this.loudSince = null;
      this.quietSince ??= now;
      if (this.ducked && now - this.quietSince >= DUCK_RELEASE_MS) this.ducked = false;
    }
    return this.ducked;
  }
}

export class MusicExtras {
  constructor(elements, {
    now = () => Date.now(),
    setInterval: startTimer = (callback, delay) => globalThis.setInterval(callback, delay),
    clearInterval: stopTimer = (id) => globalThis.clearInterval(id),
    performanceMode = () => !!globalThis.StreamTogetherPerformance?.performance,
  } = {}) {
    this.el = elements;
    this.now = now;
    this.startTimer = startTimer;
    this.stopTimer = stopTimer;
    this.performanceMode = performanceMode;
    this.host = null;
    this.visualOn = !!elements.visualizer?.checked;
    // 主播手動選的避讓；null 代表跟著預設（演出模式時關閉）。
    this.duckChoice = null;
    this.controller = new DuckingController();
    this.timer = null;
    this.bins = null;
    this.draw = (context, width, height) => this.drawFrame(context, width, height);
    elements.visualizer?.addEventListener("change", () => {
      this.visualOn = !!elements.visualizer.checked;
      if (this.visualOn && this.host?.live()) this.host.ensureMixer();
      void this.host?.syncVideo();
      this.sync();
    });
    elements.ducking?.addEventListener("change", () => {
      this.duckChoice = !!elements.ducking.checked;
      this.sync();
    });
  }

  // broadcast.js 提供：ensureMixer()、mixer()、syncVideo()、live()（自己正在直播的 stream_id）、mixingSupported()。
  attach(host) {
    this.host = host;
    this.sync();
  }

  get duckingEnabled() {
    return this.duckChoice ?? !this.performanceMode();
  }

  visualizer() {
    return this.visualOn && this.host?.live() && this.host.mixingSupported() ? this.draw : null;
  }

  drawFrame(context, width, height) {
    const analyser = this.host?.mixer()?.analyser();
    if (!analyser) return;
    if (!this.bins || this.bins.length !== analyser.frequencyBinCount) this.bins = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(this.bins);
    drawSpectrum(context, width, height, this.bins);
  }

  // 勾選狀態與說明跟著演出模式即時更新（演出模式由 performance.js 切換，這裡每次 tick 都會再看一次）。
  renderToggle() {
    const { el } = this;
    if (el.ducking && el.ducking.checked !== this.duckingEnabled) el.ducking.checked = this.duckingEnabled;
    if (el.note) {
      const text = this.performanceMode() && this.duckChoice === null
        ? "演出模式開啟中：自動避讓預設關閉，伴奏不會被壓小；需要時可以手動勾選。" : "";
      if (el.note.textContent !== text) el.note.textContent = text;
    }
  }

  sync() {
    const live = !!this.host?.live();
    const supported = !!this.host?.mixingSupported();
    const { el } = this;
    if (el.visualizer) el.visualizer.disabled = !supported;
    if (el.ducking) el.ducking.disabled = !supported;
    this.renderToggle();
    const run = live && supported;
    if (run && this.timer === null) {
      this.timer = this.startTimer(() => this.tick(), DUCK_INTERVAL_MS);
    } else if (!run && this.timer !== null) {
      this.stopTimer(this.timer);
      this.timer = null;
      this.release();
    }
    if (run && !this.duckingEnabled) this.release();
  }

  release() {
    this.controller.reset();
    const mixer = this.host?.mixer();
    if (mixer?.ducked) mixer.setDucked(false);
  }

  tick() {
    this.renderToggle();
    const mixer = this.host?.mixer();
    if (!mixer) return;
    if (!this.duckingEnabled) {
      this.release();
      return;
    }
    if (!mixer.playing) {
      // 沒在放音樂：不必判斷；若之前壓低過就恢復。
      this.controller.reset();
      mixer.setDucked(false);
      return;
    }
    mixer.setDucked(this.controller.update(mixer.micLevel(), this.now()));
  }
}

export function initMusicExtras(doc = globalThis.document, options = {}) {
  const visualizer = doc?.getElementById?.("music-visualizer");
  if (!visualizer) return null;
  return new MusicExtras({
    visualizer, ducking: doc.getElementById("music-ducking"), note: doc.getElementById("music-ducking-note"),
  }, options);
}

const pageMusic = initMusicExtras(globalThis.document);
if (pageMusic) globalThis.StreamTogetherMusic = pageMusic;
