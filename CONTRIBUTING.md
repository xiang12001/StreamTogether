# StreamTogether 團隊協作

先閱讀 [AGENTS.md](AGENTS.md)、[README.md](README.md)；使用 Claude 時也閱讀 [CLAUDE.md](CLAUDE.md)。本文件適用三位組員與協助開發的程式代理。

## 取得專案與本機設定

1. 儲存庫擁有者在 GitHub 的 Settings → Collaborators → Add people 邀請另外兩位組員；對方接受邀請後才能存取 Private 儲存庫。只透過 GitHub 帳號授權，不共用密碼或 Token。
2. Windows 安裝 [Git for Windows](https://git-scm.com/install/windows) 及 Python 3.11 以上，使用自己的 GitHub 帳號 clone 儲存庫，再用 VS Code 開啟該資料夾。
3. 依 README 建立個人的 `.venv` 與 `.env`，產生自己的本機 SECRET_KEY，使用 SQLite 啟動及測試。本機設定、測試帳號及聊天資料不從正式 VM 或其他組員電腦複製。
4. clone 不包含 `.env`、`.venv`、SQLite、MySQL 備份或正式機密，這是預期行為。正式 VM 設定與程式碼分開管理。

## 分支與審查

每項工作先從最新 main 建立不同分支，例如 `feature/chat-ui`、`fix/viewer-reconnect`、`docs/demo-checklist`。Codex 與 Claude 同時開發時，使用不同分支及不同 clone 或 Git worktree，避免兩個工具同時寫同一份工作目錄。

```powershell
git switch main
git pull --ff-only
git switch -c feature/你的工作名稱
```

完成一個可審查的變更後，以明確檔案路徑加入暫存區，檢查差異並建立 Commit。以下路徑需換成此次實際修改的檔案：

```powershell
git add -- 實際修改的檔案路徑
git diff --cached --stat
git diff --cached
git diff --cached --check
git commit -m "Describe the change"
git push -u origin HEAD
```

Push 前先完成下方安全檢查，並依當次任務取得必要確認。到 GitHub 提出 Pull Request，說明問題、變更行為、測試結果及仍需人工驗收的項目，由另一位組員審查後合併。main 不 force push；既有歷史不重寫。儲存庫是 Private 仍不能提交任何機密。

## 測試與提交前檢查

Python 測試使用隔離 SQLite；預設不執行真實 MySQL 整合測試：

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'  # 舊版回歸維持單房間；多房間測試自行明確啟用
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
```

若已安裝 Node.js，另執行前端測試：

```powershell
node --test tests/test_chat_client.mjs tests/test_media_pages.mjs tests/test_webrtc_client.mjs tests/test_gifts_client.mjs tests/test_danmaku_client.mjs tests/test_studio_effects_client.mjs tests/test_speech_client.mjs tests/test_superchat_client.mjs tests/test_interactions_client.mjs tests/test_latency_client.mjs tests/test_viewer_quality_client.mjs tests/test_theater_client.mjs tests/test_live_info_client.mjs tests/test_chat_compose_client.mjs tests/test_thumbnail_client.mjs
```

頻道資料遷移測試為 `python -m unittest tests.test_channel_identity tests.test_channel_migration -v`，只使用暫存 SQLite；新遷移不在啟動時自動執行，詳見 [MULTIROOM.md](MULTIROOM.md)。完整前端回歸須包含所有 `tests/*.mjs`，保留 PR #10～#16 的測試。

檢查待提交清單與忽略規則；不要把完整真實設定或帶有秘密的差異貼進聊天：

```powershell
git status --short
git diff --cached --name-only
git check-ignore -v -- .env .venv instance logs
git ls-files -- .env .venv instance logs '*.sqlite*' '*.db*' '*.pem' '*.key' '*.ppk'
```

最後一個命令應沒有輸出，但這組檢查不能取代完整內容掃描。秘密也可能藏在一般程式或文件裡；只能提交經過審查且不含真值的設定範例，`schema.sql` 與 `schema.mysql.sql` 只保留結構。新增備份、OAuth 設定、雲端憑證或壓縮檔時需另行審查。

若秘密已進入 Commit 或歷史，停止 Push，先撤銷／輪替相關憑證，確認影響範圍與修復方式；不要只刪除目前工作樹的檔案後繼續，也不自行重寫歷史。

## 讓 Claude 協助改版

- **Claude Code**：在自己 clone 的資料夾與工作分支開啟，先要求閱讀 AGENTS.md、CLAUDE.md、README.md，再提供範圍明確的任務。要求完成本機測試與差異摘要，經審查後提交 Pull Request。讓 Codex 與 Claude 使用同一個 GitHub 儲存庫、各自的工作分支。
- **Claude 網頁的 GitHub 整合**：由本人在 Claude 完成 GitHub 授權，選擇這個 Private 儲存庫中需要的檔案。此方式用來提供程式上下文；需要實際改版時，仍需在工作分支完成檔案修改、測試與提交。重新討論前同步最新程式。
- 授權時只選需要的儲存庫；不把 `.env`、正式備份或金鑰上傳至 Claude，也不把正式部署權限當成一般程式開發權限。

官方參考：[GitHub 邀請協作者](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/repository-access-and-collaboration/inviting-collaborators-to-a-personal-repository)、[Claude GitHub 整合](https://support.claude.com/en/articles/10167454-use-the-github-integration)。
