"""直播分類（#72）：固定清單寫在程式裡，不存資料庫。

主播開播時（broadcast:start）或直播中（live_info.py 的 broadcast:category）選擇，和直播標題一樣只存在伺服器記憶體；
停播後回到預設「聊天」。前端的圖示與顏色在 static/js/stream-categories.js，代號必須與這裡相同。

和多房間頻道資料裡的 category（channel_catalog.py，存在資料庫、頻道目錄的篩選用）是不同的東西：
這裡是「這一場直播」的分類。
"""

# (代號, 名稱)；順序就是首頁「瀏覽分類」與主播後台下拉選單的順序。
STREAM_CATEGORIES = (
    ("singing", "唱歌"),
    ("instrument", "樂器演奏"),
    ("chatting", "聊天"),
    ("gaming", "遊戲"),
    ("learning", "學習"),
    ("other", "其他"),
)
STREAM_CATEGORY_CODES = tuple(code for code, _label in STREAM_CATEGORIES)
STREAM_CATEGORY_LABELS = dict(STREAM_CATEGORIES)
DEFAULT_STREAM_CATEGORY = "chatting"


def stream_category(value):
    """回傳分類代號；沒給時是預設「聊天」，不在清單內時丟出 ValueError。開播與直播中修改共用。"""
    if value is None:
        return DEFAULT_STREAM_CATEGORY
    if not isinstance(value, str) or value not in STREAM_CATEGORY_LABELS:
        raise ValueError("直播分類不正確。")
    return value


def count_text(count):
    return f"{count} 個直播中" if count > 0 else "目前沒有直播"


def category_cards(counts):
    """首頁「瀏覽分類」的卡片（伺服器先畫好，category-browser.js 再更新）：有直播的排前面（多的在前），其餘照清單順序。

    counts：{分類代號: 直播數}；不認得的代號略過。
    """
    order = {code: index for index, code in enumerate(STREAM_CATEGORY_CODES)}
    cards = [{"code": code, "label": label, "count": int(counts.get(code, 0)), "text": count_text(int(counts.get(code, 0)))}
             for code, label in STREAM_CATEGORIES]
    return sorted(cards, key=lambda card: (card["count"] == 0, -card["count"], order[card["code"]]))