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

    def test_defaults_are_valid_opaque_and_unique(self):
        slugs = {new_channel_slug() for _ in range(100)}
        self.assertEqual(len(slugs), 100)
        for slug in slugs:
            self.assertEqual(canonicalize_slug(slug), slug)
            self.assertRegex(slug, r"^ch-[0-9a-f]{16}$")
