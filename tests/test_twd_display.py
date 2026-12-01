"""點數改成新台幣顯示（#98）：掃描使用者看得到的文字，確認不再出現「點數」、「N 點」這種金額與「扣點」等說法。

只讀 templates 與 static/js 的原始檔，不啟動網站。「使用者看得到的文字」的取法：
- templates：去掉 Jinja 註解 {# ... #} 與 HTML 註解 <!-- ... -->；{{ ... }} 當成一個值。其餘（含 title、aria-label 等屬性）都算。
- static/js：只看字串與 template literal 裡的文字（不看註解、程式碼與正規表示式）；${...} 當成一個值。
「點歌」「點擊」「重點」「地點」等的「點」不是點數，下面的樣式不會比對到它們（見 test_patterns_*）。
程式內部的變數名、docstring、註解、資料庫欄位與 socket 欄位（points、balance…）不在範圍內。
"""

from pathlib import Path
import re
import unittest


BASE_DIR = Path(__file__).resolve().parent.parent
VALUE = "￼"  # 代表 ${...}／{{ ... }} 這類程式算出來的值

# 「點數」；數字或程式算出來的值後面接「點」的金額（例如「500 點」「${price} 點」「{{ amount }} 點」）；
# 以及講點數的動詞「扣點」「退點」「領點」「加點」（改成扣款、退款、領取）。
# 「點」後面接「歌、擊、選、開、一、按」時是動作（點歌、點擊、點一下…），不是金額。
POINT_PATTERNS = (
    re.compile(r"點數"),
    re.compile(rf"(?:\d|{VALUE})\s*點(?![歌擊選開一按])"),
    re.compile(r"[扣退領加]點"),
)

# 允許清單：(相對路徑, 文字片段, 為什麼可以保留)。只放樣式會比對到、但「點」不是點數的文字；
# 之後真的需要時加在這裡並寫明原因，不要放寬上面的樣式。
ALLOWED = (
    ("static/js/songs.js", "點了《",
     "點歌通知「某某點了《歌名》」（#104）：「點」是點歌的動作，前面的值是觀眾名稱，不是金額"),
)


def template_text(source):
    source = re.sub(r"\{#.*?#\}", " ", source, flags=re.S)
    source = re.sub(r"<!--.*?-->", " ", source, flags=re.S)
    return re.sub(r"\{\{.*?\}\}", VALUE, source, flags=re.S)


def js_strings(source):
    """回傳 JavaScript 原始碼裡所有字串與 template literal 的文字（${...} 換成 VALUE），跳過註解與正規表示式。"""
    texts = []
    index = 0
    length = len(source)
    previous = ""  # 上一個有意義的字元：判斷「/」是除號還是正規表示式的開頭

    def read_quoted(start, quote):
        end = start + 1
        chunk = []
        while end < length and source[end] != quote:
            if source[end] == "\\":
                chunk.append(source[end:end + 2])
                end += 2
                continue
            chunk.append(source[end])
            end += 1
        return "".join(chunk), end + 1

    def skip_code(start):
        # start 指向 ${ 之後；回傳對應的 } 之後的位置。只跳過，不收集（內容由呼叫端再掃一次）。
        depth = 1
        end = start
        while end < length and depth:
            char = source[end]
            if char in "'\"":
                _, end = read_quoted(end, char)
                continue
            if char == "`":
                _, end, _ = read_template(end + 1)
                continue
            depth += {"{": 1, "}": -1}.get(char, 0)
            end += 1
        return end

    def read_template(start):
        # start 指向反引號之後；回傳 (文字, 結束位置, ${...} 裡的程式碼清單)。
        end = start
        chunk = []
        codes = []
        while end < length and source[end] != "`":
            if source[end] == "\\":
                chunk.append(source[end:end + 2])
                end += 2
            elif source.startswith("${", end):
                code_end = skip_code(end + 2)
                codes.append(source[end + 2:code_end - 1])
                chunk.append(VALUE)
                end = code_end
            else:
                chunk.append(source[end])
                end += 1
        return "".join(chunk), end + 1, codes

    while index < length:
        char = source[index]
        if source.startswith("//", index):
            index = source.find("\n", index)
            index = length if index < 0 else index
        elif source.startswith("/*", index):
            end = source.find("*/", index + 2)
            index = length if end < 0 else end + 2
        elif char in "'\"":
            text, index = read_quoted(index, char)
            texts.append(text)
            previous = char
        elif char == "`":
            text, index, codes = read_template(index + 1)
            texts.append(text)
            for code in codes:
                texts.extend(js_strings(code))
            previous = char
        elif char == "/" and (previous == "" or previous in "(,=:[!&|?{};+-*%<>~^" or source[max(0, index - 6):index].endswith("return")):
            # 正規表示式：讀到沒有跳脫、不在 [...] 裡的「/」。
            end = index + 1
            in_class = False
            while end < length and (source[end] != "/" or in_class):
                if source[end] == "\\":
                    end += 2
                    continue
                if source[end] == "[":
                    in_class = True
                elif source[end] == "]":
                    in_class = False
                end += 1
            index = end + 1
            previous = "/"
        else:
            if not char.isspace():
                previous = char
            index += 1
    return texts


