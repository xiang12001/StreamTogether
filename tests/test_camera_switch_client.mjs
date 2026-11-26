// #65 前後鏡頭切換：按鈕顯示條件、切換順序（前後 → 下一個鏡頭）、手機不能同時開兩個鏡頭、失敗時換回原本的鏡頭。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CameraSwitch, cameraDevices, nextCameraId, oppositeFacing, switchPlans,
} from "../static/js/camera-switch.js";

const FRONT = { deviceId: "front", facingMode: "user" };
const BACK = { deviceId: "back", facingMode: "environment" };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeTrack({ deviceId, facingMode } = {}) {
  return {
    kind: "video", readyState: "live", enabled: true, onended: null, stopped: false, deviceId,
    getSettings: () => ({ deviceId, ...(facingMode ? { facingMode } : {}) }),
    stop() { this.readyState = "ended"; this.stopped = true; },
  };
}

function fakeStream(track) {
  return { getVideoTracks: () => [track], getTracks: () => [track] };
}

function mediaError(name) {
  return Object.assign(new Error(name), { name });
}

// 預設依 facingMode 或 deviceId 找鏡頭；找不到時丟 OverconstrainedError。open 可以覆寫每一次的結果。
function fakeDevices(cameras, open) {
  const devices = {
    cameras, calls: [], opened: [], listeners: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    async enumerateDevices() {
      return [...this.cameras.map(({ deviceId }) => ({ kind: "videoinput", deviceId })), { kind: "audioinput", deviceId: "mic" }];
    },
    async getUserMedia({ video }) {
      this.calls.push(video);
      const custom = open?.(video, this.calls.length);
      if (custom instanceof Error) throw custom;
      if (custom) return custom;
      const camera = this.cameras.find((item) => (video.facingMode ? item.facingMode === video.facingMode.exact
        : video.deviceId ? item.deviceId === video.deviceId.exact : true));
      if (!camera) throw mediaError("OverconstrainedError");
      const track = fakeTrack(camera);
      this.opened.push(track);
      return fakeStream(track);
    },
  };
  return devices;
}

async function setup({ cameras = [FRONT, BACK], current = cameras[0], open, replace = true, live = "s1" } = {}) {
  const devices = fakeDevices(cameras, open);
  const original = fakeTrack(current);
  const onended = () => {};
  original.onended = onended;
  let camera = original;
  const state = { live, token: 1 };
  const host = {
    replaced: [], lost: [],
    live: () => state.live,
    token: () => state.token,
    camera: () => camera,
    async replaceCamera(stream) {
      host.replaced.push(stream);
      if (!replace) return false;
      const old = camera;
      camera = stream.getVideoTracks()[0];
      old.onended = null;
      old.stop();
      return true;
    },
  };
  const attached = { ...host, lost: (message) => host.lost.push(message) };
  const button = {
    hidden: true, disabled: false, textContent: "", attrs: {}, listeners: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attrs[name] = value; },
  };
  const note = { textContent: "", hidden: true };
  const control = new CameraSwitch({ button, note }, { mediaDevices: () => devices });
  control.attach(attached);
  await flush();
  return {
    control, devices, host, button, note, original, onended, state,
    current: () => camera,
    setLive(value) { state.live = value; control.sync(); },
  };
}

test("鏡頭清單：只算 videoinput；下一個鏡頭循環；先換前後再換下一個鏡頭", () => {
  const list = [{ kind: "videoinput", deviceId: "a" }, { kind: "audioinput", deviceId: "m" }, { kind: "videoinput", deviceId: "b" },
    { kind: "videoinput", deviceId: "c" }];
  assert.equal(cameraDevices(list).length, 3);
  assert.equal(nextCameraId(list, "a"), "b");
  assert.equal(nextCameraId(list, "c"), "a");
  assert.equal(nextCameraId(list, "unknown"), "a");
  assert.equal(nextCameraId(list.slice(0, 2), "a"), null, "只有一個鏡頭");
  assert.equal(nextCameraId([{ kind: "videoinput", deviceId: "" }, { kind: "videoinput", deviceId: "" }], ""), null, "沒有權限時讀不到 deviceId");
  assert.equal(oppositeFacing("user"), "environment");
  assert.equal(oppositeFacing("environment"), "user");
  assert.equal(oppositeFacing(undefined), null);

  const plans = switchPlans(fakeTrack({ deviceId: "a", facingMode: "user" }), list);
  assert.deepEqual(plans.map((plan) => plan.facingMode?.exact ?? plan.deviceId?.exact), ["environment", "b"]);
  assert.equal(plans[0].width.ideal, 1280, "畫質要求與開播時相同");
  assert.equal(plans[0].frameRate.max, 30);
  assert.deepEqual(switchPlans(fakeTrack({ deviceId: "a" }), list).map((plan) => plan.deviceId.exact), ["b"], "電腦鏡頭沒有前後");
});

