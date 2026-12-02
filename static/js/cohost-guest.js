/** 連麥（#24）來賓端：在觀看頁申請上台、接受邀請，上台後把鏡頭與麥克風送給主播。
 *
 * - watch.js 只經 globalThis.StreamTogetherCohostGuest 使用：attach（socket、ICE 設定、直播狀態）與 joined
 *   （viewer:join 成功後）；沒載入時行為與原本相同。
 * - 來賓仍是一般觀眾，繼續用原本的下行看直播；主播把那條下行的聲音換成不含來賓的混音，所以聽不到自己。
 * - 按「上台」才開鏡頭與麥克風並送出；按之前可以先預覽。停播、換場、斷線、登出、離開頁面時一律停止裝置。
 * - 擷取 640×360／30 fps；影像上限 800 kbps、聲音 96 kbps（小視窗最寬是畫面的 36%，夠用）。
 * - 名稱一律以 textContent 顯示。
 */
import { PeerSession, mediaErrorMessage, request, stopTracks } from "./webrtc-common.js";

export const GUEST_MEDIA_CONSTRAINTS = Object.freeze({
  video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30, max: 30 } },
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
});
export const GUEST_VIDEO_BITRATE_BPS = 800_000;
export const GUEST_AUDIO_BITRATE_BPS = 96_000;
export const DISCONNECT_GRACE_MS = 5000;

const ENDED = Object.freeze({
  declined: "已拒絕邀請。",
  timeout: "邀請已過期。",
  stream_ended: "直播已結束，連麥一併結束。",
  failed: "連麥連線失敗，已下台；可以再申請一次。",
  disconnected: "連線中斷，已下台。",
  logged_out: "已登出，連麥結束。",
  host_unavailable: "主播連線中斷，連麥已結束。",
});

export function guestEndMessage(reason, by) {
  if (by === "host" && reason === "ended") return "主播結束了連麥。";
  if (by === "guest" && reason === "ended") return "你已下台。";
  if (by === "host" && reason === "timeout") return "主播取消了邀請。";
  return ENDED[reason] || "連麥已結束。";
}

export class CohostGuest {
  constructor(elements, {
    mediaDevices = () => globalThis.navigator?.mediaDevices,
    secure = () => globalThis.isSecureContext !== false,
    createSession = (configuration, handlers) => new PeerSession(configuration, handlers),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
    now = () => Date.now(),
    loggedIn = false,
    // 即時通知（notify.js）：沒載入時是 null，行為與原本相同。
    notifier = () => globalThis.StreamTogetherNotify ?? null,
  } = {}) {
    this.el = elements;
    this.mediaDevices = mediaDevices;
    this.secure = secure;
    this.createSession = createSession;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.notifier = notifier;
    // 目前邀請的通知 key；邀請結束（接受、拒絕、過期、取消）時移除。
    this.inviteKey = null;
    this.page = null;
    this.loggedIn = loggedIn;
    this.joinedStream = undefined;
    this.requested = false;
    this.pending = false;
    this.invite = null;
    this.stage = null;
    this.media = null;
    this.active = null;
    this.activeRevision = 0;
    this.message = "";
    this.errorText = "";
    // 主播拒絕、結束連麥或邀請過期等結果：卡片暫時留著讓觀眾看到，下次按「申請上台」時收起（#78）。
    this.notice = false;
    this.timer = null;
    elements.request?.addEventListener("click", () => { void this.toggleRequest(); });
    elements.preview?.addEventListener("click", () => { void this.preview(); });
    elements.accept?.addEventListener("click", () => { void this.accept(); });
    elements.decline?.addEventListener("click", () => { void this.decline(); });
    elements.camera?.addEventListener("click", () => this.toggle("video"));
    elements.mic?.addEventListener("click", () => this.toggle("audio"));
    elements.leave?.addEventListener("click", () => { void this.leave(); });
    globalThis.addEventListener?.("pagehide", () => this.cleanup(""));
  }

  supported() {
    return this.secure() && typeof this.mediaDevices()?.getUserMedia === "function";
  }

