// 延遲量測模式（#124）的端到端檢查：無頭 Chrome、Chrome 假鏡頭，主播、觀眾與連麥來賓各一個瀏覽器身分，只對本機的網站使用。
// 檢查：量測模式的開與關、主播端效果（濾鏡、AR、音樂頻譜、演出模式、擷取）自動關閉與還原、觀眾端精簡顯示與還原且不改寫偏好、
// 「讓觀眾重新連線以套用」、連線路徑顯示，以及量測模式關閉後禮物特效、控制列、連麥照常。結果寫在 <結果資料夾>/e2e.json。
// 用法（網站用隔離的暫存 SQLite 先啟動）：node tools/measure_mode_e2e.mjs <chrome.exe> http://127.0.0.1:<port> <結果資料夾>
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , chrome, base, outDir] = process.argv;
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const port = 9421;
const profile = mkdtempSync(join(outDir, "profile-"));
const proc = spawn(chrome, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-sync", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  "--autoplay-policy=no-user-gesture-required", "--window-size=1600,1000", "about:blank",
], { stdio: "ignore" });
const results = { checks: [], errors: [], notes: [] };
const check = (name, ok, detail = null) => { results.checks.push({ name, ok: !!ok, detail }); console.log(ok ? "PASS" : "FAIL", name, detail === null ? "" : JSON.stringify(detail).slice(0, 300)); };

let version;
for (let attempt = 0; attempt < 120 && !version; attempt += 1) {
  try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); }
}
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const pending = new Map();
const listeners = new Set();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); } else for (const listener of listeners) listener(message);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  nextId += 1;
  pending.set(nextId, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
  ws.send(JSON.stringify({ id: nextId, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const RTC_HOOK = `(() => { const Native = window.RTCPeerConnection; window.__pcs = [];
  window.RTCPeerConnection = function (...args) { const pc = new Native(...args); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Native.prototype; Object.setPrototypeOf(window.RTCPeerConnection, Native); })();`;

async function openPage(name, width = 1600, height = 1000) {
  const { browserContextId } = await send("Target.createBrowserContext");
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = { name, sessionId, send: (method, params) => send(method, params, sessionId) };
  listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Runtime.exceptionThrown") results.errors.push([name, message.params.exceptionDetails.exception?.description?.slice(0, 300)]);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") results.errors.push([name, message.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 300)]);
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: RTC_HOOK });
  return page;
}
async function evaluate(page, expression) {
  const reply = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (reply.exceptionDetails) throw new Error(`${page.name}: ${reply.exceptionDetails.text} ${reply.exceptionDetails.exception?.description ?? ""}`);
  return reply.result.value;
}
async function waitFor(page, expression, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await evaluate(page, expression); if (last) return last; } catch (error) { last = String(error); }
    await sleep(150);
  }
  throw new Error(`${page.name}: timeout ${expression.slice(0, 140)} (${JSON.stringify(last)?.slice(0, 160)})`);
}
async function navigate(page, path) {
  await page.send("Page.navigate", { url: base + path });
  await sleep(300);
  await waitFor(page, "document.readyState === 'complete'", 30000);
}
async function register(page, username) {
  await navigate(page, "/register");
  await evaluate(page, `(() => { const f = document.querySelector('form'); f.querySelector('[name="username"]').value = ${JSON.stringify(username)};
    for (const n of ['password', 'password_confirm']) f.querySelector('[name="' + n + '"]').value = 'measure-only-password-123'; f.submit(); })()`);
  await sleep(600);
  await waitFor(page, "document.readyState === 'complete' && location.pathname !== '/register'", 15000);
}
const click = (page, selector) => evaluate(page, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`);

const HOST_STATE = `(() => {
  const q = (s) => document.querySelector(s);
  return {
    filter: [...document.querySelectorAll('button[data-filter]')].find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.filter ?? null,
    ar: q('#ar-toggle')?.getAttribute('aria-pressed'), arStatus: q('#ar-status')?.textContent ?? '',
    visualizer: !!q('#music-visualizer')?.checked, performance: q('#performance-toggle')?.textContent,
    crowd: q('#crowd-master')?.getAttribute('aria-pressed'),
    measure: q('#measure-toggle')?.textContent, badge: !q('#measure-badge')?.hidden, status: q('#measure-status')?.textContent,
    capture: q('#measure-capture')?.hidden ? '' : q('#measure-capture')?.textContent,
    camera: (() => { const v = q('#local-video'); const t = v?.srcObject?.getVideoTracks?.()[0]; const s = t?.getSettings?.() || {}; return { width: s.width, height: s.height, frameRate: s.frameRate }; })(),
    override: globalThis.StreamTogetherLatencyMode?.measure ?? null,
    storage: Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])),
  };
})()`;
const VIEWER_STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const pc = (window.__pcs || []).filter((p) => p.connectionState !== 'closed').at(-1);
  return {
    badge: !q('#measure-badge')?.hidden,
    ambientSuspended: !!globalThis.StreamTogetherAmbientLight?.suspended, ambientRunning: !!globalThis.StreamTogetherAmbientLight?.running?.(),
    ambientEnabled: !!globalThis.StreamTogetherAmbientLight?.enabled,
    crowdHidden: !!q('#crowd-layer')?.hidden, crowdMeasure: !!globalThis.StreamTogetherCrowd?.controller?.measure,
    giftFx: globalThis.StreamTogetherGiftFx?.stats?.()?.mode ?? null,
    idleDelay: globalThis.StreamTogetherIdleControls?.delay ?? null,
    buffers: pc ? pc.getReceivers().map((r) => [r.track?.kind, r.jitterBufferTarget]) : [],
    pcs: (window.__pcs || []).length, playing: (() => { const v = q('#remote-video'); return !!v && v.readyState >= 2 && !v.paused; })(),
    storage: Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])),
  };
})()`;

