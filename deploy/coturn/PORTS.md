# TURN 連接埠清單

只有啟用 TURN（DEPLOY.md 第 17 節）時才開。來源是使用者的網路，無法事先知道，所以是 Internet；目的埠只開下表，不預先開放整段高位埠。

| 用途 | 協定 | 目的埠 | 方向 | 需要 |
|---|---|---|---|---|
| TURN／STUN | UDP | 3478 | Inbound | 必要，延遲最低 |
| TURN／STUN | TCP | 3478 | Inbound | 必要：網路擋 UDP 時使用 |
| TURN over TLS | TCP | 5349 | Inbound | 必要：網路只允許加密連線時使用 |
| 轉送 | UDP | 49160–49259 | Inbound | 必要：對應 `turnserver.conf` 的 `min-port`／`max-port` |
| 外連 | UDP、TCP | 任意 | Outbound | Azure 預設允許；coturn 要能連到觀眾與主播 |

- 已經開放的 80、443（Caddy）與 22 不變；3306、33060、5000、2019 仍不公開。
- 不開 UDP 5349（DTLS）與 coturn 的管理介面（`no-cli`）。
- Azure 的 NSG 在 NIC 與 subnet 兩層都要放行；VM 內若啟用了 ufw／nftables，也要放行同樣的埠。
- 停用 TURN 時，把這些規則移除。