  // watch.js 提供 socket、configuration()、state()，並接收支援並排的場次。
  attach(page) {
    this.page = page;
    const { socket } = page;
    socket.on("cohost:invited", (data) => this.invited(data));
    socket.on("cohost:rejected", (data) => {
      if (data?.stream_id !== this.liveStream()) return;
      this.requested = false;
      this.message = "主播這次沒有接受申請，稍後可以再申請。";
      this.notice = true;
      this.notifier()?.show({
        key: `cohost-rejected:${data.stream_id}:${this.now()}`, kind: "info",
        title: "主播這次沒有接受你的上台申請", body: "稍後可以再申請。",
      });
      this.render();
    });
    socket.on("cohost:answer", (data) => {
      const stage = this.stage;
      if (!stage?.peer || data?.connection_id !== stage.connectionId) return;
      void stage.peer.applyAnswer(data.description).catch(() => { void this.leave("failed"); });
    });
    socket.on("cohost:ice", (data) => {
      const stage = this.stage;
      if (!stage?.peer || data?.connection_id !== stage.connectionId) return;
      void stage.peer.addCandidate(data.candidate).catch(() => {});
    });
    socket.on("cohost:ended", (data) => {
      const matches = (this.invite && data?.invite_id === this.invite.inviteId)
        || (this.stage && data?.connection_id === this.stage.connectionId);
      if (matches) this.cleanup(guestEndMessage(data.reason, data.by));
    });
    socket.on("cohost:state", (data) => {
      const stream = this.liveStream();
      if (!stream || data?.stream_id !== stream) return;
      this.activeRevision += 1;
      this.active = data.active ? {
        stream, name: String(data.name || ""), splitLayout: data.split_layout === true,
      } : null;
      this.render();
    });
    socket.on("stream:state", (state) => {
      // 停播或換場：伺服器也會結束連麥；這裡先停止裝置。
      const live = state?.live ? state.stream_id : null;
      if (this.joinedStream !== undefined && live !== this.joinedStream) {
        this.joinedStream = live;
        this.requested = false;
        this.active = null;
        if (this.invite || this.stage) this.cleanup(live ? "主播換了一場直播，連麥已結束。" : "直播已結束，連麥一併結束。");
      }
      this.render();
    });
    socket.on("disconnect", () => {
      this.joinedStream = undefined;
      this.requested = false;
      this.active = null;
      if (this.invite || this.stage) this.cleanup("網站連線中斷，已下台。");
      this.render();
    });
    this.render();
  }

  liveStream() {
    const state = this.page?.state();
    return state?.live ? state.stream_id : null;
  }

  // viewer:join 成功後呼叫：登記在線（登入觀眾），並取得目前連麥狀態與自己的申請。
  async joined() {
    const socket = this.page?.socket;
    if (!socket?.connected) return;
    const sid = socket.id;
    const stream = this.liveStream();
    const revision = ++this.activeRevision;
    const current = () => this.page?.socket === socket && socket.connected
      && socket.id === sid && this.liveStream() === stream;
    try {
      const hello = await request(socket, "cohost:hello", {});
      if (!current() || (hello.stream_id ?? null) !== stream) return;
      this.loggedIn = hello.logged_in === true;
      this.requested = hello.requested === true;
      this.joinedStream = stream;
      // 等候 ACK 時可能已收到更新的連麥狀態。
      if (revision === this.activeRevision) {
        this.active = stream && hello.active?.phase === "live" ? {
          stream, name: String(hello.active.name || ""), splitLayout: hello.active.split_layout === true,
        } : null;
      }
    } catch (failure) {
      if (!current()) return;
      if (failure?.code !== "COHOST_DISABLED") this.errorText = mediaErrorMessage(failure);
    }
    this.render();
  }

  async toggleRequest() {
    const stream = this.liveStream();
    if (!stream || this.pending || !this.loggedIn) return;
    this.pending = true;
    this.errorText = "";
    this.notice = false;
    this.render();
    try {
      if (this.requested) {
        await request(this.page.socket, "cohost:cancel", { stream_id: stream });
        this.requested = false;
        this.message = "已取消申請。";
      } else {
        await request(this.page.socket, "cohost:request", { stream_id: stream });
        this.requested = true;
        this.message = "已送出申請，等待主播同意；同意後還要再按一次「上台」才會播出。";
      }
    } catch (failure) {
      this.errorText = mediaErrorMessage(failure);
    } finally {
      this.pending = false;
      this.render();
    }
  }

