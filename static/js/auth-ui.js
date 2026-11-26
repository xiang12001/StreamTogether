/** 登入、註冊頁（#78）：密碼欄的「顯示密碼」按鈕。只切換輸入框的 type，不碰表單送出。
 *
 * 按鈕預設 hidden：JavaScript 沒載入時不出現沒有作用的按鈕。不 import 其他檔案。
 */
export class PasswordToggle {
  constructor(button, input) {
    this.button = button;
    this.input = input;
    button.hidden = false;
    button.addEventListener("click", () => this.toggle());
    this.render();
  }

  get visible() {
    return this.input.type === "text";
  }

  toggle() {
    this.input.type = this.visible ? "password" : "text";
    this.render();
    this.input.focus?.();
  }

  render() {
    const visible = this.visible;
    this.button.textContent = visible ? "隱藏密碼" : "顯示密碼";
    this.button.setAttribute("aria-pressed", String(visible));
  }
}

export function initPasswordToggles(doc = globalThis.document) {
  const toggles = [];
  for (const button of doc?.querySelectorAll?.(".password-toggle[aria-controls]") || []) {
    const input = doc.getElementById(button.getAttribute("aria-controls"));
    if (input?.type === "password") toggles.push(new PasswordToggle(button, input));
  }
  // 離開頁面前改回密碼欄，瀏覽器的「上一頁」快取不會留下明碼顯示。
  globalThis.addEventListener?.("pagehide", () => {
    for (const toggle of toggles) {
      toggle.input.type = "password";
      toggle.render();
    }
  });
  return toggles;
}

initPasswordToggles();
