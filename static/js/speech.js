// 斗內語音：用瀏覽器內建的 speechSynthesis 以 zh-TW 念出「某某送了某禮物，新台幣 N 元：留言」。
// 不 import 其他模組（測試以 data URL 載入）；不支援語音的瀏覽器一律不動作。

export const SPEECH_LANG = "zh-TW";
// 自己管理佇列、一次念一則；太多時丟掉最舊的，讓語音跟得上直播現況。
export const MAX_SPEECH_QUEUE = 10;
// 單則最長等待時間：名稱 30 字＋留言 50 字一般 15 秒內念完。瀏覽器偶爾不回報結束（onend／onerror 都沒來）時，
// 時間到就取消這則、接著念下一則，避免整個佇列卡住。
export const SPEECH_TIMEOUT_MS = 30000;

// 只接受伺服器 gift:show 的形狀；留言不是字串或只有空白時只念「某某送了某禮物，新台幣 500 元」。
// 金額照畫面一樣用新台幣（1 點 = NT$1），語音念「新台幣 N 元」；價格不是正整數時不念金額。
// 不加千分位：語音直接念數字比較自然。
export function giftSpeechText(data) {
  const sender = typeof data?.sender === "string" ? data.sender.trim() : "";
  const name = typeof data?.gift?.name === "string" ? data.gift.name.trim() : "";
  if (!sender || !name) return "";
  const price = data.gift.price;
  const amount = Number.isInteger(price) && price > 0 ? `，新台幣 ${price} 元` : "";
  const message = typeof data.message === "string" ? data.message.trim() : "";
  return message ? `${sender}送了${name}${amount}：${message}` : `${sender}送了${name}${amount}`;
}

export class GiftSpeaker {
  // synth／Utterance／activation 可替換，方便測試；預設使用瀏覽器全域物件。
  constructor({
    enabled = true,
    limit = MAX_SPEECH_QUEUE,
    onBlockedChange = () => {},
    synth = globalThis.speechSynthesis,
    Utterance = globalThis.SpeechSynthesisUtterance,
    activation = () => globalThis.navigator?.userActivation,
  } = {}) {
    this.enabled = enabled;
    this.limit = limit;
    this.onBlockedChange = onBlockedChange;
    this.synth = synth;
    this.Utterance = Utterance;
    this.activation = activation;
    this.queue = [];
    this.current = null;
    this.watchdog = null;
    // 瀏覽器規定頁面被點過才能發出語音；被擋下時為 true，頁面據此顯示「點一下啟用語音」。
    this.blocked = false;
  }

  get supported() {
    return typeof this.synth?.speak === "function" && typeof this.Utterance === "function";
  }

  // 回傳是否排入佇列；關閉、不支援或格式錯誤時不動作。
  say(data) {
    if (!this.enabled || !this.supported) return false;
    const text = giftSpeechText(data);
    if (!text) return false;
    this.queue.push(text);
    while (this.queue.length > this.limit) this.queue.shift();
    this.pump();
    return true;
  }

  pump() {
    if (!this.enabled || this.blocked || this.current || !this.queue.length || !this.supported) return;
    // 還沒有任何使用者操作時，speak 一定會被擋（Chrome 回報 not-allowed）；先提示，保留佇列。
    if (this.activation()?.hasBeenActive === false) {
      this.setBlocked(true);
      return;
    }
    const text = this.queue.shift();
    const utterance = new this.Utterance(text);
    utterance.lang = SPEECH_LANG;
    const voice = this.voice();
    if (voice) utterance.voice = voice;
    this.current = utterance;
    utterance.onend = () => {
      if (this.current !== utterance) return;
      this.finish();
      this.pump();
    };
    utterance.onerror = (event) => {
      // clear() 或逾時取消之後的 canceled／interrupted 不再處理。
      if (this.current !== utterance) return;
      this.finish();
      if (event?.error === "not-allowed") {
        // 放回佇列最前面，使用者點一下頁面後從這則開始念。
        this.queue.unshift(text);
        this.setBlocked(true);
        return;
      }
      this.pump();
    };
    try {
      this.synth.speak(utterance);
    } catch {
      this.finish();
      return;
    }
    // setTimeout 在呼叫當下才取得，配合測試替換的假計時器。
    this.watchdog = globalThis.setTimeout(() => {
      if (this.current !== utterance) return;
      this.finish();
      this.cancelSpeech();
      this.pump();
    }, SPEECH_TIMEOUT_MS);
  }

  // 結束目前這則：清除逾時計時器，讓下一則可以開始。
  finish() {
    globalThis.clearTimeout(this.watchdog);
    this.watchdog = null;
    this.current = null;
  }

  cancelSpeech() {
    if (!this.supported) return;
    try {
      this.synth.cancel();
    } catch {
      // 取消失敗不影響頁面其他功能。
    }
  }

  // 優先使用 zh-TW 語音；getVoices 可能在載入完成前回傳空陣列，此時交給瀏覽器依 lang 選擇。
  voice() {
    try {
      const voices = this.synth.getVoices?.() || [];
      return voices.find((voice) => /^zh[-_]TW$/i.test(voice?.lang || "")) || null;
    } catch {
      return null;
    }
  }

  // 在使用者點擊或按鍵的事件處理中呼叫：解除提示並在同一個使用者操作內開始念。
  unlock() {
    if (!this.blocked) return;
    this.setBlocked(false);
    this.pump();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) this.clear();
  }

  setBlocked(blocked) {
    if (this.blocked === blocked) return;
    this.blocked = blocked;
    this.onBlockedChange(blocked);
  }

  // 關閉語音、停播、換場、斷線或離開頁面時，停止目前語音並清空佇列。
  clear() {
    this.queue.length = 0;
    this.finish();
    this.cancelSpeech();
    this.setBlocked(false);
  }
}
