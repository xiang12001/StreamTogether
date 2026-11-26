/** 主播短暫斷線無感恢復（#22）主播端：判斷是否進入寬限、倒數、恢復的資料與配對比對。
 *
 * - 只有網路層的斷線（transport close／transport error／ping timeout）而且正在直播，才進入寬限；
 *   其他原因（按停止、關頁、伺服器斷線、未知）照舊立即釋放。
 * - 寬限期間保留鏡頭、麥克風、PeerConnection、濾鏡與混音；Socket.IO 自動重連後送 broadcast:resume。
 * - 本機寬限逾時就釋放，並記住 {stream_id, resume_token}，重新連上後送 broadcast:stop，伺服器不必等自己的期限。
 * - broadcast.js 只經 globalThis.StreamTogetherResume 使用；沒載入時斷線照舊立即停播。
 */

export const GRACE_REASONS = Object.freeze(["transport close", "transport error", "ping timeout"]);
export const DEFAULT_GRACE_SECONDS = 20;

export function isGraceReason(reason) {
  return typeof reason === "string" && GRACE_REASONS.includes(reason);
}

export function recoveryText(msLeft) {
  const seconds = Math.max(0, Math.ceil(msLeft / 1000));
  return `網站連線中斷，正在恢復直播…（剩 ${seconds} 秒）。觀眾的影音若仍通就不會中斷。`;
}

/**
 * 恢復 ACK 的配對快照 vs 主播頁的連線：
 * - close：快照沒有、或 connection_id 不同（寬限期間離開或重新配對）的連線，關閉；
 * - keep：相同的連線保留，套用快照裡的畫質；
 * - restart：保留下來但不是 connected 的連線，做 ICE restart。
 */
export function planResume(peers, snapshot) {
  const wanted = new Map((Array.isArray(snapshot) ? snapshot : [])
    .filter((item) => typeof item?.viewer_id === "string" && typeof item.connection_id === "string")
    .map((item) => [item.viewer_id, item]));
  const plan = { close: [], keep: [], restart: [] };
  for (const peer of peers) {
    const match = wanted.get(peer.viewerId);
    if (!match || match.connection_id !== peer.connectionId) {
      plan.close.push(peer.viewerId);
      continue;
    }
    plan.keep.push({ viewerId: peer.viewerId, quality: match.quality });
    if (peer.state !== "connected") plan.restart.push(peer.viewerId);
  }
  return plan;
}

export class BroadcastRecovery {
  constructor({
    now = () => Date.now(),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.session = null;
    this.recovering = null;
    this.pendingStop = null;
    this.resuming = false;
  }

  // 開播 ACK：記住這一場的 resume_token 與寬限長度。
  started(result) {
    const token = typeof result?.resume_token === "string" ? result.resume_token : null;
    const seconds = Number(result?.resume_grace_seconds);
    this.cancel();
    this.session = token ? {
      streamId: result.state?.stream_id, token,
      graceMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_GRACE_SECONDS) * 1000,
    } : null;
  }

  // 正常停播或釋放：忘記這一場。
  ended() {
    this.cancel();
    this.session = null;
  }

  get active() {
    return !!this.recovering;
  }

  /**
   * Socket 斷線：回傳 true 代表進入寬限（頁面不要釋放）；false 代表照舊釋放。
   * onTick(text) 每秒呼叫一次；onTimeout() 在本機寬限逾時時呼叫（頁面要釋放）。
   */
  disconnected(reason, streamId, { onTick, onTimeout } = {}) {
    if (!isGraceReason(reason) || !this.session || this.session.streamId !== streamId) return false;
    if (this.recovering) {
      // 恢復請求還沒回來又斷線（網路不穩時常見）：沿用同一個寬限期限，等下一次連上再送一次，不釋放。
      // 以前這裡回傳 false，頁面立即釋放裝置，伺服器卻還在寬限中，20 秒後才結束這一場（「主播自己停播」）。
      this.resuming = false;
      return true;
    }
    const deadline = this.now() + this.session.graceMs;
    const recovering = { deadline, timer: null, onTick, onTimeout };
    this.recovering = recovering;
    const tick = () => {
      if (this.recovering !== recovering) return;
      const left = deadline - this.now();
      if (left <= 0) {
        this.pendingStop = { stream_id: this.session.streamId, resume_token: this.session.token };
        this.recovering = null;
        this.session = null;
        onTimeout?.();
        return;
      }
      onTick?.(recoveryText(left));
      recovering.timer = this.setTimer(tick, Math.min(1000, left));
    };
    tick();
    return true;
  }

  cancel() {
    if (this.recovering) this.clearTimer(this.recovering.timer);
    this.recovering = null;
    this.resuming = false;
  }

  // 重新連上後送出的 broadcast:resume；沒有在寬限中時回傳 null。
  resumePayload(activeConnectionIds) {
    if (!this.recovering || !this.session) return null;
    this.resuming = true;
    return {
      stream_id: this.session.streamId, resume_token: this.session.token,
      active_connection_ids: [...activeConnectionIds].filter((id) => typeof id === "string"),
    };
  }

  // 恢復成功：換新 token、結束寬限，回傳配對的處理計畫。
  resumed(result, peers) {
    if (typeof result?.resume_token === "string" && this.session) this.session.token = result.resume_token;
    this.cancel();
    return planResume(peers, result?.pairs);
  }

  // 恢復請求因為又斷線或伺服器沒在時限內回應而失敗：寬限還沒到就繼續等，連上後再送一次。回傳是否繼續等。
  keepWaiting() {
    if (!this.recovering || !this.session || this.now() >= this.recovering.deadline) return false;
    this.resuming = false;
    return true;
  }

  // 恢復失敗：結束寬限，頁面要釋放。
  failed() {
    this.cancel();
    this.session = null;
  }

  // 寬限中按「停止直播」：本機立即釋放，連上後再通知伺服器。
  stopWhileRecovering() {
    if (this.session) this.pendingStop = { stream_id: this.session.streamId, resume_token: this.session.token };
    this.cancel();
    this.session = null;
  }

  takePendingStop() {
    const pending = this.pendingStop;
    this.pendingStop = null;
    return pending;
  }

  // 寬限或恢復中收到同一場的 stream:state（寬限通知、重新連線時的目前狀態）：不要當成換場。
  ignoresState(state, streamId) {
    return !!this.recovering && !!state?.live && !!streamId && state.stream_id === streamId;
  }
}

const pageRecovery = globalThis.document ? new BroadcastRecovery() : null;
if (pageRecovery) globalThis.StreamTogetherResume = pageRecovery;
