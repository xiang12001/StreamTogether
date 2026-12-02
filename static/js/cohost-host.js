/** 連麥（#24）主播端：申請列表、邀請在線觀眾、接收來賓的上行，並把來賓合成進送出的畫面與聲音。
 *
 * - broadcast.js 只經 globalThis.StreamTogetherCohost 使用（attach、sync、layer、audioFor、canvasFailed、mixerLost、
 *   reset）；沒載入時行為與原本相同。這個模組自己找頁面元素、自己註冊 cohost:* 事件。
 * - 來賓的上行：來賓送 offer、主播回 answer；主播不送媒體。收到的畫面與聲音先掛到隱藏、靜音播放的 <video>
 *   （Chrome 的遠端聲音沒有掛到播放中的元素時，Web Audio 讀不到），同一個元素也畫進 canvas。
 * - 開始順序（保證來賓聽不到自己）：① 建立混音器並換給所有觀眾 → ② 來賓的下行換成不含來賓的混音 →
 *   ③ 來賓聲音接進完整混音與主播喇叭 → ④ 畫面加上來賓圖層 → ⑤ cohost:ready。任一步失敗就照結束順序復原。
 * - 結束順序：① 移除來賓聲音與圖層 → ② 關閉上行與隱藏 <video> → ③ 來賓下行換回完整混音 → ④ 重新決定送出的畫面 →
 *   ⑤ 關閉不含來賓的輸出。
 * - 名稱一律以 textContent 顯示。
 */
import { PeerSession, mediaErrorMessage, request } from "./webrtc-common.js";
import { DEFAULT_GUEST_PIP, PIP_SHAPES, PIP_SIZES } from "./studio-effects.js";
import { PIP_CORNERS, PipControls } from "./pip.js";

export const GUEST_PIP_STORAGE_KEY = "streamtogether.pip.guest";
// 上行 disconnected 超過這個時間就結束（不自動重連，來賓可以再申請）。
export const DISCONNECT_GRACE_MS = 5000;
// 等來賓畫面出現時，每隔多久檢查一次。
export const FRAME_POLL_MS = 200;
export const DEFAULT_INVITE_SECONDS = 30;
export const DEFAULT_CONNECT_SECONDS = 20;

const END_MESSAGES = Object.freeze({
  declined: "對方沒有接受邀請。",
  timeout: "對方沒有在時間內回應，邀請已取消。",
  disconnected: "來賓已離開，連麥結束。",
  logged_out: "來賓已登出，連麥結束。",
  stream_ended: "直播已結束，連麥一併結束。",
  failed: "連麥連線失敗，已結束；可以再邀請一次。",
  unsupported: "來賓的瀏覽器無法上台。",
  host_unavailable: "主播連線中斷，連麥已結束。",
});

export function endMessage(reason, by) {
  if (by === "guest" && reason === "ended") return "來賓已下台。";
  if (by === "host" && reason === "ended") return "已結束連麥。";
  return END_MESSAGES[reason] || "連麥已結束。";
}

export class CohostHost {
  constructor(elements, {
    doc = globalThis.document,
    storage = () => globalThis.localStorage,
    createSession = (configuration, handlers) => new PeerSession(configuration, handlers),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
    now = () => Date.now(),
    performanceMode = () => !!globalThis.StreamTogetherPerformance?.performance,
    // 即時通知（notify.js）：沒載入時是 null，行為與原本相同。
    notifier = () => globalThis.StreamTogetherNotify ?? null,
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.createSession = createSession;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.performanceMode = performanceMode;
    this.notifier = notifier;
    // 目前畫面上每筆上台申請的通知 key；申請不在清單裡時移除。
    this.requestKeys = new Set();
    this.host = null;
    this.stream = null;
    this.requests = [];
    this.online = null;
    this.session = null;
    this.message = "";
    this.busy = false;
    this.volume = 1;
    this.muted = false;
    this.listKeys = new Map();
    this.pip = new PipControls({
      handle: elements.handle, stage: elements.stage,
      sizes: elements.sizes || {}, shapes: elements.shapes || {}, corners: elements.corners || {},
    }, { storage, storageKey: GUEST_PIP_STORAGE_KEY, defaults: DEFAULT_GUEST_PIP });
    elements.refresh?.addEventListener("click", () => { void this.refresh({ online: true }); });
    elements.end?.addEventListener("click", () => { void this.end("ended"); });
    elements.volume?.addEventListener("input", () => {
      const value = Number.parseFloat(elements.volume.value);
      this.volume = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) / 100 : 1;
      this.applyVolume();
    });
    elements.mute?.addEventListener("click", () => {
      this.muted = !this.muted;
      this.applyVolume();
    });
  }