test("按鈕：直播中且有兩個以上鏡頭才顯示；只有一個鏡頭或沒開播時隱藏；插拔鏡頭時重新數", async () => {
  const idle = await setup({ live: null });
  assert.equal(idle.button.hidden, true, "沒開播時讀不到鏡頭數量");
  idle.setLive("s1");
  await flush();
  assert.equal(idle.button.hidden, false);
  assert.equal(idle.button.textContent, "切換鏡頭");
  assert.equal(idle.button.attrs["aria-label"], "切換前後鏡頭");
  idle.devices.cameras = [FRONT];
  idle.devices.listeners.devicechange();
  await flush();
  assert.equal(idle.button.hidden, true, "拔掉一個鏡頭後隱藏");
  idle.devices.cameras = [FRONT, BACK];
  idle.devices.listeners.devicechange();
  await flush();
  assert.equal(idle.button.hidden, false);
  idle.setLive(null);
  assert.equal(idle.button.hidden, true, "停播後隱藏");

  const single = await setup({ cameras: [FRONT] });
  assert.equal(single.button.hidden, true, "只有一個鏡頭的裝置不顯示");
});

test("切換：前鏡頭換到後鏡頭，再換回前鏡頭；換上後才由 broadcast.js 停止舊的", async () => {
  const f = await setup();
  f.button.listeners.click();
  assert.equal(f.button.disabled, true);
  assert.equal(f.button.textContent, "切換中…");
  await flush();
  assert.equal(f.host.replaced.length, 1);
  assert.equal(f.current().deviceId, "back");
  assert.equal(f.original.stopped, true);
  assert.equal(f.note.textContent, "已切換到後鏡頭。");
  assert.equal(f.note.hidden, false);
  assert.equal(f.button.disabled, false);
  assert.deepEqual(f.devices.calls[0].facingMode, { exact: "environment" });
  await f.control.switchCamera();
  assert.equal(f.current().deviceId, "front");
  assert.equal(f.note.textContent, "已切換到前鏡頭。");
  f.setLive(null);
  assert.equal(f.note.hidden, true, "停播後清掉訊息");
});

test("瀏覽器不支援 facingMode 或回同一個鏡頭時，改用下一個鏡頭", async () => {
  const f = await setup({ cameras: [{ deviceId: "front", facingMode: "user" }, { deviceId: "usb" }] });
  await f.control.switchCamera();
  assert.equal(f.devices.calls.length, 2);
  assert.deepEqual(f.devices.calls[1].deviceId, { exact: "usb" });
  assert.equal(f.current().deviceId, "usb");
  assert.equal(f.note.textContent, "已切換鏡頭。");

  // 不理會 facingMode、又給回同一個鏡頭：停掉那個重複的，再試下一個。
  const same = fakeTrack(FRONT);
  const g = await setup({ open: (video, count) => (count === 1 ? fakeStream(same) : undefined) });
  await g.control.switchCamera();
  assert.equal(same.stopped, true);
  assert.equal(g.current().deviceId, "back");
});

test("找不到其他鏡頭或沒有權限：維持原本的鏡頭，原本的 onended 接回去", async () => {
  const f = await setup({ open: () => mediaError("NotAllowedError") });
  await f.control.switchCamera();
  assert.equal(f.devices.calls.length, 1, "沒有權限就不再試");
  assert.equal(f.host.replaced.length, 0);
  assert.equal(f.original.stopped, false);
  assert.equal(f.original.onended, f.onended);
  assert.equal(f.note.textContent, "沒有鏡頭權限，維持原本的鏡頭。");

  const g = await setup({ open: () => mediaError("NotFoundError") });
  await g.control.switchCamera();
  assert.equal(g.original.stopped, false);
  assert.equal(g.note.textContent, "這個鏡頭無法使用，維持原本的鏡頭。");

  const h = await setup({ cameras: [{ deviceId: "only" }], current: { deviceId: "only" } });
  await h.control.switchCamera();
  assert.equal(h.devices.calls.length, 0);
  assert.equal(h.note.textContent, "找不到其他鏡頭，維持原本的鏡頭。");
});