  invited(data) {
    if (data?.stream_id !== this.liveStream() || typeof data.invite_id !== "string") return;
    if (this.stage) return;
    this.clearTimer(this.timer);
    this.requested = false;
    const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 30;
    this.invite = {
      inviteId: data.invite_id, stream: data.stream_id, hostName: String(data.host_name || "主播"),
      via: data.via, deadline: this.now() + seconds * 1000,
    };
    this.message = "";
    this.errorText = "";
    this.tick();
  }

  tick() {
    if (!this.invite) return;
    if (this.now() >= this.invite.deadline) {
      this.cleanup("邀請已過期。");
      return;
    }
    this.render();
    this.timer = this.setTimer(() => this.tick(), 1000);
  }

  // 「預覽我的鏡頭」與「上台」都在點擊當下要求權限。
  async capture() {
    if (this.media) return this.media;
    if (!this.supported()) throw new Error("這個頁面無法使用鏡頭與麥克風；請用 HTTPS 或 localhost 開啟。");
    const stream = await this.mediaDevices().getUserMedia(GUEST_MEDIA_CONSTRAINTS);
    if (!this.invite && !this.stage) {
      stopTracks(stream);
      return null;
    }
    if (!stream.getVideoTracks().length || !stream.getAudioTracks().length) {
      stopTracks(stream);
      throw new Error("上台需要鏡頭與麥克風，請確認兩者都已連接並允許使用。");
    }
    this.media = stream;
    if (this.el.self) {
      this.el.self.srcObject = stream;
      void this.el.self.play?.()?.catch?.(() => {});
    }
    return stream;
  }

  async preview() {
    if (!this.invite || this.pending) return;
    this.pending = true;
    this.errorText = "";
    this.render();
    try {
      await this.capture();
    } catch (failure) {
      this.errorText = mediaErrorMessage(failure);
    } finally {
      this.pending = false;
      this.render();
    }
  }

  async accept() {
    const invite = this.invite;
    if (!invite || this.pending) return;
    this.pending = true;
    this.errorText = "";
    this.render();
    try {
      const media = await this.capture();
      if (!media || this.invite !== invite) return;
      const result = await request(this.page.socket, "cohost:accept", { invite_id: invite.inviteId });
      if (this.invite !== invite) return;
      this.clearTimer(this.timer);
      this.invite = null;
      this.startStage(result, media);
    } catch (failure) {
      if (this.invite === invite) {
        this.errorText = mediaErrorMessage(failure);
        if (["INVITE_EXPIRED", "GUEST_REQUIRED", "AUTH_REQUIRED"].includes(failure?.code)) this.cleanup(this.errorText);
      }
    } finally {
      this.pending = false;
      this.render();
    }
  }

  startStage(result, media) {
    const stage = { connectionId: result.connection_id, stream: result.stream_id, peer: null, lostTimer: null };
    this.stage = stage;
    this.message = "正在連線到主播…";
    try {
      stage.peer = this.createSession(this.page.configuration(), {
        onIce: (candidate) => { void this.signal(stage, "cohost:ice", { candidate }); },
        onState: (state) => this.peerState(stage, state),
      });
    } catch (failure) {
      void this.leave("failed", mediaErrorMessage(failure));
      return;
    }
    stage.peer.addLocalStream(media);
    const offering = stage.peer.createOffer();
    // 位元率上限排在 offer 之後，encodings 才已產生。
    void stage.peer.limitSenders({ maxBitrate: GUEST_VIDEO_BITRATE_BPS });
    void stage.peer.limitAudio(GUEST_AUDIO_BITRATE_BPS);
    void offering.then((description) => {
      if (description && this.stage === stage) return this.signal(stage, "cohost:offer", { description });
      return undefined;
    }).catch(() => { void this.leave("failed"); });
    this.render();
  }

