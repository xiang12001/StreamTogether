// 多房間的本機兩主播實測（docs/MULTIROOM-MYSQL.md 7.3 的自動化部分）：無頭 Chrome、真的 WebRTC，只對本機的網站使用。
// 主播甲的合成畫面是紅色、聲音 440 Hz；主播乙是藍色、880 Hz。每個頻道各一位登入觀眾、一位訪客。
// 檢查：兩位主播同時開播；兩群觀眾的畫面與聲音、首頁目錄的人數、聊天（含重新整理後的歷史）、禮物、投票互不串台；
// 一位主播停播不影響另一個頻道；各頁沒有 JavaScript 例外（含 3D 禮物特效與首頁每 15 秒的自動更新）。
// 結果寫在 <結果資料夾>/multiroom-e2e.json。實體鏡頭、麥克風、手機與跨網路仍要人工驗收。
// 用法（先用 tools/multiroom_local_site.py 以隔離的暫存 SQLite 啟動多房間網站）：
//   node tools/multiroom_e2e.mjs <chrome.exe> http://127.0.0.1:<port> <結果資料夾>
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , chrome, base, outDir] = process.argv;
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = { started: new Date().toISOString(), checks: [], console: {} };
function check(name, ok, detail) {
  results.checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " | " + JSON.stringify(detail)}`);
}

async function launch(port) {
  const profile = mkdtempSync(join(outDir, "profile-"));
  const args = ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--window-size=1280,900", "about:blank"];
  const proc = spawn(chrome, args, { stdio: "ignore" });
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
  return { proc, send, listeners, version: version.Browser };
}

async function openPage(browser, name, scripts = []) {
  const { browserContextId } = await browser.send("Target.createBrowserContext");  // 每頁各自的 cookie（各自的登入）
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const page = { name, console: [], send: (method, params) => browser.send(method, params, sessionId) };
  browser.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Runtime.exceptionThrown") page.console.push(["exception", message.params.exceptionDetails.exception?.description?.slice(0, 200)]);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      page.console.push(["error", message.params.args.map((arg) => arg.value ?? arg.description).join(" ").slice(0, 200)]);
    }
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const source of scripts) await page.send("Page.addScriptToEvaluateOnNewDocument", { source });
  return page;
}

async function evaluate(page, expression) {
  const reply = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (reply.exceptionDetails) throw new Error(`${page.name}: ${reply.exceptionDetails.text} ${reply.exceptionDetails.exception?.description ?? ""}`);
  return reply.result.value;
}

async function waitFor(page, expression, timeout = 20000, interval = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await evaluate(page, expression); if (last) return last; } catch (error) { last = String(error); }
    await sleep(interval);
  }
  throw new Error(`${page.name}: timeout ${expression.slice(0, 120)} (${JSON.stringify(last)?.slice(0, 160)})`);
}

async function navigate(page, path) {
  await page.send("Page.navigate", { url: base + path });
  await sleep(300);
  await waitFor(page, "document.readyState === 'complete'", 30000);
}

async function register(page, username) {
  await navigate(page, "/register");
  await evaluate(page, `(() => { const f = document.querySelector('form[action="/register"]') || document.querySelector('form');
    f.querySelector('[name="username"]').value = ${JSON.stringify(username)};
    for (const n of ['password', 'password_confirm']) f.querySelector('[name="' + n + '"]').value = 'e2e-only-password-123';
    f.submit(); })()`);
  await sleep(600);
  await waitFor(page, "document.readyState === 'complete' && location.pathname !== '/register'", 15000);
}

// 主播頁的合成鏡頭與麥克風：純色畫面（右上角有移動的白色方塊，畫面才會一直變化）與固定頻率的音調。
const hostMedia = (color, frequency) => `(() => {
  const canvas = document.createElement("canvas");
  canvas.width = 640; canvas.height = 360;
  const context = canvas.getContext("2d");
  const draw = () => { context.fillStyle = "${color}"; context.fillRect(0, 0, 640, 360);
    context.fillStyle = "#ffffff"; context.fillRect(Math.floor(Date.now() / 20) % 600, 8, 24, 24); };
  draw(); setInterval(draw, 33);
  const video = canvas.captureStream(30);
  let audio = null;
  navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
    const tracks = [];
    if (constraints.video) tracks.push(video.getVideoTracks()[0].clone());
    if (constraints.audio) {
      if (!audio) {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        oscillator.frequency.value = ${frequency};
        const gain = context.createGain(); gain.gain.value = 0.3;
        audio = context.createMediaStreamDestination();
        oscillator.connect(gain).connect(audio); oscillator.start();
      }
      tracks.push(audio.stream.getAudioTracks()[0].clone());
    }
    return new MediaStream(tracks);
  };
})()`;

const PLAYING = "(() => { const v = document.getElementById('remote-video'); return !!v && v.readyState >= 2 && !v.paused && v.videoWidth > 0; })()";
const COLOR = `(() => { const v = document.getElementById('remote-video'); const c = document.createElement('canvas'); c.width = 32; c.height = 18;
  const x = c.getContext('2d'); x.drawImage(v, 0, 0, 32, 18); const d = x.getImageData(16, 13, 1, 1).data; return [d[0], d[1], d[2]]; })()`;
const FREQUENCY = `(async () => { const v = document.getElementById('remote-video'); const stream = v.srcObject;
  if (!stream || !stream.getAudioTracks().length) return null;
  const context = new AudioContext(); await context.resume(); const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser(); analyser.fftSize = 8192; source.connect(analyser);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const data = new Float32Array(analyser.frequencyBinCount); analyser.getFloatFrequencyData(data);
  let best = 1; for (let i = 2; i < data.length; i += 1) if (data[i] > data[best]) best = i;
  const result = { hz: Math.round(best * context.sampleRate / analyser.fftSize), db: Math.round(data[best]) }; await context.close(); return result; })()`;
const messages = (page) => evaluate(page, "[...document.querySelectorAll('#messages li')].map((li) => li.textContent)");

const browser = await launch(9341);
results.chrome = browser.version;
const pages = {
  hostA: await openPage(browser, "hostA", [hostMedia("#e00000", 440)]),
  hostB: await openPage(browser, "hostB", [hostMedia("#0000e0", 880)]),
  viewerA: await openPage(browser, "viewerA"), viewerB: await openPage(browser, "viewerB"),
  guestA: await openPage(browser, "guestA"), guestB: await openPage(browser, "guestB"),
};
const { hostA, hostB, viewerA, viewerB, guestA, guestB } = pages;
const RUN = Date.now().toString(36).slice(-5);  // 每輪不同的帳號（同一個資料庫可以重跑）
const VIEWER_A = `e2e_viewer_a_${RUN}`;
try {
  for (const [page, name] of [[hostA, `e2e_host_a_${RUN}`], [hostB, `e2e_host_b_${RUN}`], [viewerA, VIEWER_A], [viewerB, `e2e_viewer_b_${RUN}`]]) {
    await register(page, name);
  }
  const slugA = await evaluate(hostA, "fetch('/api/channel/me').then((r) => r.json()).then((j) => j.slug)");
  const slugB = await evaluate(hostB, "fetch('/api/channel/me').then((r) => r.json()).then((j) => j.slug)");
  check("兩位主播各有自己的頻道", slugA && slugB && slugA !== slugB, { slugA, slugB });

  // 1. 兩位主播同時開播（從 /studio 進自己的後台）。
  for (const [page, slug, title] of [[hostA, slugA, "甲的直播"], [hostB, slugB, "乙的直播"]]) {
    await navigate(page, "/studio");
    check(`${page.name} 的 /studio 轉到自己的後台`, await evaluate(page, "location.pathname + location.search") === `/broadcast?channel=${slug}`);
    await waitFor(page, "!!document.getElementById('start-broadcast') && !document.getElementById('start-broadcast').disabled", 30000);
    await evaluate(page, `(() => { const t = document.getElementById('stream-title'); if (t) { t.value = ${JSON.stringify(title)}; t.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`);
    await evaluate(page, "document.getElementById('start-broadcast').click(), true");
    await waitFor(page, "!document.getElementById('stop-broadcast').disabled", 30000);
  }
  check("主播乙開播時，主播甲沒有被停播", await evaluate(hostA, "!document.getElementById('stop-broadcast').disabled"));

  // 2. 兩群觀眾：登入觀眾與訪客各開自己的頻道頁。
  for (const [page, slug] of [[viewerA, slugA], [guestA, slugA], [viewerB, slugB], [guestB, slugB]]) {
    await navigate(page, `/channels/${slug}`);
  }
  for (const page of [viewerA, guestA, viewerB, guestB]) await waitFor(page, PLAYING, 45000);
  await sleep(2500);
  for (const [page, room] of [[viewerA, "A"], [guestA, "A"], [viewerB, "B"], [guestB, "B"]]) {
    const [r, g, b] = await evaluate(page, COLOR);
    const ok = room === "A" ? r > 150 && b < 90 && g < 90 : b > 150 && r < 90 && g < 90;
    check(`${page.name} 看到頻道 ${room} 的畫面（${room === "A" ? "紅" : "藍"}）`, ok, [r, g, b]);
  }
  for (const [page, room] of [[viewerA, "A"], [guestA, "A"], [viewerB, "B"], [guestB, "B"]]) {
    const heard = await evaluate(page, FREQUENCY);
    const expected = room === "A" ? 440 : 880;
    check(`${page.name} 聽到頻道 ${room} 的聲音（${expected} Hz）`, heard && Math.abs(heard.hz - expected) <= 25 && heard.db > -90, heard);
  }
  const listing = await evaluate(guestA, "fetch('/api/channels').then((r) => r.json())");
  const live = Object.fromEntries(listing.items.map((item) => [item.slug, item.viewers]));
  check("首頁目錄列出兩個直播中的頻道，各算自己的觀眾", live[slugA] === 2 && live[slugB] === 2, live);

  // 3. 聊天：各自的頻道看得到，另一個頻道看不到（訪客唯讀也看得到自己頻道的留言）。
  const say = async (page, text) => {
    await waitFor(page, "!!document.getElementById('content') && !document.getElementById('content').disabled", 15000);
    await evaluate(page, `(() => { const input = document.getElementById('content'); input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('chat-form').requestSubmit(); return true; })()`);
  };
  const textA = "甲房留言 " + Date.now();
  const textB = "乙房留言 " + Date.now();
  await say(viewerA, textA);
  await say(viewerB, textB);
  for (const page of [hostA, viewerA, guestA]) {
    await waitFor(page, `[...document.querySelectorAll('#messages li')].some((li) => li.textContent.includes(${JSON.stringify(textA)}))`, 15000);
  }
  for (const page of [hostB, viewerB, guestB]) {
    await waitFor(page, `[...document.querySelectorAll('#messages li')].some((li) => li.textContent.includes(${JSON.stringify(textB)}))`, 15000);
  }
  await sleep(1500);
  for (const page of [hostA, viewerA, guestA]) check(`${page.name} 只看到頻道 A 的留言`, !(await messages(page)).some((t) => t.includes(textB)));
  for (const page of [hostB, viewerB, guestB]) check(`${page.name} 只看到頻道 B 的留言`, !(await messages(page)).some((t) => t.includes(textA)));
  await navigate(guestB, `/channels/${slugB}`);
  await waitFor(guestB, `[...document.querySelectorAll('#messages li')].some((li) => li.textContent.includes(${JSON.stringify(textB)}))`, 15000);
  check("重新整理後的歷史也只有自己的頻道", !(await messages(guestB)).some((t) => t.includes(textA)));
  await waitFor(guestB, PLAYING, 45000);

  // 4. 禮物：送給主播甲的禮物，只出現在頻道 A 的排行榜；點數全站共用。
  await waitFor(viewerA, "!!document.querySelector('#gift-bar button[data-gift=\"rose\"]') && !document.querySelector('#gift-bar button[data-gift=\"rose\"]').disabled", 15000);
  await evaluate(viewerA, "document.querySelector('#gift-bar button[data-gift=\"rose\"]').click(), true");
  await waitFor(hostA, "(document.getElementById('gift-leaderboard')?.textContent || '').includes('" + VIEWER_A + "')", 15000);
  await sleep(1500);
  for (const page of [hostB, viewerB, guestB]) {
    check(`${page.name} 的排行榜沒有頻道 A 的禮物`, !(await evaluate(page, "document.getElementById('gift-leaderboard')?.textContent || ''")).includes(VIEWER_A));
  }
  check("送禮者的餘額扣 10 點", await waitFor(viewerA, "(document.getElementById('gift-balance')?.textContent || '').includes('990')", 10000));
  await sleep(8000);  // 讓禮物特效（含 3D）播完，例外會記在各頁的紀錄裡
  // 第一份禮物只觸發 3D 暖機（平面特效）；暖機後再送兩份，才會走 3D 演出與它的計時器。
  results.giftFxBefore = await evaluate(viewerA, "JSON.stringify(globalThis.StreamTogetherGiftFx?.stats?.() ?? null)");
  for (let index = 0; index < 2; index += 1) {
    await evaluate(viewerA, "document.querySelector('#gift-bar button[data-gift=\"cake\"]').click(), true");
    await sleep(6000);
  }
  results.giftFxAfter = await evaluate(viewerA, "JSON.stringify(globalThis.StreamTogetherGiftFx?.stats?.() ?? null)");
  console.log("giftFx before:", String(results.giftFxBefore).slice(0, 300));
  console.log("giftFx after:", String(results.giftFxAfter).slice(0, 400));

  // 5. 投票：主播甲開投票，只有頻道 A 的觀眾看得到；觀眾甲投票。
  await waitFor(hostA, "!!document.getElementById('poll-create') && !document.getElementById('poll-create').hidden", 15000);
  await evaluate(hostA, `(() => { const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('poll-question-input', '甲房的題目'); set('poll-option-1', '是'); set('poll-option-2', '否');
    document.getElementById('poll-create').requestSubmit(); return true; })()`);
  await waitFor(viewerA, "document.getElementById('poll-question')?.textContent === '甲房的題目'", 15000);
  await waitFor(viewerA, "!!document.querySelector('#poll-options button:not([disabled])')", 15000);
  await evaluate(viewerA, "document.querySelector('#poll-options button:not([disabled])').click(), true");
  await waitFor(hostA, "/1/.test(document.getElementById('poll-total')?.textContent || '')", 15000);
  await sleep(1500);
  for (const page of [hostB, viewerB, guestB]) {
    check(`${page.name} 沒有出現頻道 A 的投票`, (await evaluate(page, "document.getElementById('poll-question')?.textContent || ''")) !== "甲房的題目");
  }
  check("頻道 A 的投票有 1 票", true, await evaluate(hostA, "document.getElementById('poll-total')?.textContent"));

  // 6. 主播甲停播：頻道 B 不受影響。
  await evaluate(hostA, "document.getElementById('stop-broadcast').click(), true");
  await waitFor(hostA, "document.getElementById('stop-broadcast').disabled", 15000);
  await sleep(3000);
  const statusA = await evaluate(guestB, `fetch('/api/live?channel=${slugA}').then((r) => r.json())`);
  const statusB = await evaluate(guestB, `fetch('/api/live?channel=${slugB}').then((r) => r.json())`);
  check("主播甲停播後頻道 A 不是直播中、頻道 B 仍在直播", statusA.live === false && statusB.live === true, { A: statusA.live, B: statusB.live });
  for (const page of [viewerB, guestB]) {
    const [r, g, b] = await evaluate(page, COLOR);
    check(`${page.name} 的畫面在頻道 A 停播後仍是頻道 B`, (await evaluate(page, PLAYING)) && b > 150 && r < 90, [r, g, b]);
  }
  // 7. 首頁目錄每 15 秒自動更新：停在首頁 17 秒，期間不能有例外。
  await navigate(guestA, "/");
  await sleep(17000);
  const exceptions = Object.values(pages).flatMap((page) => page.console.filter(([kind]) => kind === "exception")
    .map(([, text]) => `${page.name}: ${String(text).slice(0, 120)}`));
  check("各頁都沒有 JavaScript 例外（含禮物特效與首頁自動更新）", exceptions.length === 0, exceptions.slice(0, 5));
} catch (error) {
  check("流程完成", false, String(error).slice(0, 400));
} finally {
  for (const [name, page] of Object.entries(pages)) results.console[name] = page.console;
  results.finished = new Date().toISOString();
  results.passed = results.checks.filter((item) => item.ok).length;
  results.failed = results.checks.filter((item) => !item.ok).length;
  writeFileSync(join(outDir, "multiroom-e2e.json"), JSON.stringify(results, null, 2));
  console.log(`checks: ${results.passed} passed, ${results.failed} failed`);
  browser.proc.kill();
  process.exit(results.failed ? 1 : 0);
}