  // ===== broadcast.js 的掛勾 =====

  attach(host) {
    this.host = host;
    const { socket } = host;
    socket.on("cohost:requests", (data) => {
      if (!this.stream || data?.stream_id !== this.stream || !Array.isArray(data.requests)) return;
      this.requests = data.requests.filter(validEntry);
      this.render();
    });
    socket.on("cohost:accepted", (data) => { void this.accepted(data); });
    socket.on("cohost:offer", (data) => { void this.offer(data); });
    socket.on("cohost:ice", (data) => {
      const session = this.session;
      if (!session?.peer || data?.connection_id !== session.connectionId) return;
      void session.peer.addCandidate(data.candidate).catch(() => {});
    });
    socket.on("cohost:media", (data) => {
      const session = this.session;
      if (!session || data?.connection_id !== session.connectionId) return;
      session.camera = data.camera_enabled !== false;
      session.mic = data.mic_enabled !== false;
      if (session.layer) void this.host.syncVideo();
      this.render();
    });
    socket.on("cohost:ended", (data) => {
      const session = this.session;
      if (!session || (data?.invite_id !== session.inviteId && data?.connection_id !== session.connectionId)) return;
      this.noticeEnded(session, data);
      void this.teardown(endMessage(data.reason, data.by));
    });
    this.pip.attach({
      active: () => !!this.session?.layer && !!this.session.camera && !!this.host.isSharing?.() && this.host.canvasActive(),
      size: () => this.host.canvasSize(),
      aspect: () => {
        const video = this.session?.video;
        return video?.videoWidth > 0 && video?.videoHeight > 0 ? video.videoWidth / video.videoHeight : undefined;
      },
      apply: (pip) => this.host.applyGuestPip?.(pip),
    });
    this.render();
  }

  // broadcast.js 每次更新畫面時呼叫：偵測開播／停播，並更新拖曳把手。
  sync() {
    const live = this.host?.live() ?? null;
    if (live !== this.stream) {
      this.stream = live;
      this.requests = [];
      this.online = null;
      if (live) void this.refresh();
    }
    this.pip.sync();
    this.render();
  }

  // 目前要畫進送出畫面的來賓：{ element, pip }；來賓關鏡頭時 element 為 null（仍經 canvas，不換軌）。
  layer() {
    const session = this.session;
    if (!session?.layer) return null;
    return { element: session.camera ? session.video : null, pip: this.pip.options() };
  }

  active() {
    return !!this.session?.layer;
  }

  // 新加入或重新連線的觀眾：來賓自己拿不含來賓的混音，其他人回傳 null（沿用完整混音）。
  audioFor(viewerId) {
    const session = this.session;
    return session?.minus && viewerId === session.viewerId ? session.minus : null;
  }

  canvasFailed() {
    if (!this.session) return;
    // 同步移除圖層，broadcast.js 接著退回時不會再要求 canvas。
    this.session.layer = false;
    void this.end("failed", "無法把來賓合成進畫面，連麥已結束。");
  }

  mixerLost() {
    if (!this.session) return;
    this.session.mixerLost = true;
    void this.end("failed", "混音失敗，連麥已結束；麥克風改回原音。");
  }

  // 主播網路斷線進入寬限（#22）：伺服器已結束連麥並通知來賓；本機照結束順序復原，直播繼續。
  suspend() {
    if (this.session) void this.teardown("網站連線中斷，連麥已結束；恢復後可以再邀請。");
  }

  // 停播或斷線：直接釋放，不再換軌（觀眾連線也正在關閉）；伺服器會通知來賓。
  reset() {
    const session = this.session;
    this.session = null;
    this.stream = null;
    this.requests = [];
    this.online = null;
    if (session) this.release(session);
    this.render();
  }

  // ===== 申請與邀請 =====

