// 延遲測試的聲音（AudioWorklet，latency-audio.js 載入）。時間都用 Date.now()（毫秒），頁面再換成 performance.now()。
// - 主播端 streamtogether-latency-tone：收到 "beep" 後，下一個 render quantum 開始送出 40 ms 的 2 kHz 測試音，
//   音量 -20 dBFS、頭尾 4 ms 淡入淡出（避免爆音），並回報開始的時間。
// - 觀眾端 streamtogether-latency-detector：每個 quantum 用 Goertzel 算 2 kHz 的能量；夠強而且夠「純」
//   （大部分能量都在 2 kHz，歌聲或音樂不會誤判）時回報時間，之後安靜一段時間才再偵測下一聲。
const TONE_HZ = 2000;
const TONE_AMPLITUDE = 0.1;

class StreamTogetherLatencyTone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pos = -1;
    this.pending = false;
    this.length = Math.round(sampleRate * 0.04);
    this.ramp = Math.round(sampleRate * 0.004);
    this.port.onmessage = (event) => { if (event.data === "beep" && this.pos < 0) this.pending = true; };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (this.pending) {
      this.pending = false;
      this.pos = 0;
      this.port.postMessage({ started: Date.now() });
    }
    for (let i = 0; i < out[0].length; i += 1) {
      let value = 0;
      if (this.pos >= 0) {
        const envelope = Math.min(1, this.pos / this.ramp, (this.length - this.pos) / this.ramp);
        value = TONE_AMPLITUDE * envelope * Math.sin((2 * Math.PI * TONE_HZ * this.pos) / sampleRate);
        this.pos += 1;
        if (this.pos >= this.length) this.pos = -1;
      }
      for (const channel of out) channel[i] = value;
    }
    return true;
  }
}

class StreamTogetherLatencyDetector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.k = 2 * Math.cos((2 * Math.PI * TONE_HZ) / sampleRate);
    this.armed = true;
    this.quiet = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let s1 = 0;
    let s2 = 0;
    let energy = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const sample = channel[i];
      energy += sample * sample;
      const s = sample + this.k * s1 - s2;
      s2 = s1;
      s1 = s;
    }
    const n = channel.length;
    const power = (s1 * s1 + s2 * s2 - this.k * s1 * s2) / (n * n);
    const meanSquare = energy / n;
    // 純音的 power／meanSquare 約 0.5；說話或音樂分散在很多頻率，比例低很多。
    const tone = power > 0.0003 && meanSquare > 0 && power / meanSquare > 0.25;
    if (this.armed && tone) {
      this.port.postMessage({ at: Date.now() });
      this.armed = false;
      this.quiet = 0;
    } else if (!this.armed) {
      if (!tone) {
        this.quiet += 1;
        // 約 100 ms 沒有測試音才再偵測下一聲（測試音 1 秒一聲）。
        if (this.quiet > Math.round((sampleRate * 0.1) / n)) this.armed = true;
      } else this.quiet = 0;
    }
    return true;
  }
}

registerProcessor("streamtogether-latency-tone", StreamTogetherLatencyTone);
registerProcessor("streamtogether-latency-detector", StreamTogetherLatencyDetector);
