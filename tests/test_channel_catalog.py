"""頻道資料、追蹤權限、並行寫入與輸入驗證。

資料庫預設暫存 SQLite；CI 的 MySQL job 以 STREAMTOGETHER_TEST_ROOM_BACKEND=mysql 改用真的 MySQL（tests/room_db.py）。
"""

from concurrent.futures import ThreadPoolExecutor
import sqlite3
import tempfile
import unittest

import pymysql

from channel_catalog import CATEGORIES, IMAGE_LIMIT, validate_details
from channel_store import ChannelAccessError
from tests.room_db import RoomDatabase
from tests.test_pinned_thumbnail import EXIF, jpeg
from thumbnail import clean_jpeg



class ChannelCatalogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = RoomDatabase(self, self.temp.name, "catalog-test")
        self.store = self.db.store()
        self.host = self.store.create_user("主播 A", "host-a", "dummy-test-only-hash")
        self.other = self.store.create_user("主播 B", "host-b", "dummy-test-only-hash")
        self.viewer = self.store.create_user("觀眾", "viewer", "dummy-test-only-hash")
        for key, user in (("a", self.host), ("b", self.other), ("v", self.viewer)):
            self.store.create_login_session(user["id"], key * 64, 9999999999)
        self.db.migrate(pages=True)
        # MySQL 遷移完成後重新建立資料層，新帳號才會由程式建立頻道（SQLite 由 trigger 處理）。
        self.store = self.db.store()
        self.a = self.store.own_channel("a" * 64)
        self.b = self.store.own_channel("b" * 64)

    def update(self, token=None, slug=None, **changes):
        values = {"display_name": "我的頻道", "description": "純文字簡介\n第二行",
                  "stream_title": "即時課程", "stream_description": "直播內容",
                  "category": "education", "tags": ["中文", "Python"]}
        values.update(changes)
        return self.store.update_channel_details(token or "a" * 64, slug or self.a["slug"], **values)

    def test_directory_defaults_excludes_legacy_and_has_no_private_credentials(self):
        directory = self.store.channel_directory()
        self.assertEqual(len(directory), 3)
        self.assertNotIn("legacy-room", [item["slug"] for item in directory])
        item = self.store.channel_details(self.a["slug"].upper())
        self.assertEqual(item["host_name"], "主播 A")
        self.assertEqual((item["stream_title"], item["category"], item["tags"]), ("", "just-chatting", []))
        self.assertFalse(item["has_avatar"])
        self.assertFalse(item["following"])
        self.assertEqual(item["follower_count"], 0)
        self.assertNotIn("token_hash", item)
        self.assertNotIn("password_hash", item)
        self.assertIsNone(self.store.channel_details("missing-room"))

    def test_profile_edit_persists_and_other_channel_unchanged(self):
        before_b = self.store.channel_details(self.b["slug"])
        result = self.update()
        self.assertEqual(result["display_name"], "我的頻道")
        self.assertEqual(result["description"], "純文字簡介\n第二行")
        self.assertEqual(result["category"], "education")
        self.assertEqual(result["tags"], ["中文", "Python"])
        self.assertEqual(self.store.channel_details(self.a["slug"]), result)
        self.assertEqual(self.store.channel_details(self.b["slug"]), before_b)
        self.assertEqual(self.store.own_channel("a" * 64)["slug"], self.a["slug"])

    def test_owner_required_and_revoked_session_cannot_edit(self):
        before = self.store.channel_details(self.a["slug"])
        for token in ("b" * 64, "v" * 64, "missing", None):
            with self.subTest(token=token), self.assertRaises(ChannelAccessError):
                self.store.update_channel_details(token, self.a["slug"], "其他名字", "", "", "", "other", [])
        self.store.revoke_login_session("a" * 64)
        with self.assertRaises(ChannelAccessError):
            self.update()
        self.assertEqual(self.store.channel_details(self.a["slug"]), before)

    def test_nfc_and_tag_trim_dedup_preserve_chinese_and_plain_text(self):
        result = self.update(display_name="  Cafe\u0301 頻道  ", tags=[" Cafe\u0301 ", "Café", "中文"],
                             stream_title=" <img src=x onerror=alert(1)> ")
        self.assertEqual(result["display_name"], "Café 頻道")
        self.assertEqual(result["tags"], ["Café", "中文"])
        self.assertEqual(result["stream_title"], "<img src=x onerror=alert(1)>")

    def test_invalid_details_do_not_partially_change_channel_name(self):
        before = self.store.channel_details(self.a["slug"])
        for changes in ({"category": "unknown"}, {"category": ["music"]}, {"tags": "abc"},
                        {"tags": ["a"] * 6}, {"tags": [""]}, {"tags": ["a" * 21]},
                        {"tags": ["bad\u202etag"]}, {"tags": [123]},
                        {"stream_title": "a" * 41}, {"stream_title": "bad\nline"},
                        {"stream_description": "a" * 2001}, {"description": "bad\x00text"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.update(display_name="應維持原名", **changes)
        self.assertEqual(self.store.channel_details(self.a["slug"]), before)

    def test_unicode_names_persist_valid_joined_text_and_emoji(self):
        for name in ("中文直播", "English Live", "ライブ配信", "می\u200cروم", "👍🏽",
                     "👨\u200d👩\u200d👧\u200d👦", "👩🏽\u200d💻", "🎮 🎥"):
            with self.subTest(name=repr(name)):
                result = self.update(display_name=name)
                self.assertEqual(result["display_name"], name)
                self.assertEqual(self.store.channel_details(self.a["slug"])["display_name"], name)

    def test_invisible_names_are_rejected_without_partial_profile_update(self):
        before = self.store.channel_details(self.a["slug"])
        for name in (" ", "\u200d", "\u200c\u200d", "\u200b", "\u034f\ufe0f",
                     "\u115f\u1160", "\u3164", "\u2800", "正常\u200b名稱"):
            with self.subTest(name=repr(name)):
                with self.assertRaises(ValueError):
                    self.update(display_name=name, description="不應寫入", category="music")
                self.assertEqual(self.store.channel_details(self.a["slug"]), before)

    def test_length_boundaries_and_category_list(self):
        for category in CATEGORIES:
            result = validate_details("名" * 80, "介" * 2000, "題" * 40, "文" * 2000,
                                      category, ["標" * 20] * 5)
            self.assertEqual(result["category"], category)
            self.assertEqual(result["tags"], ["標" * 20])

    def test_images_create_profile_persist_isolate_and_remove(self):
        source = jpeg()
        image = clean_jpeg(source)[0]
        self.assertIn(EXIF, source)
        self.store.set_channel_image("a" * 64, self.a["slug"], "avatar", source, "image/jpeg")
        self.assertEqual(self.store.channel_image(self.a["slug"], "avatar"), (image, "image/jpeg"))
        self.assertNotIn(EXIF, self.store.channel_image(self.a["slug"], "avatar")[0])
        self.assertIsNone(self.store.channel_image(self.a["slug"], "cover"))
        self.assertIsNone(self.store.channel_image(self.b["slug"], "avatar"))
        self.assertTrue(self.store.channel_details(self.a["slug"])["has_avatar"])
        self.update()
        self.assertEqual(self.store.channel_image(self.a["slug"], "avatar")[0], image)
        self.store.set_channel_image("a" * 64, self.a["slug"], "avatar", None, None)
        self.assertFalse(self.store.channel_details(self.a["slug"])["has_avatar"])
        self.assertIsNone(self.store.channel_image(self.a["slug"], "avatar"))

    def test_images_require_owner_kind_jpeg_and_bounded_bytes(self):
        image = jpeg()
        with self.assertRaises(ChannelAccessError):
            self.store.set_channel_image("b" * 64, self.a["slug"], "avatar", image, "image/jpeg")
        for kind, data, mime in (("bad", image, "image/jpeg"), (["avatar"], image, "image/jpeg"),
                                 ("avatar", "text", "image/jpeg"), ("avatar", image, "image/png"),
                                 ("avatar", b"", "image/jpeg"), ("avatar", b"a" * (IMAGE_LIMIT + 1), "image/jpeg"),
                                 ("avatar", b"<svg onload=alert(1)>", "image/jpeg")):
            with self.subTest(kind=kind, mime=mime), self.assertRaises(ValueError):
                self.store.set_channel_image("a" * 64, self.a["slug"], kind, data, mime)
        with self.assertRaises(ValueError):
            self.store.channel_image(self.a["slug"], "avatar; DROP TABLE users")
        self.assertIsNone(self.store.channel_image(self.a["slug"], "avatar"))

    def test_follow_unfollow_idempotent_and_account_specific(self):
        for _ in range(2):
            self.assertTrue(self.store.set_channel_follow("v" * 64, self.a["slug"], True))
        self.assertTrue(self.store.channel_details(self.a["slug"], "v" * 64)["following"])
        self.assertFalse(self.store.channel_details(self.a["slug"], "b" * 64)["following"])
        self.assertEqual(self.store.channel_details(self.a["slug"])["follower_count"], 1)
        self.assertEqual(self.store.channel_details(self.b["slug"])["follower_count"], 0)
        directory = self.store.channel_directory("v" * 64)
        self.assertEqual([row["slug"] for row in directory if row["following"]], [self.a["slug"]])
        for _ in range(2):
            self.assertFalse(self.store.set_channel_follow("v" * 64, self.a["slug"], False))
        self.assertEqual(self.store.channel_details(self.a["slug"])["follower_count"], 0)

    def test_follow_requires_login_valid_target_and_boolean_and_forbids_self(self):
        for token, slug, following in ((None, self.a["slug"], True), ("missing", self.a["slug"], True),
                                       ("a" * 64, self.a["slug"], True), ("v" * 64, "missing-room", True)):
            with self.subTest(token=token, slug=slug), self.assertRaises(ChannelAccessError):
                self.store.set_channel_follow(token, slug, following)
        for value in (1, "true", None, [], {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.store.set_channel_follow("v" * 64, self.a["slug"], value)
        self.store.revoke_login_session("v" * 64)
        with self.assertRaises(ChannelAccessError):
            self.store.set_channel_follow("v" * 64, self.a["slug"], True)

    def test_expired_and_revoked_sessions_hide_personal_follow_state(self):
        self.store.set_channel_follow("v" * 64, self.a["slug"], True)
        self.store.revoke_login_session("v" * 64)
        self.assertFalse(self.store.channel_details(self.a["slug"], "v" * 64)["following"])
        self.store.create_login_session(self.viewer["id"], "expired" * 8, 1)
        self.assertFalse(self.store.channel_details(self.a["slug"], "expired" * 8)["following"])
        self.assertEqual(self.store.channel_details(self.a["slug"])["follower_count"], 1)

    def test_concurrent_duplicate_follow_has_single_row(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda _: self.store.set_channel_follow("v" * 64, self.a["slug"], True), range(12)))
        self.assertEqual(results, [True] * 12)
        self.assertEqual(self.store.channel_details(self.a["slug"])["follower_count"], 1)

    def test_concurrent_profile_and_image_preserve_each_other(self):
        def edit_profile():
            for _ in range(4):
                self.update()

        def edit_image():
            for _ in range(4):
                self.store.set_channel_image("a" * 64, self.a["slug"], "cover", jpeg(), "image/jpeg")

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(edit_profile), pool.submit(edit_image)]
            for future in futures:
                future.result()
        self.assertEqual(self.store.channel_details(self.a["slug"])["category"], "education")
        self.assertEqual(self.store.channel_image(self.a["slug"], "cover"), (clean_jpeg(jpeg())[0], "image/jpeg"))

    def test_new_accounts_have_default_profiles_without_extra_migration(self):
        user = self.store.create_user("新帳號", "new-user", "dummy-test-only-hash")
        self.store.create_login_session(user["id"], "n" * 64, 9999999999)
        channel = self.store.own_channel("n" * 64)
        self.assertEqual(self.store.channel_details(channel["slug"])["tags"], [])
        self.assertEqual(len(self.store.channel_directory()), 4)

    def test_schema_enforces_foreign_keys_image_mime_and_image_size(self):
        avatar = "INSERT INTO channel_profiles (channel_id, avatar, avatar_mime) VALUES (?, ?, ?)"
        cover = "INSERT INTO channel_profiles (channel_id, cover, cover_mime) VALUES (?, ?, ?)"
        # CHECK 只擋結果為 FALSE 的資料；NULL 的組合（有圖片沒有 MIME、沒有圖片卻有 MIME）也要被擋下。
        for label, sql, values in (
                ("follow-unknown-user", "INSERT INTO channel_follows VALUES (?, ?, ?)", (999999, self.a["id"], "now")),
                ("avatar-without-mime", avatar, (self.a["id"], b"jpeg", None)),
                ("avatar-too-large", avatar, (self.a["id"], b"a" * (IMAGE_LIMIT + 1), "image/jpeg")),
                ("avatar-wrong-mime", avatar, (self.a["id"], b"jpeg", "image/png")),
                ("cover-mime-without-image", cover, (self.a["id"], None, "image/jpeg")),
                ("cover-empty", cover, (self.a["id"], b"", "image/jpeg"))):
            with self.subTest(case=label), self.assertRaises((sqlite3.IntegrityError, pymysql.MySQLError)):
                self.db.execute_as_app(sql, values)
        self.db.execute_as_app(avatar, (self.a["id"], b"jpeg", "image/jpeg"))  # 合法的組合可以寫入
