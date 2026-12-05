"""對已識別的隔離 Demo 服務做真 HTTP／Socket.IO polling 驗收；沒有瀏覽器或影音。"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import getpass
from html import unescape
from http.cookiejar import CookieJar
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlencode, urlsplit
import uuid

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from tools.joint_acceptance import check_ready, credentials, instance, read, save, source_provenance, stop

NS = "/webrtc"
CHAT = "/chat"
NAMES = ("JointHostA", "JointHostB", "JointA1", "JointA2", "JointB1", "JointB2")
CASE_IDS = ("six_role_login", "profiles_ownership", "directory_search_filter_sort_page",
            "csrf_idor", "follow_unfollow", "two_hosts_four_viewers_simulated",
            "chat_isolation", "poll_isolation", "gift_points_leaderboard_isolation",
            "host_authorization", "channel_switch_reconnect", "stop_restart_isolation",
            "cleanup")
EXPECTED = dict(zip(CASE_IDS, (
    "Six independent logins have the correct own channel",
    "Six distinct fixture owners and matching channel pages",
    "Directory search, filter, name order, and empty following page agree",
    "Cross-owner and missing-CSRF actions are refused",
    "Follow and unfollow persist for the acting viewer",
    "Two concurrent hosts and two simulated viewers in each room",
    "Each marked chat message reaches its own room exactly once",
    "Votes stay in their room and cross-room vote/close fail",
    "Each viewer sends one gift; debit, receiver, stream, and leaderboard reconcile",
    "Viewer cannot operate host actions or change room on a live connection",
    "A viewer reconnects A to B to A with correct counts",
    "Stopping and restarting A preserves B and rejects a stale stop",
    "Own streams, sockets, sessions, and follow state are cleaned up",
), strict=True))
STATUSES = ("PASS", "FAIL", "BLOCKED", "NOT_RUN", "UNKNOWN")
WORKER_TIMEOUT = 180
CLAIM_NAME = "http-acceptance-claim.json"
GIFT_CODE = "rose"


class CheckFailed(RuntimeError):
    """Evidence can include only messages authored by this tool."""


class CheckTimedOut(CheckFailed):
    pass


def now():
    return datetime.now(timezone.utc).isoformat()


def reason(error):
    return str(error) if isinstance(error, CheckFailed) else type(error).__name__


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
                if remaining <= 0:
                    raise CheckTimedOut("Socket.IO bounded wait expired")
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
        raise CheckFailed(message)


def csrf(text):
    for tag in re.findall(r"<input\b[^>]*>", text, flags=re.I):
        fields = {k.lower(): unescape(v) for k, _, v in re.findall(
            r'''([\w:-]+)\s*=\s*(["'])(.*?)\2''', tag, flags=re.S)}
        if fields.get("name") == "csrf_token" and fields.get("type", "").lower() == "hidden":
            token = fields.get("value", "")
            if len(token) >= 32:
                return token
    raise CheckFailed("Normal website form did not provide a CSRF token")


def ledger(root):
    """只讀本輪測試庫，記錄交易差額；不讀密碼雜湊或登入 token。"""
    database = root / "db" / "acceptance.sqlite3"
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        need(db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite quick_check failed")
        need(not db.execute("PRAGMA foreign_key_check").fetchall(), "SQLite foreign keys failed")
        db.execute("BEGIN")
        transactions = db.execute("SELECT stream_id, sender_id, receiver_id, channel_id, gift_code, price, balance_after "
                                  "FROM gift_transactions").fetchall()
        channels = {slug: (channel_id, owner) for channel_id, slug, owner in db.execute(
            "SELECT id, slug, owner_user_id FROM channels WHERE owner_user_id IS NOT NULL")}
        owners = {slug: owner for slug, (_, owner) in channels.items()}
        accounts = {name: (user_id, points) for user_id, name, points in db.execute(
            "SELECT id, username, points FROM users")}
        return {"transactions": transactions, "owners": owners, "accounts": accounts, "channels": channels}


def gift_price(response):
    need(isinstance(response, dict) and response.get("ok") is True
         and isinstance(response.get("catalog"), list), "Server did not provide a gift catalog")
    matches = [item.get("price") for item in response["catalog"]
               if isinstance(item, dict) and item.get("code") == GIFT_CODE]
    need(len(matches) == 1 and type(matches[0]) is int and matches[0] > 0,
         "Expected gift has no valid, unique server price")
    return matches[0]


def report_path(root, run, name=""):
    suffix = "-" + name if name else ""
    return root / "audit" / ("live-http-" + run + suffix + ".json")


def artifact(root, path):
    return {"path": path.relative_to(root).as_posix(), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def metadata(root, run, operator):
    version = sys.getwindowsversion() if sys.platform == "win32" else None
    os_name = f"Windows {version.major}.{version.minor}.{version.build}" if version else os.uname().sysname
    return {**source_provenance(root), "kind": "live-localhost-http-socketio-acceptance",
            "run_id": run, "tested_at": now(), "operator": operator, "os": os_name,
            "browser": "N/A (Python HTTP/polling client)", "browser_version": "N/A",
            "python_version": ".".join(str(value) for value in sys.version_info[:3]),
            "role_isolation": "Six independent in-memory CookieJars with room-bound polling clients",
            "scope": "REAL HTTP and Socket.IO polling; simulated media flags only",
            "bfcache": "NOT_RUN", "real_audio_video": "NOT_RUN",
            "mobile_safari": "NOT_RUN", "cross_network_turn": "NOT_RUN",
            "latency_audio_video_ms": None, "video_latency_ms": None, "audio_latency_ms": None,
            "webrtc_connection_establishment_ms": None}


def initial_cases():
    return {name: {"status": "NOT_RUN", "execution_status": "NOT_RUN", "expected": EXPECTED[name],
                   "actual": None, "artifacts": []} for name in CASE_IDS}


def save_case(root, report, name, result):
    path = report_path(root, report["run_id"], name)
    fields = ("git_commit", "git_dirty", "source_manifest_sha256", "operator", "os", "browser",
              "browser_version", "python_version", "role_isolation")
    save(path, {**{key: report[key] for key in fields}, "run_id": report["run_id"],
                "case": name, "tested_at": now(), **result}, new=True)
    return {**result, "artifacts": [artifact(root, path)]}


class LiveAcceptance:
    def __init__(self, root, *, run, operator):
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
        self.run = run
        self.roles = read(root / "roles.json")["roles"]
        need({r["username"] for r in self.roles} == set(NAMES) and len(self.roles) == 6,
             "Six-role fixture is incomplete")
        self.by_name = {r["username"]: r for r in self.roles}
        self.slugs = {r["room"]: r["owned_slug"] for r in self.roles if r["test_role"] == "host"}
        need(set(self.slugs) == {"A", "B"} and self.slugs["A"] != self.slugs["B"],
             "Host room assignments are invalid")
        self.report = {**metadata(root, run, operator), "origin": self.base,
            "checker_source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "server_run_id": self.state["run_id"], "cases": initial_cases(),
            "execution_status": "COMPLETED"}
        self.sessions = {}
        self.sockets = []
        self.clients = {}
        self.started = {}
        self.follow_restore = None
        self.lock = threading.Lock()
        self.events = {}
        self.application_timings = {}
        self.price = None

    def case(self, name, operation):
        pending = self.root / "audit" / ("http-current-" + self.run + ".json")
        save(pending, {"case": name, "tested_at": now()})
        result = {"execution_status": "COMPLETED", "expected": EXPECTED[name]}
        try:
            evidence = operation()
        except Exception as error:
            if isinstance(error, (CheckTimedOut, TimeoutError)):
                result["execution_status"] = self.report["execution_status"] = "TIMEOUT"
            result.update(status="FAIL", actual={"reason": reason(error)})
            self.report["cases"][name] = save_case(self.root, self.report, name, result)
            raise
        self.report["cases"][name] = save_case(self.root, self.report, name,
                                                {**result, "status": "PASS", "actual": evidence})
        return evidence

    def request(self, session, method, path, status=200, **kwargs):
        need(path.startswith("/") and not path.startswith("//") and "\\" not in path,
             "Only absolute local request paths are allowed")
        response = session.request(method, self.base + path, timeout=5, allow_redirects=False, **kwargs)
        need(response.status_code == status, "Unexpected HTTP status for " + method + ": "
             + str(response.status_code))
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
                "empty_second_page": True, "multi_page_navigation": "NOT_RUN", "fixture_channels": 6}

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
        need(result.get("ok") is accepted, "Unexpected application acknowledgement: " + event)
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
        need(not before["transactions"], "Gift ledger changed after preflight; no gifts sent")
        expected_transactions = []
        expected_accounts = dict(before["accounts"])
        # 四位觀眾都通過第二次唯讀檢查，才送第一筆禮物。
        for name in NAMES[2:]:
            status = self.call(name, "gift:sync")
            user_id, balance = before["accounts"][name]
            need(gift_price(status) == self.price, "Gift price changed after preflight; no gifts sent")
            need(type(balance) is int and balance >= self.price and status.get("balance") == balance,
                 "Insufficient or inconsistent test points for " + name + "; no gifts sent")
            room = self.by_name[name]["room"]
            channel, receiver = before["channels"][self.slugs[room]]
            expected_transactions.append((self.started[room]["stream_id"], user_id, receiver, channel,
                                          GIFT_CODE, self.price, balance - self.price))
            expected_accounts[name] = (user_id, balance - self.price)
        for name in NAMES[2:]:
            result = self.call(name, "gift:send", {"gift": GIFT_CODE})
            need(result["balance"] == expected_accounts[name][1]
                 and result["gift"]["gift"]["price"] == self.price, "Gift debit or price differed")
            gift_id = result["gift"]["id"]
            room = self.by_name[name]["room"]
            self.group_event(room, NS, "gift:show", lambda value: value.get("id") == gift_id)
        for room in ("A", "B"):
            entries = self.call("Joint" + room + "1", "gift:sync")["leaderboard"]["entries"]
            need({row["username"]: row["total"] for row in entries}
                 == {"Joint" + room + "1": self.price, "Joint" + room + "2": self.price},
                 "Leaderboard isolation failed")
        after = ledger(self.root)
        need(sorted(after["transactions"]) == sorted(expected_transactions)
             and after["accounts"] == expected_accounts, "Gift ledger, room recipient, or balances differed")
        return {"gifts": len(expected_transactions), "gift_unit_price": self.price,
                "total_virtual_points": len(expected_transactions) * self.price,
                "debit_receiver_stream_and_ledger": "reconciled", "real_payment": False}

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
                "browser_cleanup_bfcache_media_tracks": "NOT_RUN"}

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

    def preflight_fixtures(self):
        claim = self.root / "audit" / CLAIM_NAME
        need(not claim.exists() and not any(claim.parent.glob("live-http-*.json")),
             "HTTP acceptance already attempted here; create a new isolated workspace")
        baseline = ledger(self.root)
        need(not baseline["transactions"], "Existing gift transactions; create a new isolated workspace")
        accounts = baseline["accounts"]
        need(set(accounts) == set(NAMES), "Fixture database must contain exactly the six expected accounts")
        for name in NAMES:
            role = self.by_name[name]
            user_id, points = accounts[name]
            expected_room = "A" if name in ("JointHostA", "JointA1", "JointA2") else "B"
            expected_role = "host" if name in NAMES[:2] else "viewer"
            need(role["user_id"] == user_id and type(points) is int and points >= 0
                 and role["room"] == expected_room and role["test_role"] == expected_role
                 and baseline["owners"].get(role["owned_slug"]) == user_id
                 and role["watch_slug"] == self.slugs[expected_room], "Six-role fixture account/ownership mismatch")

        # 唯讀 gift:sync 提供實際交易價格，安全檢查在登入及交易前完成。
        anonymous = LocalSession(self.base)
        client = PollingClient(anonymous, self.base, lambda *args: None)
        try:
            client.connect(auth={"channel": self.slugs["A"]})
            self.price = gift_price(client.call("gift:sync"))
        finally:
            try:
                client.disconnect()
            finally:
                anonymous.close()
        for name in NAMES[2:]:
            need(accounts[name][1] >= self.price, "Insufficient test points for " + name + "; no login or gift attempted")

        instance(self.root, self.state)
        try:
            save(claim, {"run_id": self.run, "server_run_id": self.state["run_id"],
                         "tested_at": now()}, new=True)
        except FileExistsError:
            raise CheckFailed("Another HTTP run already claimed this workspace") from None
        return {"six_roles_verified": 6, "required_viewer_points_each": self.price,
                "viewers_funded": 4, "hosts_spend_points": False, "prior_gift_transactions": 0}

    def run_all(self):
        try:
            self.preflight()
            fixture = self.preflight_fixtures()
        except Exception as error:
            timing = "TIMEOUT" if isinstance(error, (CheckTimedOut, TimeoutError)) else "COMPLETED"
            self.report["execution_status"] = timing
            self.report["preflight"] = {"status": "BLOCKED", "execution_status": timing, "reason": reason(error)}
            for item in self.report["cases"].values():
                item.update(status="BLOCKED", actual={"reason": "Preflight failed before fixture login"})
            return self.finish()  # 沒有啟動自己的資源，不跑一般 cleanup／logout。
        self.report["preflight"] = {"status": "PASS", "execution_status": "COMPLETED",
                                    "method": "anonymous idle GET and gift catalog ACK plus read-only SQLite",
                                    **fixture}
        operations = (self.login, self.profiles, self.search, self.permissions, self.follow,
                      self.start, self.chat, self.poll, self.gifts, self.authorization,
                      self.switch, self.restart)
        try:
            for name, operation in zip(CASE_IDS, operations):
                self.case(name, operation)
        except Exception:
            pass  # Individual conditions and completed artifacts were already recorded.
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
        self.report["application_ack_ms"] = {
            "method": "same-client perf_counter around event send through acknowledgement; NOT browser rendering, connection setup, or audiovisual latency",
            "events": {event: {"samples": len(values), "mean": round(statistics.mean(values), 3),
                               "median": round(statistics.median(values), 3), "max": round(max(values), 3)}
                       for event, values in self.application_timings.items()}}
        return finish_report(self.root, self.report)


def summary(root, path, report):
    return {"status": report["status"], "execution_status": report["execution_status"],
            "report": str(path), "report_sha256": artifact(root, path)["sha256"],
            "counts": report["counts"], "scope": report["scope"], "real_audio_video": "NOT_RUN"}


def finish_report(root, report, name=""):
    states = [item["status"] for item in report["cases"].values()]
    report["counts"] = {status: states.count(status) for status in STATUSES}
    report["completed_utc"] = now()
    path = report_path(root, report["run_id"], name)
    save(path, report, new=True)
    return summary(root, path, report)


def incomplete_report(root, run, operator, status, timing, message):
    report = {**metadata(root, run, operator), "status": status, "execution_status": timing,
              "reason": message, "cases": initial_cases()}
    for name in CASE_IDS:
        path = report_path(root, run, name)
        if path.is_file():
            item = read(path)
            fields = ("status", "execution_status", "expected", "actual")
            report["cases"][name] = {**{key: item[key] for key in fields}, "artifacts": [artifact(root, path)]}
    pending = root / "audit" / ("http-current-" + run + ".json")
    if pending.is_file():
        name = read(pending).get("case")
        if name in CASE_IDS and report["cases"][name]["status"] == "NOT_RUN":
            report["cases"][name] = save_case(root, report, name, {
                "status": "UNKNOWN", "execution_status": timing,
                "expected": EXPECTED[name], "actual": {"reason": message}})
    return report


def stop_timed_out_run(root, run):
    # 只停止本次 worker 已取得專用執行權的驗收實例。
    try:
        claim = read(root / "audit" / CLAIM_NAME)
        if claim.get("run_id") != run:
            return "NOT_RUN"
        result = stop(root, expected_run_id=claim["server_run_id"])
        return "PASS" if result.get("stopped") is True else "UNKNOWN"
    except FileNotFoundError:
        return "NOT_RUN"
    except Exception:
        return "UNKNOWN"


def supervise(root, operator):
    check_ready(root)
    run = uuid.uuid4().hex
    path = report_path(root, run)
    script = root / "source" / "tools" / Path(__file__).name
    if not script.is_file() or script.read_bytes() != Path(__file__).read_bytes():
        return finish_report(root, incomplete_report(root, run, operator, "BLOCKED", "NOT_RUN",
                             "Checker version differs from the source snapshot; create a new workspace"))
    command = [sys.executable, "-I", "-B", str(script), "--workspace", str(root),
               "--operator", operator, "--worker-run", run]
    try:
        # Keep only structured artifacts. Avoid storing raw exception text or request URLs.
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=WORKER_TIMEOUT, check=False)
    except subprocess.TimeoutExpired:
        # subprocess.run kills/reaps its child. The worker's audit hook forbids child processes.
        report = incomplete_report(root, run, operator, "FAIL", "TIMEOUT", "HTTP worker deadline exceeded")
        report.update(worker_reaped=True, deadline_seconds=WORKER_TIMEOUT,
                      timed_out_server_cleanup=stop_timed_out_run(root, run))
        if path.exists():
            report["worker_report"] = artifact(root, path)
            return finish_report(root, report, "timeout")
        return finish_report(root, report)
    if path.exists():
        report = read(path)
        need(report["run_id"] == run and (report["status"] == "PASS") is (result.returncode == 0),
             "Worker response did not match its report")
        return summary(root, path, report)
    return finish_report(root, incomplete_report(root, run, operator, "FAIL", "COMPLETED",
                                                 "HTTP worker ended before completing its report"))


def run_worker(root, run, operator):
    def deny_children(event, args):
        if event in {"subprocess.Popen", "os.system", "os.posix_spawn", "os.exec"}:
            raise CheckFailed("The HTTP acceptance worker may not start child processes")

    sys.addaudithook(deny_children)
    try:
        check_ready(root)
        acceptance = LiveAcceptance(root, run=run, operator=operator)
    except (CheckFailed, OSError, ValueError, KeyError) as error:
        return finish_report(root, incomplete_report(root, run, operator, "BLOCKED", "NOT_RUN", reason(error)))
    return acceptance.run_all()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    need(sys.flags.isolated and sys.dont_write_bytecode, "Use Python -I -B")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--operator")
    parser.add_argument("--worker-run", help=argparse.SUPPRESS)
    args = parser.parse_args()
    operator = args.operator if args.operator is not None else getpass.getuser()
    need(re.fullmatch(r"[\w .@-]{1,40}", operator) and not operator.isspace(),
         "Provide a short operator label with --operator")
    if args.worker_run is not None:
        need(re.fullmatch(r"[0-9a-f]{32}", args.worker_run), "Workspace worker identity is invalid")
        check_ready(args.workspace)  # Verify the boundary before any report can be written.
        return run_worker(args.workspace, args.worker_run, operator)
    return supervise(args.workspace, operator)


if __name__ == "__main__":
    try:
        result = main()
    except Exception as error:
        result = {"status": "BLOCKED", "execution_status": "NOT_RUN", "reason": reason(error)}
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result["status"] == "PASS" else 1)
