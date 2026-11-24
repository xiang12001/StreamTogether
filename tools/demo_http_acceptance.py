"""對已識別的隔離 Demo 服務做真 HTTP／Socket.IO polling 驗收；沒有瀏覽器或影音。"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
from html import unescape
from http.cookiejar import CookieJar
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import statistics
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlencode, urlsplit
import uuid

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from tools.joint_acceptance import check_ready, credentials, instance, read, save

NS = "/webrtc"
CHAT = "/chat"
NAMES = ("JointHostA", "JointHostB", "JointA1", "JointA2", "JointB1", "JointB2")
CASE_IDS = ("six_role_login", "profiles_ownership", "directory_search_filter_sort_page",
            "csrf_idor", "follow_unfollow", "two_hosts_four_viewers_simulated",
            "chat_isolation", "poll_isolation", "gift_points_leaderboard_isolation",
            "host_authorization", "channel_switch_reconnect", "stop_restart_isolation",
            "cleanup")


class Response:
    def __init__(self, response):
        self.status_code = response.code
        self.headers = response.headers
        self.content = response.read()
        self.text = self.content.decode("utf-8", errors="replace")
        response.close()

    def json(self):
        return json.loads(self.text)


class LocalSession:
    """stdlib CookieJar；拒絕代理、redirect及任意外部來源。"""
    def __init__(self, base):
        self.base = base
        self.cookies = CookieJar()

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None

        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.cookies), NoRedirect())

    def request(self, method, url, *, timeout=5, allow_redirects=False, data=None, headers=None):
        parts = urlsplit(url)
        need(parts.scheme == "http" and parts.hostname == "127.0.0.1"
             and parts.port == urlsplit(self.base).port and not parts.username and not parts.password,
             "HTTP origin escape refused")
        need(allow_redirects is False, "Automatic redirects are refused")
        headers = dict(headers or {})
        if isinstance(data, dict):
            data = urlencode(data).encode("utf-8")
            headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
        request = urllib.request.Request(url, method=method, data=data, headers=headers)
        try:
            response = self.opener.open(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            response = error
        return Response(response)

    def close(self):
        self.cookies.clear()


class PollingClient:
    """最小EIO4測試client：真HTTP polling、雙namespace、ACK、ping/pong，有界且無自動重連。"""
    def __init__(self, session, base, capture):
        from engineio.packet import Packet as EnginePacket
        from engineio.payload import Payload
        from socketio.packet import Packet as SocketPacket
        self.EnginePacket, self.Payload, self.SocketPacket = EnginePacket, Payload, SocketPacket
        self.session, self.base, self.capture = session, base, capture
        self.sid = None
        self.connected = False
        self.namespaces = set()
        self.acknowledgements = {}
        self.condition = threading.Condition()
        self.send_lock = threading.Lock()
        self.stop = threading.Event()
        self.error = None
        self.next_ack = 1
        self.thread = None

    def endpoint(self):
        query = {"EIO": "4", "transport": "polling", "t": uuid.uuid4().hex}
        if self.sid:
            query["sid"] = self.sid
        return self.base + "/socket.io/?" + urlencode(query)

    def post(self, packet):
        with self.send_lock:
            payload = packet.encode()
            need(isinstance(payload, str), "Binary polling frames are not supported by this acceptance tool")
            response = self.session.request("POST", self.endpoint(), data=payload.encode("utf-8"),
                headers={"Content-Type": "text/plain;charset=UTF-8"})
            need(response.status_code == 200 and response.text == "OK", "Engine.IO POST rejected")

    def socket_packet(self, kind, data=None, namespace=NS, packet_id=None):
        encoded = self.SocketPacket(packet_type=kind, data=data, namespace=namespace, id=packet_id).encode()
        self.post(self.EnginePacket(4, data=encoded))

    def receive(self):
        try:
            while not self.stop.is_set():
                response = self.session.request("GET", self.endpoint(), timeout=35)
                need(response.status_code == 200, "Engine.IO polling GET rejected")
                payload = self.Payload(encoded_payload=response.text)
                for packet in payload.packets:
                    if packet.packet_type == 2:
                        self.post(self.EnginePacket(3, data=packet.data))
                    elif packet.packet_type == 1:
                        self.stop.set()
                    elif packet.packet_type == 4:
                        item = self.SocketPacket(encoded_packet=packet.data)
                        with self.condition:
                            if item.packet_type == 0:
                                self.namespaces.add(item.namespace)
                            elif item.packet_type == 1:
                                self.namespaces.discard(item.namespace)
                            elif item.packet_type == 2:
                                self.capture(item.namespace, item.data[0], item.data[1] if len(item.data) > 1 else None)
                            elif item.packet_type == 3:
                                self.acknowledgements[(item.namespace, item.id)] = item.data
                            elif item.packet_type == 4:
                                self.error = "Socket.IO namespace connection rejected"
                            self.condition.notify_all()
        except Exception as error:
            if not self.stop.is_set():
                self.error = type(error).__name__
                with self.condition:
                    self.condition.notify_all()

    def wait(self, predicate, timeout):
        deadline = time.monotonic() + timeout
        with self.condition:
            while not predicate():
                need(not self.error, "Polling receiver failed: " + str(self.error))
                remaining = deadline - time.monotonic()
                need(remaining > 0, "Socket.IO bounded wait expired")
                self.condition.wait(remaining)

    def connect(self, auth):
        response = self.session.request("GET", self.endpoint())
        need(response.status_code == 200, "Engine.IO handshake failed")
        packets = self.Payload(encoded_payload=response.text).packets
        need(len(packets) == 1 and packets[0].packet_type == 0, "Engine.IO opening packet missing")
        self.sid = packets[0].data["sid"]
        need(isinstance(self.sid, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", self.sid),
             "Invalid Engine.IO session identifier")
        self.connected = True
        self.thread = threading.Thread(target=self.receive, daemon=True, name="demo-http-polling")
        self.thread.start()
        for namespace in (NS, CHAT):
            self.socket_packet(0, data=auth, namespace=namespace)
            self.wait(lambda ns=namespace: ns in self.namespaces, 5)

    def transport(self):
        return "polling"

    def call(self, event, data=None, namespace=NS, timeout=5):
        packet_id = self.next_ack
        self.next_ack += 1
        self.socket_packet(2, data=[event, data] if data is not None else [event],
                           namespace=namespace, packet_id=packet_id)
        key = (namespace, packet_id)
        self.wait(lambda: key in self.acknowledgements, timeout)
        with self.condition:
            values = self.acknowledgements.pop(key)
        return values[0] if len(values) == 1 else values

    def disconnect(self):
        if not self.connected:
            return
        try:
            for namespace in (CHAT, NS):
                if namespace in self.namespaces:
                    self.socket_packet(1, namespace=namespace)
            self.stop.set()
            self.post(self.EnginePacket(1))
        finally:
            self.stop.set()
            self.connected = False
            if self.thread:
                self.thread.join(timeout=3)
                need(not self.thread.is_alive(), "Polling receiver did not finish after own disconnect")


def need(condition, message):
    if not condition:
        raise RuntimeError(message)


def csrf(text):
    for tag in re.findall(r"<input\b[^>]*>", text, flags=re.I):
        fields = {k.lower(): unescape(v) for k, _, v in re.findall(
            r'''([\w:-]+)\s*=\s*(["'])(.*?)\2''', tag, flags=re.S)}
        if fields.get("name") == "csrf_token" and fields.get("type", "").lower() == "hidden":
            token = fields.get("value", "")
            if len(token) >= 32:
                return token
    raise RuntimeError("Normal website form did not provide a CSRF token")


def ledger(root):
    """只讀本輪測試庫，記錄交易差額；不讀密碼雜湊或登入 token。"""
    database = root / "db" / "acceptance.sqlite3"
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        need(db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite quick_check failed")
        need(not db.execute("PRAGMA foreign_key_check").fetchall(), "SQLite foreign keys failed")
        count, points = db.execute("SELECT COUNT(*), COALESCE(SUM(price), 0) FROM gift_transactions").fetchone()
        owners = dict(db.execute("SELECT slug, owner_user_id FROM channels WHERE owner_user_id IS NOT NULL"))
        return {"gift_count": count, "gift_points": points, "owners": owners}


class LiveAcceptance:
    def __init__(self, root):
        self.root = root
        self.marker = check_ready(root)
        self.state = read(root / "runtime" / "server.json")
        need(self.state.get("status") == "running" and self.state.get("host") == "127.0.0.1",
             "Workspace server is not running on loopback")
        self.port = self.marker.get("port", 5050)
        need(isinstance(self.port, int) and not isinstance(self.port, bool)
             and 1024 <= self.port <= 65535 and self.state.get("port") == self.port,
             "Marker/server port mismatch")
        instance(root, self.state)  # nonce is sent only to the authenticated localhost endpoint.
        self.base = "http://127.0.0.1:" + str(self.port)
        self.run = uuid.uuid4().hex
        self.roles = read(root / "roles.json")["roles"]
        need({r["username"] for r in self.roles} == set(NAMES) and len(self.roles) == 6,
             "Six-role fixture is incomplete")
        self.by_name = {r["username"]: r for r in self.roles}
        self.slugs = {r["room"]: r["owned_slug"] for r in self.roles if r["test_role"] == "host"}
        need(set(self.slugs) == {"A", "B"} and self.slugs["A"] != self.slugs["B"],
             "Host room assignments are invalid")
        self.report = {"kind": "live-localhost-http-socketio-acceptance", "run_id": self.run,
            "utc": datetime.now(timezone.utc).isoformat(), "origin": self.base,
            "checker_source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "app_source_manifest_sha256": hashlib.sha256((root / "audit" / "source-manifest.json").read_bytes()).hexdigest(),
            "server_run_id": self.state["run_id"], "scope": "REAL HTTP and Socket.IO polling; simulated media flags only",
            "cases": {name: {"status": "NOT_TESTED"} for name in CASE_IDS},
            "browser": "NOT_TESTED", "bfcache": "NOT_TESTED", "real_audio_video": "NOT_TESTED",
            "mobile_safari": "NOT_TESTED", "cross_network_turn": "NOT_TESTED",
            "latency_audio_video_ms": None, "video_latency_ms": None, "audio_latency_ms": None,
            "webrtc_connection_establishment_ms": None}
        self.sessions = {}
        self.sockets = []
        self.clients = {}
        self.started = {}
        self.follow_restore = None
        self.lock = threading.Lock()
        self.events = {}
        self.application_timings = {}

    def case(self, name, operation):
        try:
            evidence = operation()
            self.report["cases"][name] = {"status": "PASS", "evidence": evidence}
            return evidence
        except Exception as error:
            # Do not serialize arbitrary HTTP errors, headers, cookies, or exception reprs.
            message = str(error) if isinstance(error, RuntimeError) else type(error).__name__
            self.report["cases"][name] = {"status": "FAIL", "reason": message}
            raise

    def request(self, session, method, path, status=200, **kwargs):
        need(path.startswith("/") and not path.startswith("//") and "\\" not in path,
             "Only absolute local request paths are allowed")
        response = session.request(method, self.base + path, timeout=5, allow_redirects=False, **kwargs)
        need(response.status_code == status, "Unexpected HTTP status: " + method + " "
             + urlsplit(path).path + " / " + str(response.status_code))
        if "Location" in response.headers:
            location = urlsplit(response.headers["Location"])
            need(not location.scheme and not location.netloc and location.path.startswith("/")
                 and not location.path.startswith("//") and "\\" not in location.path,
                 "Redirect outside the verified origin was refused")
        return response

    def form(self, name, path, fields, status=302):
        session = self.sessions[name]
        token = csrf(self.request(session, "GET", path).text)
        return self.request(session, "POST", path, status, data={**fields, "csrf_token": token})

    def directory(self, **params):
        session = self.sessions["JointHostA"]
        return self.request(session, "GET", "/api/channels?" + urlencode(params)).json()

    def live(self):
        return {item["slug"]: item for item in self.directory(view="all")["items"]}

    def login(self):
        password = credentials(self.root)["password"]
        for name in NAMES:
            session = LocalSession(self.base)
            self.sessions[name] = session
            self.form(name, "/login", {"username": name, "password": password})
            me = self.request(session, "GET", "/api/channel/me").json()
            need(me["slug"] == self.by_name[name]["owned_slug"], "Login/own-channel mismatch")
        return {"independent_cookie_jars": 6, "normal_login_and_csrf": True}

    def profiles(self):
        owners = ledger(self.root)["owners"]
        listing = self.live()
        for role in self.roles:
            need(owners[role["owned_slug"]] == role["user_id"], "Fixture ownership mismatch")
            page = self.request(self.sessions[role["username"]], "GET", "/channels/" + role["watch_slug"])
            need('data-channel="' + role["watch_slug"] + '"' in page.text, "Page selected another channel")
        for room, category in (("A", "technology"), ("B", "music")):
            item = listing[self.slugs[room]]
            need(item["host_name"] == "JointHost" + room and item["category"] == category,
                 "Host/category assignment mismatch")
            need(item["display_name"] == self.by_name["JointHost" + room]["display_name"],
                 "Host display name mismatch")
        return {"owners_checked": 6, "hosts_distinct": True, "fixed_channel_pages": 6}

    def search(self):
        listing = self.directory(view="all", sort="name")
        need(listing["total"] == 6 and listing["pages"] == 1, "Unexpected fixture directory size")
        need([x["display_name"].casefold() for x in listing["items"]]
             == sorted(x["display_name"].casefold() for x in listing["items"]), "Name sorting failed")
        for room, category in (("A", "technology"), ("B", "music")):
            found = self.directory(view="all", q="PR20-" + room, category=category)
            need([x["slug"] for x in found["items"]] == [self.slugs[room]], "Search/category filter failed")
        need(self.directory(view="all", page=2)["items"] == [], "Empty second page failed")
        self.request(self.sessions["JointHostA"], "GET", "/api/channels?sort=invalid", 400)
        return {"search": True, "category": True, "name_sort": True,
                "empty_second_page": True, "multi_page_navigation": "NOT_TESTED: fixture has six channels"}

    def permissions(self):
        for room in ("A", "B"):
            session = self.sessions["JointHost" + room]
            other = self.slugs["B" if room == "A" else "A"]
            self.request(session, "GET", "/broadcast?channel=" + other, 403)
            own = self.slugs[room]
            self.request(session, "POST", "/settings/channel", 400, data={"slug": own})
            self.form("JointHost" + room, "/settings/channel", {"slug": other}, status=403)
        return {"cross_host_dashboard": "403", "missing_csrf": "400", "forged_owner_form": "403"}

    def follow(self):
        name, slug = "JointA1", self.slugs["A"]
        path = "/channels/" + slug
        listing = self.request(self.sessions[name], "GET", "/api/channels?view=all").json()
        original = next(x["following"] for x in listing["items"] if x["slug"] == slug)
        self.follow_restore = (name, slug, original)
        for action, expected in (("follow", True), ("unfollow", False)):
            self.request(self.sessions[name], "POST", path + "/follow", 302,
                data={"action": action, "csrf_token": csrf(self.request(self.sessions[name], "GET", path).text)})
            rows = self.request(self.sessions[name], "GET", "/api/channels?view=all").json()["items"]
            need(next(x["following"] for x in rows if x["slug"] == slug) is expected,
                 "Follow state did not persist")
        return {"follow": True, "unfollow": True}

    def connect(self, name, room=None):
        room = room or self.by_name[name]["room"]
        key = uuid.uuid4().hex
        self.events[key] = []
        def capture(namespace, event, data):
            if event in {"chat:message", "chat:gift", "chat:pinned", "gift:show", "poll:changed", "stream:state"}:
                with self.lock:
                    self.events[key].append((namespace, event, data))
        client = PollingClient(self.sessions[name], self.base, capture)
        self.sockets.append(client)
        client.connect(auth={"channel": self.slugs[room]})
        need(client.transport() == "polling", "Unexpected Socket.IO transport")
        self.clients[name] = (client, key)
        return client, key

    def call(self, name, event, data=None, namespace=NS, accepted=True):
        started = time.perf_counter()
        result = self.clients[name][0].call(event, data, namespace=namespace, timeout=5)
        elapsed_ms = (time.perf_counter() - started) * 1000
        need(isinstance(result, dict), "Missing application acknowledgement: " + event)
        need(result.get("ok") is accepted, "Unexpected application acknowledgement: "
             + event + " / " + str(result.get("code", "NO_CODE")))
        if accepted and event in {"chat:send", "poll:vote"}:
            self.application_timings.setdefault(event, []).append(elapsed_ms)
        return result

    def group_event(self, room, namespace, event, predicate):
        """有限等待事件到達；另一房間在同一觀察窗內不得收到相同測試事件。"""
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with self.lock:
                found = {name: any(ns == namespace and kind == event and predicate(value)
                                   for ns, kind, value in self.events[key])
                         for name, (_, key) in self.clients.items() if name in NAMES}
            if all(found[name] for name in NAMES if self.by_name[name]["room"] == room):
                break
            time.sleep(.03)
        time.sleep(.15)
        with self.lock:
            for name, (_, key) in self.clients.items():
                if name not in NAMES:
                    continue
                count = sum(ns == namespace and kind == event and predicate(value)
                            for ns, kind, value in self.events[key])
                need(count == (1 if self.by_name[name]["room"] == room else 0),
                     "Missing, duplicate, or cross-room event: " + event)

    def start(self):
        need(not any(item["live"] for item in self.live().values()),
             "Existing live session detected; refuse to take over")
        for name in NAMES:
            self.connect(name)
        for room in ("A", "B"):
            self.started[room] = self.call("JointHost" + room, "broadcast:start",
                {"camera_enabled": True, "mic_enabled": True, "title": "HTTP simulated " + room})["state"]
        for name in NAMES[2:]:
            self.call(name, "viewer:join")
        listing = self.live()
        need([listing[self.slugs[r]]["viewers"] for r in ("A", "B")] == [2, 2], "Viewer counts failed")
        return {"hosts": 2, "viewers": 4, "transport": "real Socket.IO polling",
                "media": "SIMULATED FLAGS ONLY: no PeerConnection or media tracks"}

    def chat(self):
        for room in ("A", "B"):
            message = "Demo live HTTP " + self.run + " " + room
            self.call("Joint" + room + "1", "chat:send", {"content": message}, CHAT)
            self.group_event(room, CHAT, "chat:message", lambda value: value.get("content") == message)
        return {"messages": 2, "same_room_recipients_each": 3, "opposite_room_recipients": 0}

    def poll(self):
        polls = {r: self.call("JointHost" + r, "poll:create",
                 {"question": "HTTP " + self.run + r, "options": ["Y", "N"]})["poll_id"] for r in ("A", "B")}
        for room in ("A", "B"):
            for seat in ("1", "2"):
                self.call("Joint" + room + seat, "poll:vote", {"poll_id": polls[room], "option_id": int(seat)})
            snapshot = self.call("Joint" + room + "1", "poll:sync")["poll"]
            need(snapshot["id"] == polls[room] and snapshot["total"] == 2, "Poll count/room mismatch")
            other = "B" if room == "A" else "A"
            self.call("Joint" + room + "1", "poll:vote", {"poll_id": polls[other], "option_id": 1}, accepted=False)
            self.call("JointHost" + room, "poll:close", {"poll_id": polls[other]}, accepted=False)
        return {"polls": 2, "votes": 4, "cross_room_vote_close": "rejected"}

    def gifts(self):
        before = ledger(self.root)
        for name in NAMES[2:]:
            balance = self.call(name, "gift:sync")["balance"]
            need(isinstance(balance, int) and balance >= 10, "Insufficient test points; no auto top-up")
            result = self.call(name, "gift:send", {"gift": "rose"})
            need(result["balance"] == balance - 10, "Gift debit failed")
            gift_id = result["gift"]["id"]
            room = self.by_name[name]["room"]
            self.group_event(room, NS, "gift:show", lambda value: value.get("id") == gift_id)
        for room in ("A", "B"):
            entries = self.call("Joint" + room + "1", "gift:sync")["leaderboard"]["entries"]
            need({row["username"]: row["total"] for row in entries}
                 == {"Joint" + room + "1": 10, "Joint" + room + "2": 10}, "Leaderboard isolation failed")
        after = ledger(self.root)
        need(after["gift_count"] - before["gift_count"] == 4
             and after["gift_points"] - before["gift_points"] == 40, "Gift transaction reconciliation failed")
        return {"gifts": 4, "total_virtual_points": 40, "debit_and_ledger": "reconciled", "real_payment": False}

    def authorization(self):
        self.call("JointA1", "broadcast:start", {"camera_enabled": True, "mic_enabled": True}, accepted=False)
        forged = self.call("JointA1", "viewer:join", {"channel": self.slugs["B"]}, accepted=False)
        need(forged.get("code") == "ROOM_IMMUTABLE", "Channel forgery was not rejected")
        for event, data in (("broadcast:stop", {"stream_id": self.started["A"]["stream_id"]}),
                            ("poll:create", {"question": "forged", "options": ["Y", "N"]})):
            self.call("JointA1", event, data, accepted=False)
        return {"viewer_host_controls": "rejected", "channel_forgery": "ROOM_IMMUTABLE"}

    def switch(self):
        self.clients["JointA1"][0].disconnect()
        self.connect("JointA1", "B")
        self.call("JointA1", "viewer:join")
        listing = self.live()
        need([listing[self.slugs[r]]["viewers"] for r in ("A", "B")] == [1, 3], "A to B counts failed")
        self.clients["JointA1"][0].disconnect()
        self.connect("JointA1", "A")
        self.call("JointA1", "viewer:join")
        listing = self.live()
        need([listing[self.slugs[r]]["viewers"] for r in ("A", "B")] == [2, 2], "B to A counts failed")
        return {"sequence": "disconnect both namespaces, A -> B -> A", "final_viewers": [2, 2],
                "browser_cleanup_bfcache_media_tracks": "NOT_TESTED"}

    def restart(self):
        old_a = self.started["A"]["stream_id"]
        old_b = self.started["B"]["stream_id"]
        self.call("JointHostA", "broadcast:stop", {"stream_id": old_a})
        del self.started["A"]
        listing = self.live()
        need(not listing[self.slugs["A"]]["live"] and listing[self.slugs["B"]]["live"], "Stopping A affected B")
        b_sync = self.call("JointB1", "poll:sync")
        need(b_sync["stream_id"] == old_b and b_sync["poll"]["total"] == 2, "B state changed when A stopped")
        self.started["A"] = self.call("JointHostA", "broadcast:start",
            {"camera_enabled": True, "mic_enabled": True, "title": "HTTP simulated A restart"})["state"]
        need(self.started["A"]["stream_id"] != old_a, "Restart reused old stream generation")
        self.call("JointHostA", "broadcast:stop", {"stream_id": old_a}, accepted=False)
        need(self.call("JointB1", "poll:sync")["stream_id"] == old_b, "Restarting A affected B")
        return {"A_new_generation": True, "B_unchanged": True, "stale_stop": "rejected"}

    def cleanup(self):
        errors = []
        for room, state in list(self.started.items()):
            try:
                self.call("JointHost" + room, "broadcast:stop", {"stream_id": state["stream_id"]})
            except Exception:
                errors.append("stop_" + room)
        for client in reversed(self.sockets):
            try:
                if client.connected:
                    client.disconnect()
            except Exception:
                errors.append("socket_disconnect")
        if self.follow_restore:
            name, slug, following = self.follow_restore
            try:
                path = "/channels/" + slug
                self.request(self.sessions[name], "POST", path + "/follow", 302,
                    data={"action": "follow" if following else "unfollow",
                          "csrf_token": csrf(self.request(self.sessions[name], "GET", path).text)})
            except Exception:
                errors.append("restore_follow")
        for name, session in self.sessions.items():
            try:
                self.form(name, "/logout", {})
            except Exception:
                errors.append("logout_" + name)
            finally:
                session.close()
        instance(self.root, self.state)
        need(not errors, "Cleanup failed: " + ", ".join(errors))
        return {"own_streams_stopped": True, "own_sockets_disconnected": True,
                "login_sessions_revoked": len(self.sessions), "server_left_running": True,
                "persisted_test_chat_polls_gift_records_retained": True}

    def preflight(self):
        # 先以匿名GET拒絕正在真人驗收的環境，不能先登入／改追蹤再發現LIVE。
        anonymous = LocalSession(self.base)
        try:
            listing = self.request(anonymous, "GET", "/api/channels?view=live").json()
            items = listing.get("items")
            need(isinstance(items, list) and all(isinstance(row, dict)
                 and type(row.get("live")) is bool for row in items), "Cannot establish an idle baseline")
            need(not any(row["live"] for row in items), "Refuse acceptance while a channel is LIVE")
        finally:
            anonymous.close()

    def run_all(self):
        try:
            self.preflight()
        except Exception as error:
            reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
            self.report["preflight"] = {"status": "BLOCKED", "reason": reason}
            for item in self.report["cases"].values():
                item.update(status="BLOCKED", reason="Idle preflight failed; no login or mutations attempted")
            return self.finish()  # 沒有啟動自己的資源，不跑一般cleanup／logout。
        self.report["preflight"] = {"status": "PASS", "method": "anonymous live-directory GET before login"}
        operations = (self.login, self.profiles, self.search, self.permissions, self.follow,
                      self.start, self.chat, self.poll, self.gifts, self.authorization,
                      self.switch, self.restart)
        try:
            for name, operation in zip(CASE_IDS, operations):
                self.case(name, operation)
        except Exception:
            for case in self.report["cases"].values():
                if case["status"] == "NOT_TESTED":
                    case.update(status="BLOCKED", reason="Earlier live acceptance prerequisite failed")
        finally:
            try:
                self.case("cleanup", self.cleanup)
            except Exception:
                pass
        return self.finish()

    def finish(self):
        states = [item["status"] for item in self.report["cases"].values()]
        self.report["status"] = ("PASS" if all(value == "PASS" for value in states)
                                 else "BLOCKED" if all(value == "BLOCKED" for value in states) else "FAIL")
        self.report["counts"] = {status: states.count(status) for status in ("PASS", "FAIL", "BLOCKED", "NOT_TESTED")}
        self.report["completed_utc"] = datetime.now(timezone.utc).isoformat()
        self.report["application_ack_ms"] = {
            "method": "same-client perf_counter around event send through acknowledgement; NOT browser rendering, connection setup, or audiovisual latency",
            "events": {event: {"samples": len(values), "mean": round(statistics.mean(values), 3),
                               "median": round(statistics.median(values), 3), "max": round(max(values), 3)}
                       for event, values in self.application_timings.items()}}
        path = self.root / "audit" / ("live-http-" + self.run + ".json")
        save(path, self.report, new=True)
        return {"status": self.report["status"], "report": str(path), "counts": self.report["counts"],
                "scope": self.report["scope"], "real_audio_video": "NOT_TESTED"}


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    need(sys.flags.isolated and sys.dont_write_bytecode, "Use Python -I -B")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    args = parser.parse_args()
    try:
        from engineio.packet import Packet as EnginePacket
        from engineio.payload import Payload
        from socketio.packet import Packet as SocketPacket
    except ImportError:
        return {"status": "BLOCKED", "reason": "Existing python-socketio/engineio codecs unavailable; no install attempted"}
    return LiveAcceptance(args.workspace).run_all()


if __name__ == "__main__":
    try:
        result = main()
    except Exception as error:
        result = {"status": "BLOCKED", "reason": str(error) if isinstance(error, RuntimeError) else type(error).__name__}
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result["status"] == "PASS" else 1)
