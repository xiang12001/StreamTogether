/** 直播分類（#72）：固定清單、線條圖示與標籤。代號與名稱必須和 stream_categories.py 相同。
 *
 * 顏色寫在 categories.css（依 data-category，深淺主題各一組）；這裡只有圖示的路徑。
 * 所有文字以 textContent 寫入；不認得的代號一律當成沒有分類（不顯示標籤）。
 */

const SVG_NS = "http://www.w3.org/2000/svg";

// 圖示沿用全站的線條風格：24×24、無填色、圓角線頭。
export const STREAM_CATEGORIES = Object.freeze([
  { code: "singing", label: "唱歌", icon: ["M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z", "M5 11a7 7 0 0 0 14 0", "M12 18v3", "M9 21h6"] },
  { code: "instrument", label: "樂器演奏", icon: ["M9 18V5l11-2v13", "M3 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0", "M14 16a3 3 0 1 0 6 0a3 3 0 1 0-6 0"] },
  { code: "chatting", label: "聊天", icon: ["M21 12a8 8 0 0 1-11.6 7.1L4 20l1.2-4.4A8 8 0 1 1 21 12z", "M8.5 12h.01", "M12 12h.01", "M15.5 12h.01"] },
  { code: "gaming", label: "遊戲", icon: ["M6 8h12a4 4 0 0 1 4 4v1a4 4 0 0 1-7 2.6L13.6 14h-3.2L9 15.6A4 4 0 0 1 2 13v-1a4 4 0 0 1 4-4z", "M7 10.5v3", "M5.5 12h3", "M16 11h.01", "M18 13h.01"] },
  { code: "learning", label: "學習", icon: ["M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5z", "M4 19a2 2 0 0 0 2 2h13", "M9 7.5h6"] },
  { code: "other", label: "其他", icon: ["M4 4h6v6H4z", "M14 4h6v6h-6z", "M4 14h6v6H4z", "M14 14h6v6h-6z"] },
]);
export const DEFAULT_CATEGORY = "chatting";

export function findCategory(code) {
  return STREAM_CATEGORIES.find((category) => category.code === code) || null;
}

/** 不認得的代號回傳 null。 */
export function normalizeCategory(value) {
  return findCategory(value)?.code ?? null;
}

export function categoryIcon(doc, code, size = 16) {
  const category = findCategory(code);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "category-icon");
  for (const d of category?.icon || []) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** 把元素填成分類標籤（圖示＋名稱）；沒有分類時隱藏。回傳是否顯示。 */
export function fillCategoryTag(node, code, doc = node?.ownerDocument || globalThis.document) {
  if (!node) return false;
  const category = findCategory(code);
  if (!category) {
    node.hidden = true;
    node.replaceChildren?.();
    delete node.dataset?.category;
    return false;
  }
  // 伺服器先畫好的標籤只有文字：第一次補上圖示；分類改變時重畫。
  if (node.dataset.category !== category.code || !node.querySelector?.("svg")) {
    const label = doc.createElement("span");
    label.textContent = category.label;
    node.replaceChildren(categoryIcon(doc, category.code, 14), label);
    node.dataset.category = category.code;
  }
  node.hidden = false;
  return true;
}

/** 每個分類目前有幾場直播。items：[{ live, category }]。 */
export function countByCategory(items) {
  const counts = new Map(STREAM_CATEGORIES.map((category) => [category.code, 0]));
  for (const item of items || []) {
    const code = normalizeCategory(item?.category);
    if (item?.live === true && code) counts.set(code, counts.get(code) + 1);
  }
  return counts;
}

/** 有直播的分類排前面（多的在前），其餘照清單順序。 */
export function orderCategories(counts) {
  return STREAM_CATEGORIES.map((category, index) => ({ ...category, count: counts.get(category.code) || 0, index }))
    .sort((a, b) => (b.count > 0) - (a.count > 0) || b.count - a.count || a.index - b.index);
}

export function countText(count) {
  return count > 0 ? `${count} 個直播中` : "目前沒有直播";
}
