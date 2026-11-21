/* 全站主題：只保存顯示偏好，不讀取帳號、Token 或直播資料。 */
(function initializePlatformTheme() {
  "use strict";
  const key = "streamtogether.theme";
  const root = document.documentElement;
  const toggle = document.getElementById("theme-toggle");
  const system = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const valid = (value) => value === "dark" || value === "light";
  let preference = null;
  try {
    const stored = window.localStorage.getItem(key);
    if (valid(stored)) preference = stored;
  } catch (_) { /* 私密瀏覽或儲存被停用時，仍可在本頁切換。 */ }

  function render() {
    const theme = preference || (system ? (system.matches ? "dark" : "light") : "dark");
    root.dataset.theme = theme;
    if (!toggle) return;
    toggle.textContent = theme === "dark" ? "☀ 淺色" : "☾ 深色";
    toggle.setAttribute("aria-label", theme === "dark" ? "切換為淺色模式" : "切換為深色模式");
    toggle.setAttribute("aria-pressed", String(theme === "dark"));
    toggle.hidden = false;
  }

  if (toggle) toggle.addEventListener("click", () => {
    preference = root.dataset.theme === "dark" ? "light" : "dark";
    try { window.localStorage.setItem(key, preference); } catch (_) { /* 不阻擋顯示。 */ }
    render();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== null) return;
    // 其他分頁清除偏好時，回到作業系統設定；不信任任意儲存字串。
    preference = valid(event.newValue) ? event.newValue : null;
    render();
  });
  if (system) {
    if (typeof system.addEventListener === "function") system.addEventListener("change", render);
    else if (typeof system.addListener === "function") system.addListener(render);
  }
  // 各頁保留既有播放器根節點 id，略過導覽連結使用實際的 main。
  const main = document.querySelector("main");
  const skip = document.getElementById("skip-navigation");
  if (main && skip) {
    if (!main.id) main.id = "main-content";
    skip.setAttribute("href", "#" + main.id);
    if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
  }
  render();
}());

/* 圖片備援只切換同一個 DOM 占位，不更換 src，不發出第二次圖片請求。 */
(function initializeChannelImageFallbacks() {
  "use strict";
  const key = Symbol.for("streamtogether.channel-image-fallbacks");
  if (document[key]) { document[key](); return; }

  function update(image, failed) {
    if (!image?.matches?.("img[data-channel-image]")) return;
    image.hidden = failed;
    const placeholder = image.parentElement.querySelector(".channel-image-fallback");
    if (placeholder) placeholder.setAttribute("aria-hidden", String(!failed));
  }

  function scan() {
    // defer 執行前已發生的 404／解碼錯誤不會再送事件，必須檢查完成狀態。
    for (const image of document.querySelectorAll("img[data-channel-image]")) {
      if (image.complete) update(image, image.naturalWidth === 0);
    }
  }

  // load/error 不冒泡，capture 同時涵蓋 SSR 與稍後插入的目錄卡片。
  document.addEventListener("error", (event) => update(event.target, true), true);
  document.addEventListener("load", (event) => update(event.target, event.target?.naturalWidth === 0), true);
  Object.defineProperty(document, key, { value: scan });
  scan();
}());