  signal(stage, event, payload) {
    if (this.stage !== stage) return Promise.resolve();
    return request(this.page.socket, event, {
      stream_id: stage.stream, connection_id: stage.connectionId, ...payload,
    }).catch(() => {});
  }

  peerState(stage, state) {
    if (this.stage !== stage) return;
    if (state === "connected") {
      this.clearTimer(stage.lostTimer);
      stage.lostTimer = null;
      this.message = "你已上台，觀眾看得到你的畫面、聽得到你的聲音。";
      this.render();
    } else if (state === "failed") {
      void this.leave("failed");
    } else if (state === "disconnected" && !stage.lostTimer) {
      stage.lostTimer = this.setTimer(() => {
        if (this.stage === stage && stage.lostTimer) void this.leave("failed");
      }, DISCONNECT_GRACE_MS);
    }
  }

  toggle(kind) {
    const stage = this.stage;
    if (!stage || !this.media) return;
    const tracks = kind === "video" ? this.media.getVideoTracks() : this.media.getAudioTracks();
    if (!tracks.length) return;
    const enabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = enabled;
    void this.signal(stage, "cohost:media", {
      camera_enabled: this.media.getVideoTracks().some((track) => track.enabled),
      mic_enabled: this.media.getAudioTracks().some((track) => track.enabled),
    });
    this.render();
  }

  async decline() {
    const invite = this.invite;
    if (!invite) return;
    this.cleanup("已拒絕邀請。", { notice: false });
    await request(this.page.socket, "cohost:decline", { invite_id: invite.inviteId }).catch(() => {});
  }

  async leave(reason = "ended", message = "") {
    const stage = this.stage;
    if (!stage) return;
    this.cleanup(message || guestEndMessage(reason, "guest"), { notice: false });
    if (this.page?.socket.connected) {
      await request(this.page.socket, "cohost:end", { connection_id: stage.connectionId, reason }).catch(() => {});
    }
  }

  // 停止鏡頭與麥克風、關閉上行；可以重複呼叫。notice：結束原因要不要讓卡片留著顯示（自己下台或拒絕時不用）。
  cleanup(message, { notice = true } = {}) {
    this.clearTimer(this.timer);
    this.timer = null;
    const stage = this.stage;
    this.invite = null;
    this.stage = null;
    if (stage) {
      this.clearTimer(stage.lostTimer);
      stage.peer?.close();
    }
    stopTracks(this.media);
    this.media = null;
    if (this.el.self) this.el.self.srcObject = null;
    if (message !== undefined) this.message = message;
    this.notice = notice && !!message;
    this.render();
  }

  // ===== 畫面 =====

  render() {
    const { el } = this;
    const stream = this.liveStream();
    const live = !!stream;
    const active = this.active?.stream === stream ? this.active : null;
    const canRequest = live && this.loggedIn && this.supported() && !this.invite && !this.stage;
    // 「申請上台」在資訊列（#78）；卡片只在申請中、受邀、上台中，或有結果與錯誤要看時顯示。
    const busy = this.requested || this.pending || !!this.invite || !!this.stage;
    if (el.root) el.root.hidden = !busy && !this.errorText && !(this.notice && this.message);
    if (el.request) {
      el.request.hidden = !this.loggedIn || !live || !!this.invite || !!this.stage;
      el.request.disabled = !canRequest || this.pending;
      el.request.textContent = this.requested ? "取消申請" : "申請上台";
      el.request.setAttribute?.("aria-pressed", String(this.requested));
    }
    if (el.login) el.login.hidden = this.loggedIn || !live;
    if (el.invite) el.invite.hidden = !this.invite;
    if (this.invite) {
      const left = Math.max(0, Math.ceil((this.invite.deadline - this.now()) / 1000));
      const lead = this.invite.via === "request" ? `${this.invite.hostName} 同意了你的申請` : `${this.invite.hostName} 邀請你上台`;
      if (el.inviteText) el.inviteText.textContent = `${lead}。按「上台」後，觀眾才會看到你的畫面、聽到你的聲音。`;
      if (el.inviteTimer) el.inviteTimer.textContent = `剩 ${left} 秒`;
    }
    for (const button of [el.preview, el.accept, el.decline]) if (button) button.disabled = !this.invite || this.pending;
    if (el.preview) el.preview.hidden = !!this.media;
    if (el.self) el.self.hidden = !this.media;
    if (el.stage) el.stage.hidden = !this.stage;
    const camera = this.media?.getVideoTracks().some((track) => track.enabled) ?? true;
    const mic = this.media?.getAudioTracks().some((track) => track.enabled) ?? true;
    if (el.camera) {
      el.camera.textContent = camera ? "關閉鏡頭" : "開啟鏡頭";
      el.camera.setAttribute?.("aria-pressed", String(!camera));
      el.camera.disabled = !this.stage;
    }
    if (el.mic) {
      el.mic.textContent = mic ? "麥克風靜音" : "取消靜音";
      el.mic.setAttribute?.("aria-pressed", String(!mic));
      el.mic.disabled = !this.stage;
    }
    if (el.leave) el.leave.disabled = !this.stage;
    let status = this.message;
    if (!status && live && !this.loggedIn) status = "登入後可以申請上台和主播連麥。";
    if (!status && live && !this.supported()) status = "這個瀏覽器或網址無法使用鏡頭，不能申請上台。";
    if (el.status && el.status.textContent !== status) el.status.textContent = status;
    if (el.error && el.error.textContent !== this.errorText) el.error.textContent = this.errorText;
    if (el.badge) {
      el.badge.hidden = !active;
      el.badge.textContent = active ? `與 ${active.name} 連麥中` : "";
    }
    this.page?.setSplitLayout?.(active?.splitLayout === true ? stream : null);
    this.syncInviteNotice();
  }