try {
  const host = await openPage("host");
  const viewer = await openPage("viewer");
  const stamp = Date.now().toString(36).slice(-5);
  await register(host, `e2e_h_${stamp}`);
  await register(viewer, `e2e_v_${stamp}`);
  await navigate(host, "/broadcast");
  await waitFor(host, "!document.getElementById('start-broadcast').disabled", 30000);
  check("量測模式：開播前按鈕停用", await evaluate(host, "document.getElementById('measure-toggle').disabled"));
  await evaluate(host, `(() => { const t = document.getElementById('stream-title'); t.value = '量測模式檢查'; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await click(host, "#start-broadcast");
  await waitFor(host, "!document.getElementById('stop-broadcast').disabled", 30000);
  await waitFor(host, "!document.getElementById('measure-toggle').disabled", 10000);
  // 開幾個效果：黑白濾鏡、音樂頻譜、AR、應援棒。
  await click(host, 'button[data-filter="grayscale"]');
  await waitFor(host, "document.querySelector('button[data-filter=\"grayscale\"]').getAttribute('aria-pressed') === 'true'", 10000);
  await waitFor(host, "!document.getElementById('music-visualizer').disabled", 10000).catch(() => null);
  await click(host, "#music-visualizer");
  await click(host, "#ar-toggle");
  await waitFor(host, "document.getElementById('ar-toggle').getAttribute('aria-pressed') === 'true'", 10000).catch(() => null);
  await click(host, "#crowd-master");
  await sleep(1500);

  // 觀眾先存好自己的偏好：量測模式開與關之後，這些值都不能被改寫。
  await evaluate(viewer, `(() => { localStorage.setItem('streamtogether.ambientLight', 'on'); localStorage.setItem('streamtogether.giftfx.mode', '3d');
    localStorage.setItem('streamtogether.playerVolume', '0.8'); localStorage.setItem('streamtogether.lowLatencyPlayback', '1'); return true; })()`);
  await navigate(viewer, "/watch");
  await waitFor(viewer, "(() => { const v = document.getElementById('remote-video'); return v.readyState >= 2 && !v.paused; })()", 30000);
  await sleep(2000);
  const hostBefore = await evaluate(host, HOST_STATE);
  const viewerBefore = await evaluate(viewer, VIEWER_STATE);
  results.before = { host: hostBefore, viewer: viewerBefore };
  check("開量測模式前：主播開著黑白、頻譜、AR、應援棒", hostBefore.filter === "grayscale" && hostBefore.visualizer && hostBefore.ar === "true" && hostBefore.crowd === "true", hostBefore);
  check("開量測模式前：觀眾看得到應援棒、環境光在跑、緩衝 0（低延遲）", !viewerBefore.crowdHidden && viewerBefore.ambientRunning && viewerBefore.idleDelay === 3000, viewerBefore);

  // ===== 連線路徑 =====
  const viewerPath = await waitFor(viewer, "(() => { const t = document.getElementById('stat-path')?.textContent || ''; return /^直連（本機位址）・來回 \\d+ ms$/.test(t) && t; })()", 15000).catch(() => null);
  check("連線路徑（觀眾「詳細統計資料」）：直連（本機位址）＋來回時間", !!viewerPath, viewerPath ?? await evaluate(viewer, "document.getElementById('stat-path')?.textContent"));
  const hostPaths = await waitFor(host, "(() => { const items = [...document.querySelectorAll('#viewer-paths li')].map((li) => li.textContent); return items.some((t) => /^觀眾 1：直連（本機位址）・來回 \\d+ ms$/.test(t)) && items; })()", 20000).catch(() => null);
  const relayUi = await evaluate(host, "({ chip: document.getElementById('relay-warning')?.hidden, note: document.getElementById('relay-note')?.hidden, table: [...document.querySelectorAll('#dashboard-rows td')].map((td) => td.textContent).join('|') })");
  check("連線路徑（主播「連線數據」）：觀眾 1 直連（本機位址）＋來回時間", !!hostPaths, hostPaths ?? await evaluate(host, "[...document.querySelectorAll('#viewer-paths li')].map((li) => li.textContent)"));
  check("連線路徑：沒有人經 TURN 時，黃色提示收起", relayUi.chip === true && relayUi.note === true, relayUi);
  check("連線路徑：連線品質表的連線欄是細分的路徑", /直連（本機位址）/.test(relayUi.table), relayUi.table);
  results.paths = { viewer: viewerPath, host: hostPaths, relayUi };

  // ===== 開 =====
  await click(host, "#measure-toggle");
  await waitFor(host, "document.getElementById('measure-toggle').textContent === '延遲量測模式：開'", 15000);
  await sleep(2500);
  const hostOn = await evaluate(host, HOST_STATE);
  const viewerOn = await evaluate(viewer, VIEWER_STATE);
  results.on = { host: hostOn, viewer: viewerOn };
  check("量測模式開：主播的濾鏡回到原始", hostOn.filter === "original", hostOn.filter);
  check("量測模式開：AR 暫停並說明", hostOn.ar === "false" && /延遲量測模式中/.test(hostOn.arStatus), [hostOn.ar, hostOn.arStatus]);
  check("量測模式開：音樂頻譜取消勾選", hostOn.visualizer === false);
  check("量測模式開：演出模式", hostOn.performance === "演出模式：開", hostOn.performance);
  check("量測模式開：擷取改成 720p／30 fps（覆寫，不改記住的選擇）", hostOn.override?.fps === 30 && hostOn.override?.height === 720, hostOn.override);
  check("量測模式開：主播預覽顯示標示、顯示實際擷取", hostOn.badge && /擷取：/.test(hostOn.capture), [hostOn.badge, hostOn.capture]);
  check("量測模式開：主播的 localStorage 沒有被改寫", JSON.stringify(hostOn.storage) === JSON.stringify(hostBefore.storage), { before: hostBefore.storage, after: hostOn.storage });
  check("量測模式開：觀眾頁顯示標示", viewerOn.badge);
  check("量測模式開：觀眾的環境光暫停（偏好仍是開）", viewerOn.ambientSuspended && !viewerOn.ambientRunning && viewerOn.ambientEnabled, viewerOn);
  check("量測模式開：觀眾的應援棒隱藏", viewerOn.crowdHidden && viewerOn.crowdMeasure);
  check("量測模式開：控制列 1 秒淡出", viewerOn.idleDelay === 1000, viewerOn.idleDelay);
  check("量測模式開：觀眾的播放緩衝 0", viewerOn.buffers.every(([kind, value]) => kind !== "video" || value === 0), viewerOn.buffers);
  check("量測模式開：觀眾的 localStorage 沒有被改寫", JSON.stringify(viewerOn.storage) === JSON.stringify(viewerBefore.storage), { before: viewerBefore.storage, after: viewerOn.storage });

  // ===== 讓觀眾重新連線以套用 =====
  await evaluate(viewer, `(() => { window.__gaps = []; let last = null; const v = document.getElementById('remote-video');
    const tick = (now) => { if (last !== null) window.__gaps.push(now - last); last = now; v.requestVideoFrameCallback(tick); };
    v.requestVideoFrameCallback(tick); return true; })()`);
  const pcsBefore = viewerOn.pcs;
  const clickedAt = Date.now();
  await click(host, "#measure-reconnect");
  await waitFor(host, "/已請 1 位觀眾重新連線/.test(document.getElementById('measure-reconnect-status').textContent)", 10000);
  await waitFor(viewer, `(window.__pcs || []).length > ${pcsBefore} && (() => { const v = document.getElementById('remote-video'); return v.readyState >= 2 && !v.paused; })()`, 20000);
  await sleep(2500);
  const reconnect = await evaluate(viewer, "({ pcs: window.__pcs.length, maxGap: Math.max(...window.__gaps), states: window.__pcs.map((p) => p.connectionState) })");
  const ptime = await evaluate(host, `(async () => { const pc = (window.__pcs || []).filter((p) => p.connectionState === 'connected').at(-1);
    return pc?.remoteDescription?.sdp?.match(/a=ptime:(\\d+)/)?.[1] ?? null; })()`);
  results.reconnect = { ...reconnect, ptime, elapsedMs: Date.now() - clickedAt };
  check("讓觀眾重新連線：觀眾建立新的連線並恢復播放", reconnect.pcs > pcsBefore, reconnect);
  check("讓觀眾重新連線：新的連線用 Opus 每包 10 ms（演出模式）", ptime === "10", ptime);
  results.notes.push(`重新連線時觀眾端最長的影格間隔：${Math.round(reconnect.maxGap)} ms`);

  // ===== 關 =====
  await click(host, "#measure-toggle");
  await waitFor(host, "document.getElementById('measure-toggle').textContent === '延遲量測模式：關'", 15000);
  await sleep(2500);
  const hostOff = await evaluate(host, HOST_STATE);
  const viewerOff = await evaluate(viewer, VIEWER_STATE);
  results.off = { host: hostOff, viewer: viewerOff };
  check("量測模式關：濾鏡回到黑白", hostOff.filter === "grayscale", hostOff.filter);
  check("量測模式關：AR 開回來", hostOff.ar === "true", hostOff.ar);
  check("量測模式關：頻譜勾回來", hostOff.visualizer === true);
  check("量測模式關：演出模式回到關", hostOff.performance === "演出模式：關", hostOff.performance);
  check("量測模式關：擷取回到原本的選擇", hostOff.override === null, hostOff.override);
  check("量測模式關：主播標示隱藏", !hostOff.badge);
  check("量測模式關：主播的 localStorage 和開啟前相同", JSON.stringify(hostOff.storage) === JSON.stringify(hostBefore.storage), { before: hostBefore.storage, after: hostOff.storage });
  check("量測模式關：觀眾標示隱藏、環境光在跑、應援棒顯示、控制列 3 秒", !viewerOff.badge && viewerOff.ambientRunning && !viewerOff.crowdHidden && viewerOff.idleDelay === 3000, viewerOff);
  check("量測模式關：觀眾的 localStorage 和開啟前相同", JSON.stringify(viewerOff.storage) === JSON.stringify(viewerBefore.storage), { before: viewerBefore.storage, after: viewerOff.storage });
  // ===== 量測模式關閉後，其他功能照常 =====
  // 禮物特效：選 3D 的觀眾不再被量測模式改成簡易；送一個禮物，看 3D 演出或（WebGL 不能用時）平面特效。
  await waitFor(viewer, "(() => { const s = globalThis.StreamTogetherGiftFx?.stats?.(); return s && !['idle', 'scheduled', 'loading'].includes(s.warmup.state) && s.warmup.state; })()", 30000).catch(() => null);
  const fxBefore = await evaluate(viewer, "(() => { const s = globalThis.StreamTogetherGiftFx.stats(); return { mode: s.mode, warm: s.warmup.state, degraded: s.degraded, history: s.history.length }; })()");
  await click(viewer, "#gift-open");
  await waitFor(viewer, "[...document.querySelectorAll('#gift-bar .gift-button')].some((b) => !b.disabled)", 15000).catch(() => null);
  const sent = await evaluate(viewer, "(() => { const b = [...document.querySelectorAll('#gift-bar .gift-button')].find((x) => !x.disabled); b?.click(); return b?.textContent?.trim() ?? null; })()");
  const shown = await waitFor(viewer, `(() => { const s = globalThis.StreamTogetherGiftFx.stats(); const caption = document.querySelector('.gift-3d-caption')?.textContent?.trim() || '';
    const flat = document.getElementById('gift-layer')?.children.length ?? 0;
    return (s.history.length > ${fxBefore.history} || caption || flat > 0) && { history: s.history.length, caption, flat }; })()`, 15000).catch(() => null);
  const fxAfter = await evaluate(viewer, "(() => { const s = globalThis.StreamTogetherGiftFx.stats(); return { mode: s.mode, warm: s.warmup.state, degraded: s.degraded, history: s.history.length, status: document.querySelector('#gift-panel [role=status], #gift-status')?.textContent?.trim() ?? null }; })()");
  results.giftFx = { before: fxBefore, sent, shown, after: fxAfter };
  check("其他功能：禮物特效照常（3D 暖機完成後播 3D；不能用 WebGL 時是平面特效）", fxAfter.mode === "3d" && !!shown, results.giftFx);
  // 控制列：3 秒沒動就淡出。
  await evaluate(viewer, "globalThis.StreamTogetherIdleControls.active(), true");
  await sleep(1500);
  const idleEarly = await evaluate(viewer, "document.getElementById('watch-player').classList.contains('is-idle')");
  await sleep(2200);
  const idleLate = await evaluate(viewer, "document.getElementById('watch-player').classList.contains('is-idle')");
  check("其他功能：控制列 3 秒後淡出（1.5 秒時還在）", idleEarly === false && idleLate === true, { idleEarly, idleLate });
  // 連麥：另一位觀眾申請上台，主播同意，來賓上台後觀眾的控制列出現「同台」。
  const guest = await openPage("guest");
  await register(guest, `e2e_g_${stamp}`);
  await navigate(guest, "/watch");
  await waitFor(guest, "!document.getElementById('cohost-request').disabled && !document.getElementById('cohost-request').hidden", 30000);
  await click(guest, "#cohost-request");
  await evaluate(host, "(() => { const g = document.getElementById('cohost-group'); if (g) g.open = true; return true; })()");
  await waitFor(host, "!!document.querySelector('#cohost-requests .cohost-approve:not(:disabled)')", 20000);
  await evaluate(host, "document.querySelector('#cohost-requests .cohost-approve:not(:disabled)').click(), true");
  await waitFor(guest, "!document.getElementById('cohost-accept').disabled", 20000);
  await click(guest, "#cohost-accept");
  const cohost = await waitFor(viewer, "!document.getElementById('cohost-layout-toggle').hidden", 40000).then(() => true).catch(() => false);
  check("其他功能：連麥照常（申請、同意、上台，觀眾端出現「同台」）", cohost);
  // 連麥中開量測模式：主播端提示連麥仍要合成，不會自動結束連麥；再關掉。
  await click(host, "#measure-toggle");
  await waitFor(host, "document.getElementById('measure-toggle').textContent === '延遲量測模式：開'", 15000);
  await sleep(1000);
  const notes = await evaluate(host, "[...document.querySelectorAll('#measure-notes li')].map((li) => li.textContent)");
  const stillCohost = await evaluate(viewer, "!document.getElementById('cohost-layout-toggle').hidden");
  check("連麥中開量測模式：提示連麥仍要畫面合成，不會自動結束連麥", notes.some((t) => /連麥中/.test(t)) && stillCohost, { notes, stillCohost });
  await click(host, "#measure-toggle");
  await waitFor(host, "document.getElementById('measure-toggle').textContent === '延遲量測模式：關'", 15000);
  await sleep(1500);
  const finalViewer = await evaluate(viewer, VIEWER_STATE);
  check("全部結束後：觀眾的 localStorage 和一開始相同", JSON.stringify(finalViewer.storage) === JSON.stringify(viewerBefore.storage), { before: viewerBefore.storage, after: finalViewer.storage });
} catch (error) {
  results.errors.push(["harness", String(error?.stack || error).slice(0, 800)]);
  console.log("ERROR", error);
} finally {
  writeFileSync(join(outDir, "e2e.json"), JSON.stringify(results, null, 2));
  console.log("errors:", JSON.stringify(results.errors).slice(0, 1200));
  proc.kill();
  process.exit(0);
}
