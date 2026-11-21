"""公開頻道代號與 Unicode 顯示名稱的安全邊界。"""

import unittest

from channel_identity import (RESERVED_SLUGS, canonicalize_slug, channel_path,
                              new_channel_slug, validate_display_name)


class ChannelIdentityTests(unittest.TestCase):
    def test_ascii_names_case_and_share_path(self):
        self.assertEqual(canonicalize_slug("My-Live123"), "my-live123")
        self.assertEqual(channel_path("My-Live123"), "/channels/my-live123")

    def test_invalid_paths_specials_and_reserved_words(self):
        for value in [None, 123, "", "ab", "a" * 49, "a--b", "-abc", "abc-", "a b",
                      "直播頻道", "ａｂｃ", "a_b", "../admin", "a/b", "%61bc", "a?b", "a#b",
                      "a\x00b", "a\nb", *RESERVED_SLUGS, "ADMIN", "Legacy-Room"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                canonicalize_slug(value)

    def test_display_names_preserve_chinese_emoji_and_plain_text(self):
        self.assertEqual(validate_display_name("  中文   Live 123 🎥  "), "中文 Live 123 🎥")
        self.assertEqual(validate_display_name("Cafe\u0301"), "Café")
        self.assertEqual(validate_display_name("<script>alert(1)</script>"), "<script>alert(1)</script>")
        self.assertEqual(validate_display_name("家庭 👨\u200d👩\u200d👧"), "家庭 👨\u200d👩\u200d👧")

    def test_display_name_rejects_controls_surrogates_and_bidi(self):
        for value in [None, "", "  ", "a" * 81, "a\nb", "a\tb", "a\u202eb", "a\u2066b",
                      "a\x00b", "a\ud800b", "a\u200bb"]:
            with self.subTest(value=repr(value)), self.assertRaises(ValueError):
                validate_display_name(value)

    def test_visible_names_preserve_languages_joiners_and_emoji_sequences(self):
        examples = [
            "中文直播", "Stream Together", "ライブ配信", "بث مباشر",
            "می\u200cروم", "क्\u200dष", "文字\u200d組合",
            "😀", "🎮 🎥 🎵", "👍🏽", "👨\u200d👩\u200d👧\u200d👦",
            "👩🏽\u200d💻", "🏳️\u200d🌈", "1️⃣",
            "\U0001f3f4\U000e0067\U000e0062\U000e0073\U000e0063\U000e0074\U000e007f",
        ]
        for name in examples:
            with self.subTest(name=repr(name)):
                self.assertEqual(validate_display_name(name), name)

    def test_invisible_only_names_are_rejected(self):
        examples = [
            " ", "\u3000\u00a0", "\u200d", "\u200d" * 80, "\u200c",
            "\u200b", "\u2060", "\ufeff", "\u034f", "\ufe0f",
            "\U000e0100", "\U000e0067\U000e007f", "\u115f\u1160",
            "\u3164", "\uffa0", "\u2800", "\u0301",
            " \u200c\u200d\u034f\ufe0f \u3000",
        ]
        for name in examples:
            with self.subTest(name=repr(name)), self.assertRaises(ValueError):
                validate_display_name(name)

    def test_mixed_zero_width_names_keep_joiners_but_reject_hidden_controls(self):
        self.assertEqual(validate_display_name("  中文\u200d  Live  "), "中文\u200d Live")
        self.assertEqual(validate_display_name("می\u200cروم"), "می\u200cروم")
        for name in ("正常\u200b名稱", "Live\ufeff", "Live\u2060", "Live\u202e",
                     "Live\ufff9", "Live\ufffa", "Live\ufffb"):
            with self.subTest(name=repr(name)), self.assertRaises(ValueError):
                validate_display_name(name)

    def test_visible_check_preserves_nfc_and_original_codepoint_length_limit(self):
        self.assertEqual(validate_display_name("e\u0301" * 80), "é" * 80)
        self.assertEqual(validate_display_name("A" * 80), "A" * 80)
        with self.assertRaises(ValueError):
            validate_display_name("A" * 80 + "\u200d")

    def test_defaults_are_valid_opaque_and_unique(self):
        slugs = {new_channel_slug() for _ in range(100)}
        self.assertEqual(len(slugs), 100)
        for slug in slugs:
            self.assertEqual(canonicalize_slug(slug), slug)
            self.assertRegex(slug, r"^ch-[0-9a-f]{16}$")
