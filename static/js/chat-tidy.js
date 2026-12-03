/** 聊天室整理（PREMIUM-PLAYER.md）：觀看頁與聊天室頁共用，範本的 tidy_chat 會在發言表單標上 data-tidy。
 *
 * 字數（chat.js 照常寫「123 / 200 字」）只在超過 160 字時顯示：這裡標上 data-show，由 premium.css 決定顯示。
 * 連線狀態只在沒連上時顯示，只靠 CSS（chat.js 的 data-connected），不需要程式。
 */

export const COUNT_THRESHOLD = 160;

/** 「123 / 200 字」→ 123（chat.js 寫的格式）；讀不到時當作 0。 */
export function parseCount(text) {
  const match = /^\s*(\d+)\s*\//.exec(text ?? "");
  return match ? Number(match[1]) : 0;
}

export function shouldShowCount(length, threshold = COUNT_THRESHOLD) {
  return length > threshold;
}

/** 跟著字數更新 data-show；回傳 MutationObserver（沒有時是 null）。 */
export function tidyCharacterCount(output, Observer = globalThis.MutationObserver) {
  if (!output) return null;
  const render = () => {
    const show = String(shouldShowCount(parseCount(output.textContent)));
    if (output.dataset.show !== show) output.dataset.show = show;
  };
  render();
  if (typeof Observer !== "function") return null;
  const observer = new Observer(render);
  observer.observe(output, { childList: true, characterData: true, subtree: true });
  return observer;
}

/** 只處理範本標了 data-tidy 的發言表單；訪客沒有表單，什麼都不做。 */
export function initChatTidy(doc = globalThis.document) {
  const form = doc?.getElementById?.("chat-form");
  if (!form || form.dataset?.tidy !== "true") return null;
  return tidyCharacterCount(doc.getElementById("character-count"));
}

initChatTidy();
