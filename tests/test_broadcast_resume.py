"""#22 主播短暫斷線無感恢復：寬限、broadcast:resume、逾時、登出、配對與其他模組在寬限期間的行為。

網路中斷以 python-socketio 的內部 API 模擬（_handle_eio_disconnect 帶 transport close 等原因），集中在 drop()；
時間以假時鐘與 extensions["broadcast_resume_expire"] 控制，只有一個測試用很短的真實寬限驗證背景計時器。
"""

from pathlib import Path
import tempfile
import time
import unittest

from app import create_app, socketio
import channel_migration
import room_migration
from tests.helpers import csrf_from, login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
TRANSPORT_CLOSE = "transport close"
HOST_NAME = "恢復主播"


class FakeClock:
    """測試用時鐘：從固定的 1000.0 開始，只有測試呼叫 advance 時才前進。

    不用 time.monotonic() 當起點：CI 的虛擬機剛開機，起點常落在 2 的次方附近（例如 246.72…），
    「起點 + 10 - 起點」會算成 9.99999999999997，限流與期限的邊界判斷就跟著起點變動。
    """

    START = 1000.0

    def __init__(self):
        self.now = self.START

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class ResumeScenarios:
    GRACE = 20

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app({"BROADCAST_RESUME_GRACE_SECONDS": str(self.GRACE)})
        self.host_http = login_user(self.app, HOST_NAME)
        self.after_login()
        self.clients = []
        self.addCleanup(self.cleanup)

    def after_login(self):
        pass

    def cleanup(self):
        # 還在寬限中的場次直接逾時結束，背景計時器立即醒來、不留到測試之後。
        room = self.maybe_room()
        if room is not None:
            # 期限可能是用真實時鐘（沒換假時鐘的測試）或假時鐘算的，直接跳到期限之後再多 10,000 秒。
            clock = FakeClock()
            grace = room.reconnecting
            if grace is not None:
                clock.now = max(clock.now, grace["deadline"])
            clock.advance(10_000)
            room.clock = clock
            with self.app.app_context(), self.room_scope():
                self.app.extensions["broadcast_resume_expire"](room)
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    # ===== 小工具 =====

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def received(self, client, name, namespace=NS):
        return [item["args"][0] for item in client.get_received(namespace) if item["name"] == name]

    def start(self, host):
        result = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(result["ok"], result)
        self.assertIsInstance(result["resume_token"], str)
        self.assertEqual(result["resume_grace_seconds"], self.GRACE)
        return result

    def viewer(self, http=None):
        client = self.connect(http or self.app.test_client())
        self.assertTrue(self.call(client, "viewer:join")["ok"])
        return client

    def drop(self, client, reason=TRANSPORT_CLOSE):
        """模擬網路中斷：伺服器收到 Engine.IO 層的斷線（不是瀏覽器主動斷線）。"""
        socketio.server._handle_eio_disconnect(client.eio_sid, reason)
        client.connected.clear()

    def fake_clock(self):
        clock = FakeClock()
        self.room().clock = clock
        return clock

    def expire(self):
        with self.app.app_context(), self.room_scope():
            return self.app.extensions["broadcast_resume_expire"](self.room())

    def live_with_viewer(self):
        host = self.connect(self.host_http)
        started = self.start(host)
        viewer = self.viewer()
        prepare = self.received(viewer, "peer:prepare")[0]
        return host, started, viewer, prepare

    def resume(self, client, started, token=None, active=None):
        return self.call(client, "broadcast:resume", {
            "stream_id": started["state"]["stream_id"], "resume_token": token or started["resume_token"],
            "active_connection_ids": active or [],
        })

    # ===== 1. 進入寬限的條件 =====

    def test_network_reasons_enter_grace_and_other_reasons_stop(self):
        clock = FakeClock()
        for reason in ("transport close", "transport error", "ping timeout"):
            with self.subTest(reason=reason):
                host, started, viewer, prepare = self.live_with_viewer()
                self.room().clock = clock
                viewer.get_received(NS)
                self.drop(host, reason)
                room = self.room()
                self.assertIsNotNone(room.reconnecting)
                self.assertEqual(room.stream_id, started["state"]["stream_id"], "同一場")
                self.assertIn(prepare["connection_id"], room.pairs.values(), "配對保留")
                state = self.received(viewer, "stream:state")[-1]
                self.assertTrue(state["reconnecting"])
                self.assertIsInstance(state["resume_deadline"], int)
                self.assertEqual(state["stream_id"], started["state"]["stream_id"])
                clock.advance(self.GRACE + 1)
                self.assertTrue(self.expire())
                self.assertIsNone(self.room().stream_id)
                viewer.disconnect(namespace=NS)
        for reason in ("client disconnect", "server disconnect", None, "parse error"):
            with self.subTest(reason=reason):
                host = self.connect(self.host_http)
                watcher = self.viewer()
                self.start(host)
                self.drop(host, reason)
                self.assertIsNone(self.room().stream_id, "非網路原因立即停播")
                self.assertIsNone(self.room().reconnecting)
                watcher.disconnect(namespace=NS)

    # ===== 2. 期限內恢復 =====

    def test_resume_keeps_the_same_stream_and_pairs(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        viewer.get_received(NS)
        again = self.connect(self.host_http)
        result = self.resume(again, started, active=[prepare["connection_id"]])
        self.assertTrue(result["ok"], result)
        state = result["state"]
        self.assertEqual(state["stream_id"], started["state"]["stream_id"])
        self.assertNotEqual(state["broadcaster_id"], started["state"]["broadcaster_id"])
        self.assertFalse(state["reconnecting"])
        self.assertIsNone(state["resume_deadline"])
        self.assertNotEqual(result["resume_token"], started["resume_token"], "恢復後換新 token")
        self.assertEqual([item["connection_id"] for item in result["pairs"]], [prepare["connection_id"]])
        self.assertIsNone(self.room().reconnecting)
        # 觀眾先收到新的主播 SID；之後的訊號直接送到新的連線，原本的配對沿用。
        update = self.received(viewer, "stream:state")[-1]
        self.assertEqual(update["broadcaster_id"], state["broadcaster_id"])
        self.assertFalse(update["reconnecting"])
        answer = self.call(viewer, "webrtc:answer", {
            "target_id": state["broadcaster_id"], "stream_id": state["stream_id"],
            "connection_id": prepare["connection_id"], "description": {"type": "answer", "sdp": "v=0\r\n"},
        })
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(len(self.received(again, "webrtc:answer")), 1)
        # 恢復後可以照常改鏡頭狀態與停播。
        self.assertTrue(self.call(again, "broadcast:media", {**MEDIA, "stream_id": state["stream_id"]})["ok"])
        self.assertTrue(self.call(again, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])

    def test_resume_only_reuses_active_pairs_reported_by_the_host(self):
        host, started, viewer, prepare = self.live_with_viewer()
        second = self.viewer()
        second_prepare = self.received(second, "peer:prepare")[0]
        self.drop(host)
        second.get_received(NS)
        again = self.connect(self.host_http)
        # 主播頁只還留著第一位的連線；混進不存在的 id 也不會被採用。
        result = self.resume(again, started, active=[prepare["connection_id"], "不存在", "也不存在"])
        self.assertEqual([item["connection_id"] for item in result["pairs"]], [prepare["connection_id"]])
        joined = self.received(again, "viewer:joined")
        self.assertEqual(len(joined), 1, "主播頁已經沒有的配對重新配對")
        self.assertNotEqual(joined[0]["connection_id"], second_prepare["connection_id"])
        self.assertEqual(len(self.received(second, "peer:prepare")), 1)
        self.assertEqual(self.call(again, "broadcast:resume", {"stream_id": started["state"]["stream_id"],
                                                               "resume_token": "x",
                                                               "active_connection_ids": "not-a-list"})["ok"], False)

    # ===== 3. 恢復授權 =====

    def test_resume_requires_same_login_token_and_stream(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        stranger = self.connect(login_user(self.app, "別人"))
        self.assertIn(self.resume(stranger, started)["code"], {"RESUME_REJECTED", "CHANNEL_OWNER_REQUIRED"})
        other_session = self.connect(login_user(self.app, HOST_NAME, client=self.app.test_client()))
        self.assertEqual(self.resume(other_session, started)["code"], "RESUME_REJECTED", "同帳號的另一次登入不能接手")
        again = self.connect(self.host_http)
        self.assertEqual(self.resume(again, started, token="錯的")["code"], "RESUME_REJECTED")
        wrong_stream = self.call(again, "broadcast:resume", {"stream_id": "別場", "resume_token": started["resume_token"]})
        self.assertEqual(wrong_stream["code"], "RESUME_EXPIRED")
        guest = self.connect(self.app.test_client())
        self.assertEqual(self.resume(guest, started)["code"], "AUTH_REQUIRED")
        self.assertIsNotNone(self.room().reconnecting, "失敗的嘗試不影響寬限")
        result = self.resume(again, started)
        self.assertTrue(result["ok"])
        # 舊 token 用過就失效。
        third = self.connect(self.host_http)
        self.assertEqual(self.resume(third, started)["code"], "RESUME_REJECTED")

    def test_resume_after_deadline_stops(self):
        host, started, viewer, prepare = self.live_with_viewer()
        # 斷線前先換上假時鐘：期限和之後的「現在」用同一個時鐘算。
        clock = self.fake_clock()
        self.drop(host)
        clock.advance(self.GRACE + 0.1)
        again = self.connect(self.host_http)
        self.assertEqual(self.resume(again, started)["code"], "RESUME_EXPIRED")
        self.assertIsNone(self.room().stream_id)
        self.assertFalse(self.received(viewer, "stream:state")[-1]["live"])

    # ===== 4. 搶先恢復 =====

    def test_new_connection_can_take_over_before_server_notices_drop(self):
        host, started, viewer, prepare = self.live_with_viewer()
        again = self.connect(self.host_http)
        result = self.resume(again, started, active=[prepare["connection_id"]])
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.room().broadcaster_id, result["state"]["broadcaster_id"])
        host.disconnect(namespace=NS)
        self.assertEqual(self.room().stream_id, started["state"]["stream_id"], "舊 SID 之後的斷線不會停播")
        self.assertIsNone(self.room().reconnecting)

    # ===== 5. 逾時 =====

    def test_timeout_stops_once_and_generation_guards_old_timers(self):
        host, started, viewer, prepare = self.live_with_viewer()
        clock = self.fake_clock()
        self.drop(host)
        first_generation = self.room().reconnecting["generation"]
        again = self.connect(self.host_http)
        result = self.resume(again, started)
        self.drop(again)
        self.assertEqual(self.room().reconnecting["generation"], first_generation + 1)
        time.sleep(0.1)
        self.assertEqual(self.room().stream_id, started["state"]["stream_id"], "第一次寬限的計時器醒來後不會停掉第二次寬限")
        self.assertFalse(self.expire(), "期限還沒到")
        clock.advance(self.GRACE + 1)
        self.assertTrue(self.expire())
        self.assertFalse(self.expire(), "只停播一次")
        self.assertTrue(result["ok"])

    # ===== 6、7. 登出、停播、重新開播 =====

    def test_logout_during_grace_stops_immediately(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        response = self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")})
        self.assertEqual(response.status_code, 302)
        self.assertIsNone(self.room().stream_id)
        self.assertIsNone(self.room().reconnecting)
        self.assert_tasks_drain()

    def assert_tasks_drain(self):
        pass

    def test_stop_with_token_and_restart_during_grace(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        again = self.connect(self.host_http)
        self.assertFalse(self.call(again, "broadcast:stop", {"stream_id": started["state"]["stream_id"]})["ok"],
                         "沒有 token 的新連線不能停播")
        stopped = self.call(again, "broadcast:stop", {"stream_id": started["state"]["stream_id"],
                                                      "resume_token": started["resume_token"]})
        self.assertTrue(stopped["ok"], stopped)
        self.assertIsNone(self.room().stream_id)
        # 寬限期間同一位主播重新開播：舊場結束、開新的一場；其他帳號被拒。
        third = self.connect(self.host_http)
        second_start = self.start(third)
        self.drop(third)
        intruder = self.connect(login_user(self.app, "搶播的人"))
        self.assertFalse(self.call(intruder, "broadcast:start", MEDIA)["ok"])
        fresh = self.connect(self.host_http)
        newer = self.start(fresh)
        self.assertNotEqual(newer["state"]["stream_id"], second_start["state"]["stream_id"])
        self.assertIsNone(self.room().reconnecting)

    # ===== 8、9. 寬限期間的觀眾 =====

    def test_viewer_signals_are_rejected_without_counting(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        before = dict(self.room().signal_times)
        for event, extra in (("webrtc:answer", {"description": {"type": "answer", "sdp": "v=0\r\n"}}),
                             ("webrtc:ice", {"candidate": None})):
            result = self.call(viewer, event, {"target_id": started["state"]["broadcaster_id"],
                                               "stream_id": started["state"]["stream_id"],
                                               "connection_id": prepare["connection_id"], **extra})
            self.assertEqual(result["code"], "HOST_RECONNECTING")
        self.assertEqual(dict(self.room().signal_times), before)

    def test_join_and_retry_during_grace_pair_after_resume(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.drop(host)
        late = self.viewer()
        self.assertEqual(self.received(late, "peer:prepare"), [], "寬限期間先不配對")
        self.assertTrue(self.call(viewer, "viewer:retry")["ok"])
        self.assertEqual(self.received(viewer, "peer:prepare"), [])
        self.assertEqual(self.room().pairs, {})
        again = self.connect(self.host_http)
        self.assertTrue(self.resume(again, started)["ok"])
        self.assertEqual(len(self.received(again, "viewer:joined")), 2)
        self.assertEqual(len(self.received(late, "peer:prepare")), 1)

    # ===== 11、12. 其他模組 =====

    def test_other_modules_during_grace(self):
        host, started, viewer, prepare = self.live_with_viewer()
        member_http = login_user(self.app, "送禮觀眾")
        member = self.viewer(member_http)
        chat = self.connect_chat(member_http)
        room = self.room()
        with room.lock:
            room.thumbnail = {"data": b"jpeg", "version": "v1", "width": 1, "height": 1}
            room.latency_test = {"test_id": "t1", "stream_id": room.stream_id, "started_at": 0}
        balance = self.call(member, "gift:sync")["balance"]
        for client in (viewer, member):
            client.get_received(NS)
        chat.get_received("/chat")
        self.drop(host)
        self.assertEqual(room.thumbnail["version"], "v1", "縮圖保留")
        self.assertIsNone(room.latency_test)
        ended = self.received(viewer, "latency:test")
        self.assertEqual(ended[-1]["phase"], "end")
        self.assertEqual(ended[-1]["reason"], "cancelled")
        self.assertEqual(self.received(member, "viewers:count"), [], "觀看人數不變")
        self.assertEqual([item["name"] for item in chat.get_received("/chat") if item["name"] == "chat:host"], [],
                         "主播徽章保留")
        gift = self.call(member, "gift:send", {"gift": "rose"})
        self.assertEqual(gift["code"], "HOST_RECONNECTING")
        self.assertEqual(self.call(member, "gift:sync")["balance"], balance, "不扣點")
        self.assertTrue(self.call(member, "reaction:send", {"reaction": "heart"})["ok"], "表情照常")
        again = self.connect(self.host_http)
        self.assertTrue(self.resume(again, started)["ok"])
        self.assertTrue(self.call(member, "gift:send", {"gift": "rose"})["ok"], "恢復後可以送禮")

    def test_grace_ends_cohost(self):
        host, started, viewer, prepare = self.live_with_viewer()
        guest_http = login_user(self.app, "連麥來賓")
        guest = self.viewer(guest_http)
        self.assertTrue(self.call(guest, "cohost:hello")["ok"])
        sync = self.call(host, "cohost:sync", {"stream_id": started["state"]["stream_id"]})
        key = next(item["guest"] for item in sync["online"] if item["name"] == "連麥來賓")
        invited = self.call(host, "cohost:invite", {"stream_id": started["state"]["stream_id"], "guest": key})
        self.assertTrue(invited["ok"], invited)
        guest.get_received(NS)
        self.drop(host)
        ended = self.received(guest, "cohost:ended")
        self.assertEqual(ended[-1]["reason"], "host_unavailable")
        self.assertIsNone(self.room_extensions()["cohost"].session)

    def test_state_fields_at_each_step(self):
        host, started, viewer, prepare = self.live_with_viewer()
        self.assertEqual((started["state"]["reconnecting"], started["state"]["resume_deadline"]), (False, None))
        viewer.get_received(NS)
        self.drop(host)
        grace = self.received(viewer, "stream:state")
        self.assertEqual(len(grace), 1, "寬限開始廣播一次")
        self.assertTrue(grace[0]["reconnecting"])
        now_ms = int(time.time() * 1000)
        self.assertLessEqual(abs(grace[0]["resume_deadline"] - (now_ms + self.GRACE * 1000)), 2000)
        again = self.connect(self.host_http)
        self.resume(again, started)
        resumed = self.received(viewer, "stream:state")
        self.assertEqual(len(resumed), 1, "恢復廣播一次")
        self.assertEqual((resumed[0]["reconnecting"], resumed[0]["resume_deadline"]), (False, None))

    def test_setting_is_validated(self):
        for bad in ("0", "-5", "121", "soon"):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                self.make_app({"BROADCAST_RESUME_GRACE_SECONDS": bad}, name=f"bad-{len(bad)}")


class SingleRoomResumeTests(ResumeScenarios, unittest.TestCase):
    def make_app(self, extra, name="resume"):
        return create_app({"TESTING": True, "SECRET_KEY": "resume-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / f"{name}.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
                           **extra})

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append((client, NS))
        return client

    def connect_chat(self, http):
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http)
        self.clients.append((client, "/chat"))
        return client

    def room(self):
        return self.app.extensions["webrtc_room"]

    maybe_room = room

    def room_extensions(self):
        return self.app.extensions

    def room_scope(self):
        from contextlib import nullcontext
        return nullcontext()

    def test_background_timer_stops_after_real_grace(self):
        app = self.make_app({"BROADCAST_RESUME_GRACE_SECONDS": "0.3"}, name="short")
        http = login_user(app, "短寬限主播")
        host = socketio.test_client(app, namespace=NS, flask_test_client=http)
        viewer = socketio.test_client(app, namespace=NS)
        self.addCleanup(lambda: viewer.is_connected(NS) and viewer.disconnect(namespace=NS))
        self.assertTrue(host.emit("broadcast:start", MEDIA, namespace=NS, callback=True)["ok"])
        socketio.server._handle_eio_disconnect(host.eio_sid, TRANSPORT_CLOSE)
        host.connected.clear()
        room = app.extensions["webrtc_room"]
        self.assertIsNotNone(room.reconnecting)
        deadline = time.monotonic() + 5
        while room.stream_id is not None and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertIsNone(room.stream_id, "期限到了由背景計時器停播")


class MultiroomResumeTests(ResumeScenarios, unittest.TestCase):
    def make_app(self, extra, name="rooms"):
        path = Path(self.temp.name) / f"{name}.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "resume-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(path), "WEBRTC_STUN_URLS": "",
                  "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra}
        create_app({**config, "BROADCAST_RESUME_GRACE_SECONDS": "20"})
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / f"{name}-before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / f"{name}-before-rooms.sqlite3")
        app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = app.extensions["room_registry"]
        return app

    def after_login(self):
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]

    def connect(self, http, slug=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http, auth={"channel": slug or self.slug})
        self.clients.append((client, NS))
        return client

    def connect_chat(self, http):
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http, auth={"channel": self.slug})
        self.clients.append((client, "/chat"))
        return client

    def context(self):
        return self.registry.contexts[self.slug]

    def room(self):
        return self.context().extensions["webrtc_room"]

    def maybe_room(self):
        context = self.registry.contexts.get(getattr(self, "slug", None))
        return context.extensions["webrtc_room"] if context is not None else None

    def room_extensions(self):
        return self.context().extensions

    def room_scope(self):
        from rooms import using_room
        return using_room(self.context())

    def cleanup(self):
        super().cleanup()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def assert_tasks_drain(self):
        # 登出後計時器立即醒來結束，房間的背景工作數歸零（PR20 的整合測試也檢查這點）。
        deadline = time.monotonic() + 2
        while self.context().tasks and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.context().tasks, 0)

    def test_room_is_kept_during_grace_and_other_room_is_untouched(self):
        host = self.connect(self.host_http)
        started = self.start(host)
        other_http = login_user(self.app, "另一頻道主播")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        other_host = self.connect(other_http, other_slug)
        other_started = self.start(other_host)
        self.drop(host)
        context = self.context()
        self.assertFalse(context.idle(), "寬限期間房間不會被回收")
        self.assertEqual(context.tasks, 1, "計時器計入房間的背景工作")
        other_room = self.registry.contexts[other_slug].extensions["webrtc_room"]
        self.assertIsNone(other_room.reconnecting)
        self.assertEqual(other_room.stream_id, other_started["state"]["stream_id"])
        again = self.connect(self.host_http)
        self.assertTrue(self.resume(again, started)["ok"])
        self.assert_tasks_drain()


if __name__ == "__main__":
    unittest.main()