test("手機不能同時開兩個鏡頭：先關掉原本的再開", async () => {
  let busy = true;
  const f = await setup({ open: () => (busy ? mediaError("NotReadableError") : undefined) });
  const opened = [];
  const original = f.devices.getUserMedia.bind(f.devices);
  f.devices.getUserMedia = async (constraints) => {
    // 原本的鏡頭關掉之後才開得了。
    busy = f.original.readyState !== "ended";
    opened.push(busy);
    return original(constraints);
  };
  await f.control.switchCamera();
  assert.deepEqual(opened, [true, true, false], "兩個設定都被占用，關掉原本的之後第一個就成功");
  assert.equal(f.original.stopped, true);
  assert.equal(f.current().deviceId, "back");
  assert.equal(f.note.textContent, "已切換到後鏡頭。");
});

test("iOS：開新鏡頭時舊的被關掉也不會停播；新的開不了時換回原本的鏡頭，連原本的也開不了才停止直播", async () => {
  // 開新鏡頭時瀏覽器關掉舊的（onended 已先拿掉，不會觸發停播），而且新鏡頭失敗。
  let f;
  f = await setup({
    open: (video) => {
      if (video.deviceId?.exact === "front") return undefined;
      f.original.readyState = "ended";
      return mediaError("NotReadableError");
    },
  });
  await f.control.switchCamera();
  assert.equal(f.host.lost.length, 0);
  assert.equal(f.host.replaced.length, 1, "換回原本的鏡頭");
  assert.equal(f.current().deviceId, "front");
  assert.equal(f.note.textContent, "無法切換到另一個鏡頭，已換回原本的鏡頭。");

  const g = await setup({ open: () => mediaError("NotReadableError") });
  await g.control.switchCamera();
  assert.equal(g.original.stopped, true);
  assert.equal(g.host.replaced.length, 0);
  assert.deepEqual(g.host.lost, ["鏡頭切換失敗，也無法重新開啟原本的鏡頭，直播已停止。請確認裝置後重新開播。"]);
  assert.deepEqual(g.devices.calls.at(-1), { deviceId: { exact: "front" } }, "最後一次只指定原本的鏡頭、不要求畫質");
});

test("切換中停播或換場：新的鏡頭立刻停止，不換上；broadcast.js 拒絕換上時也停止", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pendingTrack = fakeTrack(BACK);
  const f = await setup({ open: () => undefined });
  f.devices.getUserMedia = async () => { await gate; return fakeStream(pendingTrack); };
  const running = f.control.switchCamera();
  await flush();
  f.state.token = 2;
  release();
  await running;
  assert.equal(pendingTrack.stopped, true);
  assert.equal(f.host.replaced.length, 0);
  assert.equal(f.original.stopped, false);

  const g = await setup({ replace: false });
  await g.control.switchCamera();
  assert.equal(g.devices.opened[0].stopped, true);
  assert.equal(g.original.stopped, false);
  assert.equal(g.original.onended, g.onended);
  assert.equal(g.note.textContent, "鏡頭切換失敗，維持原本的鏡頭。");
});

test("頁面：camera-switch.js 在 broadcast.js 之前載入；按鈕預設隱藏；broadcast.js 經掛勾換鏡頭", () => {
  const page = readFileSync(new URL("../templates/broadcast.html", import.meta.url), "utf8");
  assert.ok(page.indexOf("js/camera-switch.js") > 0 && page.indexOf("js/camera-switch.js") < page.indexOf("js/broadcast.js"));
  assert.match(page, /<button id="switch-camera"[^>]*\shidden[\s>]/);
  const script = readFileSync(new URL("../static/js/broadcast.js", import.meta.url), "utf8");
  assert.match(script, /StreamTogetherCameraSwitch\?\.attach\(/);
  assert.match(script, /StreamTogetherCameraSwitch\?\.sync\?\.\(\)/);
  assert.doesNotMatch(script, /getElementById\("switch-camera/, "按鈕只由 camera-switch.js 處理");
});
