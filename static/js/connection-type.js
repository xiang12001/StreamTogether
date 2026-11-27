/** 觀看頁「連線數據」的連線類型（#32）：直連、穿透 NAT，或經 TURN 中繼。
 *
 * 沿用 watch.js 每秒讀到的 getStats 報告（streamtogether:playback-stats 事件），不另外讀取；
 * 依實際選用的 candidate pair 判斷，取代 watch.js 寫入的技術名稱。
 */
import { selectedCandidatePair } from "./webrtc-common.js";

export const STATS_EVENT = "streamtogether:playback-stats";

// 區域網路、回送與鏈路本機位址；看得到私有位址代表沒有穿透 NAT。
const PRIVATE_IPV4 = /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const PRIVATE_IPV6 = /^(?:::1$|fe[89ab]|f[cd])/i;

export function isPrivateAddress(address) {
  return typeof address === "string" && (PRIVATE_IPV4.test(address) || PRIVATE_IPV6.test(address) || address.endsWith(".local"));
}

function crossesNat(candidate) {
  if (candidate?.candidateType === "srflx") return true;
  // prflx 是連線時才發現的位址：同一個區域網路（瀏覽器隱藏了位址）也會出現，有公開位址才算穿透 NAT。
  const address = candidate?.address ?? candidate?.ip;
  return candidate?.candidateType === "prflx" && typeof address === "string" && address !== "" && !isPrivateAddress(address);
}

/** 回傳 { kind, protocol, local, remote }；還沒有選定連線時回傳 null。kind：direct、nat、relay。 */
export function connectionType(report) {
  const pair = selectedCandidatePair(report);
  if (!pair) return null;
  const local = pair.localCandidateId ? report.get(pair.localCandidateId) : null;
  const remote = pair.remoteCandidateId ? report.get(pair.remoteCandidateId) : null;
  if (!local && !remote) return null;
  const relayed = [local, remote].some((candidate) => candidate?.candidateType === "relay");
  const kind = relayed ? "relay" : [local, remote].some(crossesNat) ? "nat" : "direct";
  // 走 TURN 時，瀏覽器到 TURN 伺服器之間用的協定（udp、tcp、tls）比 candidate 的協定有用。
  const protocol = (kind === "relay" ? local?.relayProtocol : null) || local?.protocol || remote?.protocol || null;
  return { kind, protocol, local: local?.candidateType ?? null, remote: remote?.candidateType ?? null };
}

const LABELS = Object.freeze({ direct: "直連", nat: "穿透 NAT", relay: "經 TURN 中繼" });

export function connectionLabel(type) {
  if (!type) return "—";
  const protocol = type.protocol ? `，${type.protocol.toUpperCase()}` : "";
  return `${LABELS[type.kind]}（${type.local ?? "?"}↔${type.remote ?? "?"}${protocol}）`;
}

/** 來回時間（#80）：目前選用的 candidate pair 的 RTT；還沒有資料時回傳 null。 */
export function roundTripMs(report) {
  const seconds = selectedCandidatePair(report)?.currentRoundTripTime;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

export function roundTripLabel(report) {
  const ms = report ? roundTripMs(report) : null;
  if (ms === null) return "—";
  const type = connectionType(report);
  // 經 TURN 又只能走 TCP／TLS 時提醒：TCP 遇到掉封包會整段等重送，延遲明顯變大。
  const tcp = type?.kind === "relay" && ["tcp", "tls"].includes(String(type.protocol).toLowerCase()) ? "（經 TURN 的 TCP，掉封包時會變慢）" : "";
  return `${Math.round(ms)} ms${tcp}`;
}

export function initConnectionType(doc = globalThis.document, target = globalThis.window) {
  const element = doc?.getElementById?.("stat-route");
  if (!element || typeof target?.addEventListener !== "function") return false;
  const rtt = doc.getElementById?.("stat-rtt") || null;
  target.addEventListener(STATS_EVENT, (event) => {
    const text = event.detail ? connectionLabel(connectionType(event.detail)) : "—";
    if (element.textContent !== text) element.textContent = text;
    if (rtt) {
      const value = roundTripLabel(event.detail);
      if (rtt.textContent !== value) rtt.textContent = value;
    }
  });
  return true;
}

initConnectionType();
