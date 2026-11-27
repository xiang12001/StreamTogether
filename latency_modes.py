"""直播延遲模式（#80）：主播後台的「直播延遲」選項。代號必須和 static/js/latency-mode.js 相同。

- normal（一般）：畫質優先，觀眾端多留一點緩衝。
- low（低延遲，預設）：畫質和延遲取平衡。
- ultra（超低延遲）：延遲最低。

伺服器只記住目前這一場的模式（記憶體，停播清除）並放進 stream:state 轉給觀眾；擷取、編碼與緩衝都由瀏覽器處理。
"""

LATENCY_MODES = ("normal", "low", "ultra")
DEFAULT_LATENCY_MODE = "low"


def latency_mode(value):
    """沒帶（None）時是預設的低延遲；不認得的代號丟出 ValueError（訊息不含輸入值）。"""
    if value is None:
        return DEFAULT_LATENCY_MODE
    if not isinstance(value, str) or value not in LATENCY_MODES:
        raise ValueError("不支援的直播延遲模式。")
    return value
