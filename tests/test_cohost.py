"""#24 連麥：cohost:* 事件的伺服器測試。

真實 Socket.IO 事件、每個測試各自的暫存 SQLite，不開實體影音。同一組情境在單房間與多房間各跑一次；
邀請期限、冷卻與限流以假時鐘控制，不 sleep。
"""

from pathlib import Path
import json
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
from cohost import COOLDOWN_SECONDS, INVITE_SECONDS, CONNECT_SECONDS, MAX_REQUESTS
import room_migration
from tests.helpers import csrf_from, login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
OFFER = {"type": "offer", "sdp": "v=0\r\nfake-offer\r\n"}
ANSWER = {"type": "answer", "sdp": "v=0\r\nfake-answer\r\n"}
CANDIDATE = {"candidate": "candidate:1 1 udp 1 127.0.0.1 9 typ host", "sdpMid": "0", "sdpMLineIndex": 0}
HOST_NAME = "連麥主播"
GUEST_NAME = "來賓甲"
OTHER_NAME = "觀眾乙"


class FakeClock:
    """測試用時鐘：從固定的 1000.0 開始，只有測試呼叫 advance 時才前進。

    不用 time.monotonic() 當起點：CI 的虛擬機剛開機，起點常落在 2 的次方附近（例如 246.72…），
    「起點 + 10 - 起點」會算成 9.99999999999997，限流與期限的邊界判斷就跟著起點變動。
    冷卻秒數的進位另有測試刻意從大起點開始（COOLDOWN_CLOCK_STARTS）。
    """

    START = 1000.0

    def __init__(self):
        self.now = self.START

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class CohostScenarios:
    """單房間與多房間共用；子類別提供 make_app、connect、connect_chat、room_extensions。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app({})
        self.host_http = login_user(self.app, HOST_NAME)
        self.guest_http = login_user(self.app, GUEST_NAME)
        self.other_http = login_user(self.app, OTHER_NAME)
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def track(self, client, namespace=NS):
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    # ===== 小工具 =====

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def received(self, client, name, namespace=NS):
        return [item["args"][0] for item in client.get_received(namespace) if item["name"] == name]

    def clock(self):
        clock = FakeClock()
        self.room_extensions()["cohost"].clock = clock
        return clock

    def go_live(self, host):
        result = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(result["ok"], result)
        return result["state"]

    def viewer(self, http=None):
        client = self.connect(http or self.app.test_client())
        self.assertTrue(self.call(client, "viewer:join")["ok"])
        hello = self.call(client, "cohost:hello")
        self.assertTrue(hello["ok"], hello)
        return client

    def setup_live(self, *, clock_start=None):
        host = self.connect(self.host_http)
        if clock_start is not None:
            self.clock().now = clock_start
        state = self.go_live(host)
        guest = self.viewer(self.guest_http)
        joined = self.received(host, "viewer:joined")
        self.assertEqual(len(joined), 1)
        self.guest_sid = joined[0]["viewer_id"]
        return host, guest, state

    def sync(self, host, state):
        result = self.call(host, "cohost:sync", {"stream_id": state["stream_id"]})
        self.assertTrue(result["ok"], result)
        return result

    def key(self, host, state, name=GUEST_NAME):
        entry = next((item for item in self.sync(host, state)["online"] if item["name"] == name), None)
        self.assertIsNotNone(entry, f"在線名單沒有 {name}")
        return entry["guest"]

    def invite(self, host, guest, state, name=GUEST_NAME):
        result = self.call(host, "cohost:invite", {"stream_id": state["stream_id"], "guest": self.key(host, state, name)})
        self.assertTrue(result["ok"], result)
        invited = self.received(guest, "cohost:invited")
        self.assertEqual(len(invited), 1)
        return invited[0]

    def accept(self, host, guest, state):
        invited = self.invite(host, guest, state)
        accepted = self.call(guest, "cohost:accept", {"invite_id": invited["invite_id"]})
        self.assertTrue(accepted["ok"], accepted)
        return accepted

    def go_cohost(self, host, guest, state):
        accepted = self.accept(host, guest, state)
        ready = self.call(host, "cohost:ready", {"stream_id": state["stream_id"],
                                                  "connection_id": accepted["connection_id"]})
        self.assertTrue(ready["ok"], ready)
        return accepted

    def all_payloads(self, *clients):
        payloads = []
        for client in clients:
            payloads.extend(item["args"] for item in client.get_received(NS))
        return payloads

    # ===== 權限 =====

    def test_request_requires_login_join_live_and_not_host(self):
        host = self.connect(self.host_http)
        anon = self.viewer()
        member = self.connect(self.guest_http)
        self.assertEqual(self.call(member, "cohost:request", {"stream_id": "x"})["code"], "NOT_LIVE")
        state = self.go_live(host)
        stream = {"stream_id": state["stream_id"]}
        self.assertEqual(self.call(anon, "cohost:request", stream)["code"], "AUTH_REQUIRED")
        # 還沒 viewer:join 的連線不能申請，也不能登記在線。
        self.assertEqual(self.call(member, "cohost:request", stream)["code"], "JOIN_REQUIRED")
        self.assertEqual(self.call(member, "cohost:hello")["code"], "JOIN_REQUIRED")
        self.assertTrue(self.call(member, "viewer:join")["ok"])
        self.assertEqual(self.call(member, "cohost:request", {"stream_id": "old"})["code"], "NOT_LIVE")
        self.assertEqual(self.call(member, "cohost:request", {"stream_id": 5})["code"], "INVALID_INPUT")
        # 主播帳號另開觀看分頁也不能申請。
        host_tab = self.viewer(self.host_http)
        self.assertEqual(self.call(host_tab, "cohost:request", stream)["code"], "SELF_GUEST")
        self.assertTrue(self.call(member, "cohost:request", stream)["ok"])

    def test_hello_reports_login_and_active_state(self):
        host, guest, state = self.setup_live()
        anon = self.connect(self.app.test_client())
        self.assertTrue(self.call(anon, "viewer:join")["ok"])
        hello = self.call(anon, "cohost:hello")
        self.assertEqual(hello, {"ok": True, "logged_in": False, "active": None,
                                 "stream_id": state["stream_id"], "requested": False})
        # 訪客不會出現在在線名單；登入觀眾會。
        names = [item["name"] for item in self.sync(host, state)["online"]]
        self.assertEqual(names, [GUEST_NAME])
        self.go_cohost(host, guest, state)
        late = self.viewer()
        self.assertEqual(self.call(late, "cohost:hello")["active"],
                         {"phase": "live", "name": GUEST_NAME, "guest": self.key_from_state(host)})

    def test_ready_advertises_split_layout_only_for_literal_true(self):
        host, guest, state = self.setup_live()
        watcher = self.viewer(self.other_http)
        stream_id = state["stream_id"]
        cases = (
            ({}, {}),
            ({"split_layout": 1}, {}),
            ({"split_layout": "true"}, {}),
            ({"split_layout": True}, {"split_layout": True}),
        )

        for options, capability in cases:
            with self.subTest(options=options):
                accepted = self.accept(host, guest, state)
                link = {"stream_id": stream_id, "connection_id": accepted["connection_id"]}
                ready = self.call(host, "cohost:ready", {**link, **options})
                self.assertTrue(ready["ok"], ready)

                public = {"name": GUEST_NAME, "guest": self.key_from_state(host), **capability}
                self.assertEqual(self.received(watcher, "cohost:state"), [
                    {"stream_id": stream_id, "active": True, **public},
                ])
                late = self.viewer()
                self.assertEqual(self.call(late, "cohost:hello")["active"], {"phase": "live", **public})

                self.assertTrue(self.call(guest, "cohost:end", link)["ok"])
                self.assertEqual(self.received(watcher, "cohost:state"), [
                    {"stream_id": stream_id, "active": False, "name": "", "guest": None},
                ])
                self.assertIsNone(self.call(late, "cohost:hello")["active"])
                late.disconnect(namespace=NS)

    def key_from_state(self, host):
        return self.room_extensions()["cohost"].session["key"]

    def test_only_current_host_can_manage(self):
        host, guest, state = self.setup_live()
        stream = {"stream_id": state["stream_id"]}
        for event in ("cohost:sync", "cohost:invite", "cohost:reject", "cohost:ready"):
            self.assertEqual(self.call(guest, event, stream)["code"], "HOST_REQUIRED", event)
        self.assertEqual(self.call(host, "cohost:sync", {"stream_id": "舊場次"})["code"], "HOST_REQUIRED")
        # 主播帳號的另一個分頁不是目前主播。
        tab = self.connect(self.host_http)
        self.assertEqual(self.call(tab, "cohost:sync", stream)["code"], "HOST_REQUIRED")

    # ===== 申請 =====

    def test_request_cancel_and_host_list(self):
        host, guest, state = self.setup_live()
        stream = {"stream_id": state["stream_id"]}
        self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])
        self.assertTrue(self.call(guest, "cohost:request", stream)["ok"], "重複申請不算錯誤")
        lists = self.received(host, "cohost:requests")
        self.assertEqual(len(lists), 2)
        self.assertEqual([item["name"] for item in lists[-1]["requests"]], [GUEST_NAME])
        self.assertEqual(set(lists[-1]["requests"][0]), {"guest", "name"})
        self.assertTrue(self.call(guest, "cohost:hello")["requested"])
        online = self.sync(host, state)["online"]
        self.assertEqual(online[0]["requested"], True)
        self.assertTrue(self.call(guest, "cohost:cancel", stream)["ok"])
        self.assertEqual(self.received(host, "cohost:requests")[-1]["requests"], [])
        self.assertEqual(self.sync(host, state)["requests"], [])

    def test_reject_starts_cooldown(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        start = 4.285714285714286
        clock.now = start
        stream = {"stream_id": state["stream_id"]}
        self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])
        key = self.sync(host, state)["requests"][0]["guest"]
        result = self.call(host, "cohost:reject", {**stream, "guest": key})
        self.assertEqual(result["requests"], [])
        self.assertEqual(len(self.received(guest, "cohost:rejected")), 1)
        again = self.call(guest, "cohost:request", stream)
        self.assertEqual(again["code"], "COOLDOWN")
        self.assertEqual(again["retry_in"], COOLDOWN_SECONDS)
        clock.now = start + COOLDOWN_SECONDS - 0.25
        almost_ready = self.call(guest, "cohost:request", stream)
        self.assertEqual(almost_ready["code"], "COOLDOWN")
        self.assertEqual(almost_ready["retry_in"], 1)
        clock.now = start + COOLDOWN_SECONDS
        self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])

    def test_request_rate_limit_counts_only_new_requests(self):
        host, guest, state = self.setup_live()
        self.clock()
        stream = {"stream_id": state["stream_id"]}
        self.assertEqual(self.call(guest, "cohost:request", {"stream_id": "舊"})["code"], "NOT_LIVE")
        for _ in range(3):
            self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])
            self.assertTrue(self.call(guest, "cohost:cancel", stream)["ok"])
        self.assertEqual(self.call(guest, "cohost:request", stream)["code"], "RATE_LIMITED")

    def test_queue_limit(self):
        host, guest, state = self.setup_live()
        cohost = self.room_extensions()["cohost"]
        with self.room_extensions()["webrtc_room"].lock:
            for index in range(MAX_REQUESTS):
                cohost.requests[-index - 1] = {"sid": f"x{index}", "name": f"n{index}", "key": f"k{index}",
                                               "token": "t", "at": index}
            cohost.requests_stream = state["stream_id"]
        self.assertEqual(self.call(guest, "cohost:request", {"stream_id": state["stream_id"]})["code"], "QUEUE_FULL")

    # ===== 邀請與上台 =====

    def test_full_flow_signals_ready_and_end(self):
        host, guest, state = self.setup_live()
        other = self.viewer(self.other_http)
        chat = self.connect_chat(self.other_http)
        stream = {"stream_id": state["stream_id"]}
        self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])
        invited = self.invite(host, guest, state)
        self.assertEqual(invited["host_name"], HOST_NAME)
        self.assertEqual(invited["expires_in"], INVITE_SECONDS)
        self.assertEqual(invited["via"], "request")
        # 核准後申請移出列表。
        self.assertEqual(self.sync(host, state)["requests"], [])
        accepted = self.call(guest, "cohost:accept", {"invite_id": invited["invite_id"]})
        self.assertTrue(accepted["ok"])
        self.assertEqual(accepted["connect_seconds"], CONNECT_SECONDS)
        notice = self.received(host, "cohost:accepted")[0]
        self.assertEqual(notice["viewer_id"], self.guest_sid)
        self.assertEqual(notice["connection_id"], accepted["connection_id"])
        self.assertEqual(notice["name"], GUEST_NAME)
        link = {**stream, "connection_id": accepted["connection_id"]}
        # 訊號只在主播與來賓之間、方向正確。
        self.assertTrue(self.call(guest, "cohost:offer", {**link, "description": OFFER})["ok"])
        self.assertEqual(self.received(host, "cohost:offer")[0]["description"], OFFER)
        self.assertEqual(self.call(host, "cohost:offer", {**link, "description": OFFER})["code"], "GUEST_REQUIRED")
        self.assertEqual(self.call(guest, "cohost:answer", {**link, "description": ANSWER})["code"], "GUEST_REQUIRED")
        self.assertEqual(self.call(other, "cohost:offer", {**link, "description": OFFER})["code"], "GUEST_REQUIRED")
        self.assertEqual(self.call(other, "cohost:ice", {**link, "candidate": CANDIDATE})["code"], "GUEST_REQUIRED")
        self.assertTrue(self.call(host, "cohost:answer", {**link, "description": ANSWER})["ok"])
        self.assertEqual(self.received(guest, "cohost:answer")[0]["description"], ANSWER)
        self.assertTrue(self.call(host, "cohost:ice", {**link, "candidate": CANDIDATE})["ok"])
        self.assertTrue(self.call(guest, "cohost:ice", {**link, "candidate": None})["ok"])
        self.assertEqual(self.received(guest, "cohost:ice")[0]["candidate"], CANDIDATE)
        self.assertEqual(self.received(host, "cohost:ice")[0]["candidate"], None)
        self.assertEqual(self.call(guest, "cohost:offer", {**link, "connection_id": "舊", "description": OFFER})["code"],
                         "GUEST_REQUIRED")
        self.assertEqual(self.call(guest, "cohost:offer", {**link, "description": {"type": "offer", "sdp": "x" * 200000}})["code"],
                         "INVALID_INPUT")
        self.assertTrue(self.call(guest, "cohost:media", {**link, "camera_enabled": False, "mic_enabled": True})["ok"])
        self.assertEqual(self.received(host, "cohost:media")[0]["camera_enabled"], False)
        self.assertEqual(self.call(other, "cohost:media", {**link, "camera_enabled": False, "mic_enabled": True})["code"],
                         "GUEST_REQUIRED")
        # 上台前全房還沒有連麥狀態；ready 之後送一次。
        self.assertEqual(self.received(other, "cohost:state"), [])
        self.assertTrue(self.call(host, "cohost:ready", link)["ok"])
        states = self.received(other, "cohost:state")
        self.assertEqual(len(states), 1)
        self.assertEqual(states[0]["active"], True)
        self.assertEqual(states[0]["name"], GUEST_NAME)
        guest_key = states[0]["guest"]
        self.assertEqual(self.received(chat, "chat:guest", "/chat"), [{"guest": guest_key}])
        # 再按一次 ready 不會重送。
        self.assertEqual(self.call(host, "cohost:ready", link)["code"], "INVITE_EXPIRED")
        self.assertTrue(self.call(guest, "cohost:end", {"connection_id": accepted["connection_id"]})["ok"])
        ended = self.received(host, "cohost:ended")
        self.assertEqual(ended[-1]["by"], "guest")
        self.assertEqual(self.received(other, "cohost:state")[-1]["active"], False)
        self.assertEqual(self.received(chat, "chat:guest", "/chat"), [{"guest": None}])
        # 結束後可以再邀請。
        self.invite(host, guest, state)

    def test_existing_viewer_pairing_is_untouched(self):
        host, guest, state = self.setup_live()
        before = dict(self.room_extensions()["webrtc_room"].pairs)
        accepted = self.go_cohost(host, guest, state)
        self.assertEqual(dict(self.room_extensions()["webrtc_room"].pairs), before)
        names = {item["name"] for item in host.get_received(NS)}
        self.assertFalse(names & {"viewer:joined", "viewer:left"}, "連麥不應重建來賓自己的下行")
        self.assertTrue(self.call(host, "cohost:end", {"connection_id": accepted["connection_id"]})["ok"])
        self.assertEqual(dict(self.room_extensions()["webrtc_room"].pairs), before)

    def test_only_one_guest_at_a_time(self):
        host, guest, state = self.setup_live()
        self.viewer(self.other_http)
        self.invite(host, guest, state)
        other_key = self.key(host, state, OTHER_NAME)
        result = self.call(host, "cohost:invite", {"stream_id": state["stream_id"], "guest": other_key})
        self.assertEqual(result["code"], "COHOST_BUSY")
        # 已被邀請的人不能再申請。
        self.assertEqual(self.call(guest, "cohost:request", {"stream_id": state["stream_id"]})["code"], "COHOST_BUSY")

    def test_invite_expires(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        invited = self.invite(host, guest, state)
        clock.advance(INVITE_SECONDS + 1)
        self.assertEqual(self.call(guest, "cohost:accept", {"invite_id": invited["invite_id"]})["code"],
                         "INVITE_EXPIRED")
        self.assertEqual(self.received(host, "cohost:ended")[-1]["reason"], "timeout")
        self.assertIsNone(self.room_extensions()["cohost"].session)

    def test_connecting_expires_without_ready(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        accepted = self.accept(host, guest, state)
        clock.advance(CONNECT_SECONDS + 1)
        link = {"stream_id": state["stream_id"], "connection_id": accepted["connection_id"]}
        self.assertEqual(self.call(host, "cohost:ready", link)["code"], "INVITE_EXPIRED")
        self.assertEqual(self.received(guest, "cohost:ended")[-1]["reason"], "timeout")

    def test_decline_starts_invite_cooldown(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        invited = self.invite(host, guest, state)
        self.assertTrue(self.call(guest, "cohost:decline", {"invite_id": invited["invite_id"]})["ok"])
        self.assertEqual(self.received(host, "cohost:ended")[-1]["reason"], "declined")
        again = self.call(host, "cohost:invite", {"stream_id": state["stream_id"], "guest": self.key(host, state)})
        self.assertEqual(again["code"], "COOLDOWN")
        clock.advance(COOLDOWN_SECONDS + 1)
        self.invite(host, guest, state)

    def test_only_invited_connection_can_accept(self):
        host, guest, state = self.setup_live(clock_start=10.0)
        other = self.viewer(self.other_http)
        second_tab = self.viewer(self.guest_http)
        invited = self.invite(host, second_tab, state)
        # 同帳號多個分頁時邀請給最新登記的那個；其他連線不能接受。
        self.assertEqual(self.call(other, "cohost:accept", {"invite_id": invited["invite_id"]})["code"],
                         "GUEST_REQUIRED")
        self.assertEqual(self.call(guest, "cohost:accept", {"invite_id": invited["invite_id"]})["code"],
                         "GUEST_REQUIRED")
        self.assertEqual(self.call(second_tab, "cohost:accept", {"invite_id": "別的"})["code"], "INVITE_EXPIRED")
        self.assertTrue(self.call(second_tab, "cohost:accept", {"invite_id": invited["invite_id"]})["ok"])

    def test_requesting_tab_has_priority_over_newer_connection(self):
        host, requesting_tab, state = self.setup_live(clock_start=10.0)
        stream = {"stream_id": state["stream_id"]}
        self.assertTrue(self.call(requesting_tab, "cohost:request", stream)["ok"])
        newer_tab = self.viewer(self.guest_http)

        invite = self.invite(host, requesting_tab, state)
        self.assertEqual(self.received(newer_tab, "cohost:invited"), [])
        payload = {"invite_id": invite["invite_id"]}
        self.assertEqual(self.call(newer_tab, "cohost:accept", payload)["code"], "GUEST_REQUIRED")
        self.assertTrue(self.call(requesting_tab, "cohost:accept", payload)["ok"])

    def test_invite_requires_online_member_and_not_self(self):
        host, guest, state = self.setup_live()
        stream = {"stream_id": state["stream_id"]}
        self.assertEqual(self.call(host, "cohost:invite", {**stream, "guest": "不存在"})["code"], "NOT_ONLINE")
        self.assertEqual(self.call(host, "cohost:invite", {**stream, "guest": None})["code"], "NOT_ONLINE")
        host_tab = self.viewer(self.host_http)
        self.assertNotIn(HOST_NAME, [item["name"] for item in self.sync(host, state)["online"]])
        host_key = self.room_extensions()["cohost"].presence[next(
            sid for sid, member in self.room_extensions()["cohost"].presence.items() if member["name"] == HOST_NAME)]["key"]
        self.assertEqual(self.call(host, "cohost:invite", {**stream, "guest": host_key})["code"], "SELF_GUEST")
        self.assertTrue(host_tab.is_connected(NS))

    # ===== 清理 =====

    def test_guest_disconnect_ends_and_allows_new_session(self):
        host, guest, state = self.setup_live()
        other = self.viewer(self.other_http)
        self.go_cohost(host, guest, state)
        other.get_received(NS)
        guest.disconnect(namespace=NS)
        self.assertEqual(self.received(host, "cohost:ended")[-1]["reason"], "disconnected")
        self.assertEqual(self.received(other, "cohost:state")[-1]["active"], False)
        self.assertNotIn(GUEST_NAME, [item["name"] for item in self.sync(host, state)["online"]])
        self.invite(host, other, state, OTHER_NAME)

    def test_stop_and_restart_clear_session_and_requests(self):
        host, guest, state = self.setup_live()
        other = self.viewer(self.other_http)
        self.assertTrue(self.call(other, "cohost:request", {"stream_id": state["stream_id"]})["ok"])
        self.go_cohost(host, guest, state)
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual(self.received(guest, "cohost:ended")[-1]["reason"], "stream_ended")
        self.assertIsNone(self.room_extensions()["cohost"].session)
        new_state = self.go_live(host)
        self.assertEqual(self.sync(host, new_state)["requests"], [])

    def test_host_disconnect_ends_session(self):
        host, guest, state = self.setup_live()
        self.go_cohost(host, guest, state)
        guest.get_received(NS)
        host.disconnect(namespace=NS)
        ended = self.received(guest, "cohost:ended")
        self.assertEqual(ended[-1]["reason"], "stream_ended")

    def test_guest_logout_ends_session_and_presence(self):
        host, guest, state = self.setup_live()
        self.assertTrue(self.call(guest, "cohost:request", {"stream_id": state["stream_id"]})["ok"])
        self.go_cohost(host, guest, state)
        response = self.guest_http.post("/logout", data={"csrf_token": csrf_from(self.guest_http, "/logout")})
        self.assertEqual(response.status_code, 302)
        self.assertEqual(self.received(host, "cohost:ended")[-1]["reason"], "logged_out")
        cohost = self.room_extensions()["cohost"]
        self.assertEqual(cohost.presence, {})
        self.assertEqual(cohost.requests, {})

    def test_logout_while_invited_blocks_accept(self):
        host, guest, state = self.setup_live()
        invited = self.invite(host, guest, state)
        self.guest_http.post("/logout", data={"csrf_token": csrf_from(self.guest_http, "/logout")})
        self.assertEqual(self.received(host, "cohost:ended")[-1]["reason"], "logged_out")
        # 多房間的外層寫入檢查會先回 AUTH_REQUIRED；單房間由 cohost.py 回邀請已失效。
        self.assertIn(self.call(guest, "cohost:accept", {"invite_id": invited["invite_id"]})["code"],
                      {"INVITE_EXPIRED", "AUTH_REQUIRED"})

    def test_end_hook_for_host_grace(self):
        host, guest, state = self.setup_live()
        self.go_cohost(host, guest, state)
        with self.app.app_context(), self.room_scope():
            self.assertTrue(self.app.extensions["cohost_end"]("host_unavailable"))
            self.assertFalse(self.app.extensions["cohost_end"]("host_unavailable"))
        self.assertEqual(self.received(guest, "cohost:ended")[-1]["reason"], "host_unavailable")

    def test_stale_end_does_not_end_new_invite(self):
        host, guest, state = self.setup_live()
        invited = self.invite(host, guest, state)
        self.assertTrue(self.call(host, "cohost:end", {"invite_id": "舊的"})["ok"])
        self.assertIsNotNone(self.room_extensions()["cohost"].session)
        self.assertTrue(self.call(host, "cohost:end", {"invite_id": invited["invite_id"]})["ok"])
        self.assertEqual(self.received(guest, "cohost:ended")[-1]["by"], "host")

    # ===== 隱私、限流、開關 =====

    def test_payloads_do_not_expose_ids_or_tokens(self):
        host, guest, state = self.setup_live()
        other = self.viewer(self.other_http)
        self.assertTrue(self.call(guest, "cohost:request", {"stream_id": state["stream_id"]})["ok"])
        sync = self.sync(host, state)
        accepted = self.go_cohost(host, guest, state)
        self.call(guest, "cohost:end", {"connection_id": accepted["connection_id"]})
        text = json.dumps([sync, accepted, self.all_payloads(host, guest, other)], ensure_ascii=False)
        for forbidden in ("user_id", "token", "\"sid\""):
            self.assertNotIn(forbidden, text)
        # 一般觀眾收到的只有全房狀態，沒有任何 sid 或 connection_id。
        for name in ("cohost:state",):
            for payload in self.received(other, name):
                self.assertEqual(set(payload), {"stream_id", "active", "name", "guest"})

    def test_signal_rate_limit(self):
        host, guest, state = self.setup_live()
        self.clock()
        accepted = self.accept(host, guest, state)
        link = {"stream_id": state["stream_id"], "connection_id": accepted["connection_id"]}
        for _ in range(10):
            self.assertTrue(self.call(guest, "cohost:offer", {**link, "description": OFFER})["ok"])
        self.assertEqual(self.call(guest, "cohost:offer", {**link, "description": OFFER})["code"], "RATE_LIMITED")
        # 主播方向各自計數。
        self.assertTrue(self.call(host, "cohost:answer", {**link, "description": ANSWER})["ok"])

    def test_new_chat_connection_gets_guest_after_history(self):
        host, guest, state = self.setup_live()
        self.go_cohost(host, guest, state)
        chat = self.connect_chat(self.other_http)
        names = [item["name"] for item in chat.get_received("/chat")]
        self.assertEqual(names[:2], ["chat:history", "chat:guest"])

    def test_chat_connection_without_cohost_only_gets_history(self):
        host, guest, state = self.setup_live()
        chat = self.connect_chat(self.other_http)
        self.assertEqual([item["name"] for item in chat.get_received("/chat")], ["chat:history"])

    # ===== 冷卻秒數 =====
    # 剩餘秒數 = (拒絕當下的時鐘 + 60) - 現在的時鐘。加 60 跨過 2 的次方時，和會少一個精確位元，
    # 相減可能得到 60.00000000001455，舊算法無條件進位成 61；以前共用的假時鐘從 time.monotonic() 開始，CI 上因此偶爾失敗。
    # 共用的假時鐘現在從固定的 1000.0 開始，這兩個測試仍刻意從下面的大起點開始，檢查進位不受起點影響。
    # 起點由小到大、彼此相隔超過冷卻時間：123456.789 與 1_000_000.1 相減剛好 60；
    # 131040.123 與 1_048_570.123 在舊算法下立刻再試回 61、過 1 秒回 60。
    COOLDOWN_CLOCK_STARTS = (123456.789, 131040.123, 1_000_000.1, 1_048_570.123)

    def test_reject_cooldown_seconds_with_large_clock(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        stream = {"stream_id": state["stream_id"]}
        for start in self.COOLDOWN_CLOCK_STARTS:
            with self.subTest(start=start):
                clock.now = start
                self.assertTrue(self.call(guest, "cohost:request", stream)["ok"])
                key = self.sync(host, state)["requests"][0]["guest"]
                self.assertTrue(self.call(host, "cohost:reject", {**stream, "guest": key})["ok"])
                again = self.call(guest, "cohost:request", stream)
                self.assertEqual(again["code"], "COOLDOWN")
                self.assertEqual(again["retry_in"], COOLDOWN_SECONDS)
                clock.advance(1)
                self.assertEqual(self.call(guest, "cohost:request", stream)["retry_in"], COOLDOWN_SECONDS - 1)

    def test_decline_cooldown_seconds_with_large_clock(self):
        host, guest, state = self.setup_live()
        clock = self.clock()
        for start in self.COOLDOWN_CLOCK_STARTS:
            with self.subTest(start=start):
                clock.now = start
                invited = self.invite(host, guest, state)
                self.assertTrue(self.call(guest, "cohost:decline", {"invite_id": invited["invite_id"]})["ok"])
                retry = {"stream_id": state["stream_id"], "guest": self.key(host, state)}
                again = self.call(host, "cohost:invite", retry)
                self.assertEqual(again["code"], "COOLDOWN")
                self.assertEqual(again["retry_in"], COOLDOWN_SECONDS)
                clock.advance(1)
                self.assertEqual(self.call(host, "cohost:invite", retry)["retry_in"], COOLDOWN_SECONDS - 1)


class DisabledCohostTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.config = {"TESTING": True, "SECRET_KEY": "cohost-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                       "SQLITE_PATH": str(Path(self.temp.name) / "off.sqlite3"), "WEBRTC_STUN_URLS": "",
                       "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}

    def test_disabled_rejects_events_and_hides_pages(self):
        app = create_app({**self.config, "COHOST_ENABLED": "0"})
        self.assertIs(app.config["COHOST_ENABLED"], False)
        http = login_user(app, HOST_NAME)
        client = socketio.test_client(app, namespace=NS, flask_test_client=http)
        self.addCleanup(client.disconnect, namespace=NS)
        for event in ("cohost:hello", "cohost:request", "cohost:sync", "cohost:invite", "cohost:accept",
                      "cohost:offer", "cohost:answer", "cohost:ice", "cohost:ready", "cohost:end"):
            result = client.emit(event, {}, namespace=NS, callback=True)
            self.assertEqual(result["code"], "COHOST_DISABLED", event)
        for path in ("/broadcast", "/watch"):
            page = http.get(path).get_data(as_text=True)
            self.assertNotIn("cohost-", page, path)

    def test_enabled_pages_load_modules(self):
        app = create_app(self.config)
        self.assertIs(app.config["COHOST_ENABLED"], True)
        http = login_user(app, HOST_NAME)
        broadcast = http.get("/broadcast").get_data(as_text=True)
        watch = http.get("/watch").get_data(as_text=True)
        self.assertIn("js/cohost-host.js", broadcast)
        self.assertIn('id="cohost-group"', broadcast)
        self.assertIn("js/cohost-guest.js", watch)
        self.assertIn('id="cohost-guest"', watch)
        # 模組要在 broadcast.js／watch.js 之前載入，掛勾才會存在。
        self.assertLess(broadcast.index("js/cohost-host.js"), broadcast.index("js/broadcast.js"))
        self.assertLess(watch.index("js/cohost-guest.js"), watch.index("js/watch.js"))

    def test_invalid_setting_is_rejected(self):
        with self.assertRaises(RuntimeError):
            create_app({**self.config, "COHOST_ENABLED": "yes"})


class SingleRoomCohostTests(CohostScenarios, unittest.TestCase):
    def make_app(self, extra):
        self.path = Path(self.temp.name) / "cohost.sqlite3"
        return create_app({
            "TESTING": True, "SECRET_KEY": "cohost-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(self.path), "WEBRTC_STUN_URLS": "",
            "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra,
        })

    def connect(self, http):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=http))

    def connect_chat(self, http):
        return self.track(socketio.test_client(self.app, namespace="/chat", flask_test_client=http), "/chat")

    def room_extensions(self):
        return self.app.extensions

    def room_scope(self):
        from contextlib import nullcontext
        return nullcontext()


class MultiroomCohostTests(CohostScenarios, unittest.TestCase):
    def make_app(self, extra):
        self.path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "cohost-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(self.path), "WEBRTC_STUN_URLS": "",
                  "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra}
        create_app(config)
        channel_migration.apply(self.path, plan=channel_migration.check(self.path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(self.path, plan=room_migration.check(self.path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = app.extensions["room_registry"]
        return app

    def setUp(self):
        super().setUp()
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]

    def cleanup_clients(self):
        super().cleanup_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, http, slug=None):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=http,
                                               auth={"channel": slug or self.slug}))

    def connect_chat(self, http):
        return self.track(socketio.test_client(self.app, namespace="/chat", flask_test_client=http,
                                               auth={"channel": self.slug}), "/chat")

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def room_scope(self):
        from rooms import using_room
        return using_room(self.registry.contexts[self.slug])

    def test_state_is_per_channel_and_cannot_invite_other_channel(self):
        host, guest, state = self.setup_live()
        other_host_http = login_user(self.app, "另一位主播")
        other_slug = other_host_http.get("/api/channel/me").get_json()["slug"]
        elsewhere = self.connect(self.other_http, other_slug)
        self.assertTrue(self.call(elsewhere, "viewer:join")["ok"])
        self.assertTrue(self.call(elsewhere, "cohost:hello")["ok"])
        self.assertIsNot(self.room_extensions()["cohost"], self.registry.contexts[other_slug].extensions["cohost"])
        self.assertNotIn(OTHER_NAME, [item["name"] for item in self.sync(host, state)["online"]])
        other_key = self.registry.contexts[other_slug].extensions["cohost"].presence[
            next(iter(self.registry.contexts[other_slug].extensions["cohost"].presence))]["key"]
        result = self.call(host, "cohost:invite", {"stream_id": state["stream_id"], "guest": other_key})
        self.assertEqual(result["code"], "NOT_ONLINE")

    def test_channel_field_is_rejected(self):
        host, guest, state = self.setup_live()
        result = self.call(guest, "cohost:request", {"stream_id": state["stream_id"], "channel": "x"})
        self.assertEqual(result["code"], "ROOM_IMMUTABLE")


if __name__ == "__main__":
    unittest.main()