def visible_texts():
    """(相對路徑, 文字) 的清單：templates 的整份可見文字，static/js 的每個字串。"""
    items = []
    for path in sorted((BASE_DIR / "templates").rglob("*.html")):
        items.append((path.relative_to(BASE_DIR).as_posix(), template_text(path.read_text(encoding="utf-8"))))
    for path in sorted((BASE_DIR / "static" / "js").rglob("*.js")):
        if "vendor" in path.parts:
            continue
        relative = path.relative_to(BASE_DIR).as_posix()
        items.extend((relative, text) for text in js_strings(path.read_text(encoding="utf-8")))
    return items


def findings(items):
    found = []
    for relative, text in items:
        for pattern in POINT_PATTERNS:
            for match in pattern.finditer(text):
                snippet = text[max(0, match.start() - 12):match.end() + 12].replace("\n", " ")
                if any(relative == path and fragment in snippet for path, fragment, _ in ALLOWED):
                    continue
                found.append(f"{relative}: …{snippet}…")
    return found


class TwdDisplayTests(unittest.TestCase):
    def test_patterns_catch_points_amounts(self):
        samples = ["剩餘點數 1,000", "每首 100 點", f"已退回 {VALUE} 點。", "（200點）", "扣點後點數不足", "跳過（退點）",
                   "（不送出、不扣點）", "每日領點"]
        for sample in samples:
            with self.subTest(sample=sample):
                self.assertTrue(findings([("sample", sample)]), sample)

    def test_patterns_ignore_other_uses_of_dian(self):
        samples = ["點歌（NT$100）", "點擊卡片", "點一下啟用語音", "重點", "地點", "時間點", "觀眾點的歌會出現在這裡",
                   "有新項目時亮提示點", "NT$1,000", "每日領 NT$500", f"{VALUE} 點歌"]
        for sample in samples:
            with self.subTest(sample=sample):
                self.assertEqual(findings([("sample", sample)]), [], sample)

    def test_js_strings_skip_comments_and_regex_and_keep_template_text(self):
        source = ('// 點數註解\n/* 剩餘點數 */ const a = "顯示 1 點";\nconst r = /點數/;\n'
                  'const t = `已退回 ${amount} 點，${"內層 2 點"}`; const u = "http://example.test/x";')
        texts = js_strings(source)
        self.assertIn("顯示 1 點", texts)
        self.assertIn(f"已退回 {VALUE} 點，{VALUE}", texts)
        self.assertIn("內層 2 點", texts)
        self.assertIn("http://example.test/x", texts)
        self.assertFalse(any("註解" in text or "剩餘點數" in text for text in texts))
        self.assertNotIn("點數", "".join(texts))

    def test_template_text_skips_comments_and_marks_values(self):
        text = template_text("{# 每日領點 #}<!-- 剩餘點數 --><b title=\"每次 {{ price }} 點\">每日領 NT$500</b>")
        self.assertNotIn("每日領點", text)
        self.assertNotIn("剩餘點數", text)
        self.assertIn(f"每次 {VALUE} 點", text)

    def test_user_visible_text_has_no_points_wording(self):
        items = visible_texts()
        self.assertGreater(len(items), 100, "確實掃到了 templates 與 static/js")
        self.assertEqual(findings(items), [], "使用者看得到的文字不應再出現「點數」或「N 點」的金額（見 ALLOWED）")

    def test_allowed_entries_explain_why(self):
        for path, fragment, reason in ALLOWED:
            with self.subTest(path=path, fragment=fragment):
                self.assertTrue((BASE_DIR / path).exists())
                self.assertTrue(reason.strip())
                # 文字已經不在檔案裡的項目要刪掉，免得允許清單默默變寬。
                self.assertIn(fragment, (BASE_DIR / path).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
