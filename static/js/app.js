"use strict";

// 僅確認骨架服務可存取；後續階段再加入直播與聊天室事件。
async function checkService() {
  const status = document.getElementById("service-status");
  try {
    const response = await fetch("/health", { cache: "no-store" });
    if (!response.ok) throw new Error("Health check failed");
    const result = await response.json();
    status.textContent = result.status === "ok" ? "本機服務正常。" : "服務狀態異常。";
  } catch {
    status.textContent = "無法確認服務狀態，請檢查終端機後重新整理。";
  }
}

checkService();