  // ===== 即時通知（notify.js） =====

  // 主播邀請或同意申請時一則需要回應的通知：「上台」「先預覽鏡頭」「不要」＋倒數（期限用伺服器給的 expires_in）。
  // 「上台」「不要」直接呼叫上面的 accept／decline（和連麥卡片的按鈕相同）；邀請結束時移除。
  syncInviteNotice() {
    const center = this.notifier();
    if (!center) return;
    const invite = this.invite;
    const key = invite ? `cohost-invite:${invite.inviteId}` : null;
    if (this.inviteKey && this.inviteKey !== key) center.remove(this.inviteKey);
    this.inviteKey = key;
    if (!invite) return;
    center.show({
      key, kind: "action",
      title: invite.via === "request" ? `${invite.hostName} 同意了你的申請` : `${invite.hostName} 邀請你上台`,
      body: "按「上台」後，觀眾才會看到你的畫面、聽到你的聲音。",
      deadline: invite.deadline,
      actions: [
        { label: "上台", primary: true, disabled: this.pending, onClick: () => { void this.accept(); } },
        { label: "先預覽鏡頭", disabled: this.pending || !!this.media, onClick: () => this.previewFromNotice() },
        { label: "不要", disabled: this.pending, onClick: () => { void this.decline(); } },
      ],
    });
  }

  // 「先預覽鏡頭」：捲動到連麥卡片（預覽畫面在那裡），並開始預覽。
  previewFromNotice() {
    this.el.root?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    void this.preview();
  }
}

export function initCohostGuest(doc = globalThis.document, options = {}) {
  const root = doc?.getElementById?.("cohost-guest");
  if (!root) return null;
  const byId = (id) => doc.getElementById(id);
  return new CohostGuest({
    root, request: byId("cohost-request"), login: byId("cohost-login"), status: byId("cohost-guest-status"),
    error: byId("cohost-guest-error"), invite: byId("cohost-invite"), inviteText: byId("cohost-invite-text"),
    inviteTimer: byId("cohost-invite-timer"), preview: byId("cohost-preview"), accept: byId("cohost-accept"),
    decline: byId("cohost-decline"), self: byId("cohost-self"), stage: byId("cohost-stage"),
    camera: byId("cohost-camera"), mic: byId("cohost-mic"), leave: byId("cohost-leave"),
    badge: byId("cohost-live-badge"),
  }, { loggedIn: root.dataset?.loggedIn === "1", ...options });
}

const pageGuest = initCohostGuest(globalThis.document);
if (pageGuest) globalThis.StreamTogetherCohostGuest = pageGuest;