  async refresh({ online = false } = {}) {
    const stream = this.stream;
    if (!stream || !this.host?.socket.connected) return;
    try {
      const result = await request(this.host.socket, "cohost:sync", { stream_id: stream });
      if (this.stream !== stream) return;
      this.requests = (result.requests || []).filter(validEntry);
      if (online) this.online = (result.online || []).filter(validEntry);
      this.message = online && !this.online.length ? "目前沒有其他登入的觀眾在線。" : this.message;
    } catch (failure) {
      if (this.stream === stream) this.message = mediaErrorMessage(failure);
    }
    this.render();
  }

  usable() {
    return !!this.stream && !!this.host?.mixingSupported() && !this.busy;
  }

  async invite(entry) {
    if (!this.usable() || this.session) return;
    const stream = this.stream;
    this.busy = true;
    this.message = "";
    this.render();
    try {
      const result = await request(this.host.socket, "cohost:invite", { stream_id: stream, guest: entry.guest });
      if (this.stream !== stream || this.session) return;
      const seconds = Number(result.expires_in) || DEFAULT_INVITE_SECONDS;
      this.session = {
        phase: "invited", stream, inviteId: result.session?.invite_id, connectionId: null,
        viewerId: null, name: entry.name, guest: entry.guest, deadline: this.now() + seconds * 1000,
        camera: true, mic: true, layer: false, minus: null, peer: null, video: null, timers: new Set(),
      };
      this.online = this.online?.filter((item) => item.guest !== entry.guest) ?? null;
      this.requests = this.requests.filter((item) => item.guest !== entry.guest);
      this.schedule(this.session, () => { void this.end("timeout", "對方沒有在時間內回應，邀請已取消。"); }, seconds * 1000);
      this.tick(this.session);
    } catch (failure) {
      if (this.stream === stream) this.message = mediaErrorMessage(failure);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async reject(entry) {
    if (!this.stream || this.busy) return;
    const stream = this.stream;
    this.busy = true;
    this.render();
    try {
      const result = await request(this.host.socket, "cohost:reject", { stream_id: stream, guest: entry.guest });
      if (this.stream === stream) this.requests = (result.requests || []).filter(validEntry);
    } catch (failure) {
      if (this.stream === stream) this.message = mediaErrorMessage(failure);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  // 每秒更新倒數文字，直到邀請被接受或結束。
  tick(session) {
    if (this.session !== session || session.phase !== "invited") return;
    this.render();
    this.schedule(session, () => this.tick(session), 1000);
  }

  schedule(session, callback, delay) {
    const id = this.setTimer(() => {
      session.timers.delete(id);
      if (this.session === session) callback();
    }, delay);
    session.timers.add(id);
    return id;
  }

  // ===== 上行 =====

  async accepted(data) {
    const session = this.session;
    if (!session || session.phase !== "invited" || data?.invite_id !== session.inviteId || data.stream_id !== this.stream) return;
    for (const id of session.timers) this.clearTimer(id);
    session.timers.clear();
    session.phase = "connecting";
    session.connectionId = data.connection_id;
    session.viewerId = data.viewer_id;
    this.message = "";
    const video = this.doc.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.className = "cohost-source";
    video.setAttribute?.("aria-hidden", "true");
    this.doc.body?.append(video);
    session.video = video;
    session.media = new globalThis.MediaStream();
    try {
      session.peer = this.createSession(this.host.configuration(), {
        onIce: (candidate) => { void this.signal(session, "cohost:ice", { candidate }); },
        onTrack: (event) => this.track(session, event),
        onState: (state) => this.peerState(session, state),
      });
    } catch (failure) {
      await this.end("failed", mediaErrorMessage(failure));
      return;
    }
    this.schedule(session, () => { void this.end("timeout", "來賓的畫面沒有在時間內送達，連麥已取消。"); },
      DEFAULT_CONNECT_SECONDS * 1000);
    this.render();
  }

  async offer(data) {
    const session = this.session;
    if (!session?.peer || data?.connection_id !== session.connectionId) return;
    try {
      const description = await session.peer.answerOffer(data.description);
      if (description && this.session === session) await this.signal(session, "cohost:answer", { description });
    } catch (failure) {
      if (this.session === session) await this.end("failed", mediaErrorMessage(failure));
    }
  }

  signal(session, event, payload) {
    if (this.session !== session) return Promise.resolve();
    return request(this.host.socket, event, {
      stream_id: session.stream, connection_id: session.connectionId, ...payload,
    }).catch(() => {});
  }

  track(session, event) {
    if (this.session !== session) return;
    const tracks = event.streams?.[0]?.getTracks?.() || [event.track];
    for (const track of tracks) if (track && !session.media.getTracks().includes(track)) session.media.addTrack(track);
    session.video.srcObject = session.media;
    void session.video.play?.()?.catch?.(() => {});
    this.waitForFrames(session);
  }

  waitForFrames(session) {
    // 影像與聲音各觸發一次 ontrack：開始流程只跑一次。
    if (this.session !== session || session.phase !== "connecting" || session.waiting || session.starting) return;
    const ready = session.video.videoWidth > 0 && session.media.getAudioTracks().length > 0;
    if (ready) {
      session.starting = true;
      void this.goLive(session);
      return;
    }
    session.waiting = true;
    this.schedule(session, () => {
      session.waiting = false;
      this.waitForFrames(session);
    }, FRAME_POLL_MS);
  }

  peerState(session, state) {
    if (this.session !== session) return;
    if (state === "connected") {
      if (session.lostTimer) this.clearTimer(session.lostTimer);
      session.lostTimer = null;
    } else if (state === "failed") {
      void this.end("failed");
    } else if (state === "disconnected" && !session.lostTimer) {
      // 期間恢復成 connected 會清掉 lostTimer，計時到了也不結束。
      session.lostTimer = this.schedule(session, () => { if (session.lostTimer) void this.end("failed"); }, DISCONNECT_GRACE_MS);
    }
  }

  // 開始順序 ①～⑤；任一步失敗就結束並復原。
  async goLive(session) {
    const fail = (message) => this.end("failed", message);
    const mixer = this.host.ensureMixer();
    if (!mixer) return fail("無法建立混音，連麥已取消。");
    const minus = mixer.enableMixMinus();
    if (!minus) return fail("這個瀏覽器無法分開來賓的聲音，連麥已取消。");
    session.minus = minus;
    const replaced = await this.host.replaceAudio(session.viewerId, minus);
    if (this.session !== session) return undefined;
    if (replaced === false) return fail("無法切換來賓聽到的聲音，連麥已取消。");
    if (!mixer.setGuest(session.media)) return fail("無法接收來賓的聲音，連麥已取消。");
    session.mixer = mixer;
    this.applyVolume();
    void mixer.resume?.()?.catch?.(() => {});
    session.layer = true;
    await this.host.syncVideo();
    if (this.session !== session) return undefined;
    if (!session.layer || !this.host.canvasActive()) return fail("無法把來賓合成進畫面，連麥已結束。");
    try {
      await request(this.host.socket, "cohost:ready", {
        stream_id: session.stream, connection_id: session.connectionId, split_layout: true,
      });
    } catch (failure) {
      return this.session === session ? fail(mediaErrorMessage(failure)) : undefined;
    }
    if (this.session !== session) return undefined;
    for (const id of session.timers) this.clearTimer(id);
    session.timers.clear();
    session.phase = "live";
    this.message = "";
    this.notice(`cohost-live:${session.connectionId}`, `「${session.name}」已上台`);
    this.render();
    return undefined;
  }

  // ===== 即時通知（notify.js） =====

  // 一般資訊：幾秒後自動消失。
  notice(key, title, body = "") {
    this.notifier()?.show({ key, kind: "info", title, body });
  }

  // 伺服器通知連麥結束：來賓拒絕邀請、來賓下台（含斷線、登出）時另外跳一則資訊。
  noticeEnded(session, data) {
    if (data?.reason === "declined") {
      this.notice(`cohost-declined:${session.inviteId}`, `「${session.name}」拒絕了邀請`);
    } else if (session.phase === "live" && (data?.by === "guest" || ["disconnected", "logged_out"].includes(data?.reason))) {
      this.notice(`cohost-left:${session.connectionId}`, `「${session.name}」已下台`, endMessage(data.reason, data.by));
    }
  }

  // 每筆上台申請一則需要回應的通知；「同意」「拒絕」直接呼叫上面的 invite／reject（和連麥區的按鈕相同）。
  // 申請在別處被處理、取消或過期而不在清單裡時移除；停播時全部移除。
  syncRequestNotices(cannotInvite, cannotReject) {
    const center = this.notifier();
    if (!center) return;
    const keys = new Set();
    for (const entry of this.stream ? this.requests : []) {
      const key = `cohost-request:${this.stream}:${entry.guest}`;
      keys.add(key);
      center.show({
        key, kind: "action", title: `${entry.name} 申請上台`, body: "同意後，對方還要按「上台」才會播出。",
        actions: [
          { label: "同意", primary: true, disabled: cannotInvite, onClick: () => { void this.invite(entry); } },
          { label: "拒絕", disabled: cannotReject, onClick: () => { void this.reject(entry); } },
        ],
      });
    }
    for (const key of this.requestKeys) if (!keys.has(key)) center.remove(key);
    this.requestKeys = keys;
  }

  applyVolume() {
    const mixer = this.session?.mixer;
    mixer?.setGuestVolume(this.muted ? 0 : this.volume);
    this.render();
  }

  // ===== 結束 =====

  // 主播按結束、逾時或失敗：通知伺服器（來賓會收到 cohost:ended），再照結束順序復原。
  async end(reason, message = "") {
    const session = this.session;
    if (!session) return;
    const ids = session.connectionId ? { connection_id: session.connectionId } : { invite_id: session.inviteId };
    if (this.host?.socket.connected) void request(this.host.socket, "cohost:end", { ...ids, reason }).catch(() => {});
    await this.teardown(message || endMessage(reason, "host"));
  }

  async teardown(message) {
    const session = this.session;
    if (!session) return;
    this.session = null;
    this.message = message;
    const hadLayer = session.layer;
    session.layer = false;
    // ① 先拿掉來賓聲音，② 關閉上行。
    this.release(session);
    // ③ 來賓的下行換回完整混音（混音器失敗時由 broadcast.js 改送麥克風原音）。
    if (session.minus && !session.mixerLost) {
      const full = this.host.fullAudio();
      if (full) await this.host.replaceAudio(session.viewerId, full);
    }
    // ④ 重新決定送出的畫面：沒有其他效果時換回鏡頭軌。
    if (hadLayer) await this.host.syncVideo();
    // ⑤ 最後才關閉不含來賓的輸出，來賓的下行不會停在已停止的軌道上。
    if (session.minus) this.host.mixer()?.disableMixMinus();
    this.render();
  }

  release(session) {
    for (const id of session.timers) this.clearTimer(id);
    session.timers.clear();
    (session.mixer || this.host?.mixer())?.clearGuest?.();
    session.peer?.close();
    session.peer = null;
    if (session.video) {
      session.video.srcObject = null;
      session.video.remove?.();
    }
    for (const track of session.media?.getTracks?.() || []) track.stop?.();
  }

  // ===== 畫面 =====

  statusText() {
    const session = this.session;
    if (!this.host?.mixingSupported()) return "這個瀏覽器不支援混音，無法連麥；請改用電腦版 Chrome 或 Edge。";
    if (!this.stream) return "開播後可以核准觀眾的上台申請，或邀請在線的登入觀眾。";
    if (!session) return this.message || "目前沒有來賓。觀眾申請時會出現在下方；也可以邀請在線的登入觀眾。";
    if (session.phase === "invited") {
      const left = Math.max(0, Math.ceil((session.deadline - this.now()) / 1000));
      return `已邀請「${session.name}」，等待對方按「上台」（剩 ${left} 秒）。`;
    }
    if (session.phase === "connecting") return `「${session.name}」正在連線…`;
    const camera = session.camera ? "" : "（來賓關閉了鏡頭）";
    const layout = this.host.isSharing?.()
      ? (session.camera ? "拖曳預覽上的來賓畫面可移動位置。" : "")
      : "主播與來賓左右並排。";
    return `與「${session.name}」連麥中${camera}。${layout}`;
  }

  render() {
    const { el } = this;
    const session = this.session;
    const text = this.statusText();
    if (el.status && el.status.textContent !== text) el.status.textContent = text;
    if (el.count) {
      el.count.textContent = this.requests.length ? String(this.requests.length) : "";
      el.count.hidden = !this.requests.length;
    }
    const cannotInvite = !this.usable() || !!session;
    const cannotReject = !this.stream || this.busy;
    this.renderList(el.requests, el.requestsEmpty, this.requests, (entry) => [
      this.button("同意", "cohost-approve", () => { void this.invite(entry); }, cannotInvite),
      this.button("拒絕", "secondary-button", () => { void this.reject(entry); }, cannotReject),
    ], [cannotInvite, cannotReject]);
    if (el.onlineSection) el.onlineSection.hidden = this.online === null;
    this.renderList(el.online, el.onlineEmpty, this.online || [], (entry) => [
      this.button("邀請", "secondary-button", () => { void this.invite(entry); }, cannotInvite),
    ], [cannotInvite]);
    this.syncRequestNotices(cannotInvite, cannotReject);
    if (el.refresh) el.refresh.disabled = !this.stream || !this.host?.socket.connected;
    if (el.controls) el.controls.hidden = !session;
    if (el.pipGroup) el.pipGroup.hidden = !this.host?.isSharing?.();
    if (el.end) {
      el.end.textContent = session?.phase === "invited" ? "取消邀請" : "結束連麥";
      el.end.disabled = !session;
    }
    const liveControls = !session || session.phase !== "live";
    for (const button of [el.mute, el.volume]) if (button) button.disabled = liveControls;
    if (el.mute) {
      el.mute.textContent = this.muted ? "取消靜音來賓" : "靜音來賓";
      el.mute.setAttribute?.("aria-pressed", String(this.muted));
    }
    if (el.volumeValue) el.volumeValue.textContent = `${Math.round(this.volume * 100)}%`;
    if (el.headphones) {
      el.headphones.hidden = !session;
      el.headphones.textContent = this.performanceMode()
        ? "演出模式關閉了回音消除：連麥時請一定戴耳機，否則來賓會聽到自己的回音。"
        : "連麥時請戴耳機，避免來賓的聲音從喇叭再被麥克風收進去。";
    }
  }

  // 內容與按鈕狀態沒變時不重建，鍵盤焦點不會在倒數更新時跳走。
  renderList(list, empty, entries, actions, disabled) {
    if (!list) return;
    if (empty) empty.hidden = entries.length > 0;
    const key = JSON.stringify([entries.map((entry) => [entry.guest, entry.name]), disabled]);
    if (this.listKeys.get(list) === key) return;
    this.listKeys.set(list, key);
    const items = entries.map((entry) => {
      const item = this.doc.createElement("li");
      item.className = "cohost-entry";
      const name = this.doc.createElement("span");
      name.className = "cohost-name";
      name.textContent = entry.name;
      item.append(name, ...actions(entry));
      return item;
    });
    list.replaceChildren(...items);
  }

  button(label, className, onClick, disabled) {
    const button = this.doc.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.disabled = !!disabled;
    button.addEventListener("click", () => { if (!button.disabled) onClick(); });
    return button;
  }
}

function validEntry(entry) {
  return typeof entry?.guest === "string" && entry.guest.length > 0 && typeof entry.name === "string";
}

export function initCohostHost(doc = globalThis.document, options = {}) {
  const group = doc?.getElementById?.("cohost-group");
  if (!group) return null;
  const byId = (id) => doc.getElementById(id);
  const pick = (prefix, names) => Object.fromEntries(names.map((name) => [name, byId(`${prefix}-${name}`)]));
  return new CohostHost({
    status: byId("cohost-status"), count: byId("cohost-count"),
    requests: byId("cohost-requests"), requestsEmpty: byId("cohost-requests-empty"),
    refresh: byId("cohost-online-refresh"), online: byId("cohost-online"), onlineEmpty: byId("cohost-online-empty"),
    onlineSection: byId("cohost-online-section"),
    controls: byId("cohost-controls"), end: byId("cohost-end"), mute: byId("cohost-mute"),
    volume: byId("cohost-volume"), volumeValue: byId("cohost-volume-value"), headphones: byId("cohost-headphones"),
    handle: byId("cohost-handle"), stage: byId("filter-canvas"), pipGroup: byId("cohost-pip-options"),
    sizes: pick("cohost-pip-size", Object.keys(PIP_SIZES)),
    shapes: pick("cohost-pip-shape", [...PIP_SHAPES]),
    corners: pick("cohost-pip-corner", Object.keys(PIP_CORNERS)),
  }, { doc, ...options });
}

// 瀏覽器載入時建立掛勾；測試在 Node import 時沒有 document，不做任何事。
const pageCohost = initCohostHost(globalThis.document);
if (pageCohost) globalThis.StreamTogetherCohost = pageCohost;
