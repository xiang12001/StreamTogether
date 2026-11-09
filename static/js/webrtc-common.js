// 影音共用工具：每個 PeerSession 只服務一位觀眾，不共用 ICE 等待佇列。
export async function loadIce() {
  const response = await fetch("/api/ice", { cache: "no-store" });
  if (!response.ok) throw new Error("無法讀取影音網路設定，請重新整理。");
  const configuration = await response.json();
  if (!Array.isArray(configuration.iceServers)) throw new Error("影音網路設定格式不正確。");
  return configuration;
}

export function request(socket, event, payload) {
  return new Promise((resolve, reject) => {
    if (!socket.connected) return reject(new Error("網站連線已中斷，請等待重新連線。"));
    socket.timeout(7000).emit(event, payload, (error, response) => {
      if (error) {
        const timeout = new Error("伺服器未確認影音操作，請重新連線後再試。");
        timeout.code = "ACK_TIMEOUT";
        reject(timeout);
      } else if (!response?.ok) {
        reject(new Error(response?.error || "影音操作未能完成。"));
      } else {
        resolve(response);
      }
    });
  });
}

export function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) {
    track.onended = null;
    track.stop();
  }
}

export function mediaErrorMessage(error) {
  const messages = {
    NotAllowedError: "攝影機或麥克風權限被拒絕；請在 Chrome 網站權限允許後再試。",
    NotFoundError: "找不到攝影機或麥克風，請確認裝置已連接。",
    NotReadableError: "無法讀取攝影機或麥克風；請關閉可能占用裝置的其他軟體。",
    OverconstrainedError: "目前裝置不支援要求的影音設定。",
    SecurityError: "此頁面無法存取影音裝置，請使用 localhost 或 HTTPS。",
    AbortError: "影音裝置啟動中斷，請重新嘗試。",
  };
  return messages[error?.name] || error?.message || "影音連線失敗，請重新嘗試。";
}

export class PeerSession {
  constructor(configuration, { onIce, onState, onTrack, PeerConnection = globalThis.RTCPeerConnection } = {}) {
    this.pc = new PeerConnection(configuration);
    this.closed = false;
    this.pendingCandidates = [];
    this.operations = Promise.resolve();
    this.pc.onicecandidate = ({ candidate }) => {
      if (!this.closed) onIce?.(candidate ? candidate.toJSON() : null);
    };
    this.pc.onconnectionstatechange = () => {
      if (!this.closed) onState?.(this.pc.connectionState);
    };
    this.pc.ontrack = (event) => { if (!this.closed) onTrack?.(event); };
  }

  enqueue(operation) {
    const result = this.operations.then(() => this.closed ? null : operation());
    this.operations = result.catch(() => {});
    return result;
  }

  addLocalStream(stream) {
    if (!this.closed) for (const track of stream.getTracks()) this.pc.addTrack(track, stream);
  }

  async setRemote(description) {
    await this.pc.setRemoteDescription(description);
    if (this.closed) return;
    for (const candidate of this.pendingCandidates.splice(0)) {
      if (this.closed) return;
      await this.pc.addIceCandidate(candidate);
    }
  }

  createOffer() {
    return this.enqueue(async () => {
      const offer = await this.pc.createOffer();
      if (this.closed) return null;
      await this.pc.setLocalDescription(offer);
      return this.closed ? null : { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp };
    });
  }

  answerOffer(description) {
    return this.enqueue(async () => {
      await this.setRemote(description);
      if (this.closed) return null;
      const answer = await this.pc.createAnswer();
      if (this.closed) return null;
      await this.pc.setLocalDescription(answer);
      return this.closed ? null : { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp };
    });
  }

  applyAnswer(description) {
    return this.enqueue(() => this.setRemote(description));
  }

  addCandidate(candidate) {
    if (this.closed) return Promise.resolve();
    if (!this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return Promise.resolve();
    }
    return this.enqueue(() => this.pc.addIceCandidate(candidate));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingCandidates.length = 0;
    this.pc.onicecandidate = null;
    this.pc.onconnectionstatechange = null;
    this.pc.ontrack = null;
    this.pc.close();
  }
}
