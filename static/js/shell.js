/* 全站外框：帳號選單、畫質選單等 <details data-popover> 的關閉行為。
   展開與鍵盤操作都是瀏覽器原生的；這裡只在按到外面或按 Esc 時收起。沒有 JavaScript 時選單仍可使用。 */
(function initializePopovers() {
  "use strict";
  const SELECTOR = "details[data-popover][open]";

  document.addEventListener("pointerdown", (event) => {
    for (const menu of document.querySelectorAll(SELECTOR)) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const open = document.querySelectorAll(SELECTOR);
    if (!open.length) return;
    // 這次 Esc 只用來收起選單：劇場模式（theater.js）看到 defaultPrevented 就不會一起離開。
    event.preventDefault();
    for (const menu of open) {
      menu.open = false;
      // 焦點在選單內容裡時移回按鈕，不會掉到看不見的元素上。
      const summary = menu.querySelector("summary");
      if (menu.contains(document.activeElement) && document.activeElement !== summary) summary?.focus();
    }
  });
}());
