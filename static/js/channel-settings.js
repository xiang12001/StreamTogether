/** 在控制台儲存頻道資料時保留既有 WebRTC；純表單仍可在無 JS 時使用。 */
(() => {
  for (const form of document.querySelectorAll("form[data-channel-details]")) {
    let pending = false;
    let activeRequest = null;
    const status = form.querySelector(".channel-save-status");
    const button = form.querySelector('button[type="submit"]');
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (pending) return;
      pending = true;
      button.disabled = true;
      status.textContent = "正在儲存…";
      status.dataset.error = "false";
      const controller = new AbortController();
      activeRequest = controller;
      try {
        const response = await fetch(form.action, { method: "POST", body: new FormData(form),
          headers: { Accept: "application/json" }, credentials: "same-origin", signal: controller.signal });
        const json = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
        if (!response.ok || !json?.ok) throw new Error(json?.error || "儲存未完成，請確認登入及表單內容後重試。");
        status.textContent = "頻道資料已儲存，直播連線保持中。";
      } catch (error) {
        if (error.name !== "AbortError") {
          status.textContent = error.message || "連線失敗，請稍後重試。";
          status.dataset.error = "true";
        }
      } finally {
        pending = false;
        activeRequest = null;
        button.disabled = false;
      }
    });
    window.addEventListener("pagehide", () => activeRequest?.abort());
  }
})();
