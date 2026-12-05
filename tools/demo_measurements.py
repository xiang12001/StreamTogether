"""離線 Demo 測量帳本與受控負載規劃；不啟動服務、不載入 app、dotenv 或資料庫。

所有紀錄都是操作者輸入，工具不宣稱實際影音或跨網路驗收通過。
每份資料用新檔保存，不覆寫舊測量。負載 profile 只有計畫，沒有網路執行器。
"""

import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import statistics
import sys
import tempfile
import uuid


KIND = "streamtogether-demo-measurements-v1"
MARKER = ".demo-measurements.json"
METHODS = ("single-recording", "ta-stopwatch", "calibrated-clocks")
MEDIA = ("video", "audio")
CONNECTIONS = ("host", "srflx", "relay", "mixed", "unknown")
MAX_RECORDS = 1000
MAX_EVENTS = 4096


def timestamp(value):
    """保留實際測試時間與時區，不接受無時區時間。"""
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, AttributeError) as error:
        raise ValueError("時間須為含時區的 ISO 8601") from error
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("時間須包含時區，例如 +08:00")
    return parsed.isoformat()


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def text(value, name, maximum=1000):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError(f"{name} 必須有內容且最多 {maximum} 字元")
    if any(ord(char) < 32 and char not in "\t\n" for char in value):
        raise ValueError(f"{name} 不得含控制字元")
    return value.strip()


def number(value, name, minimum=0, maximum=60000):
    if isinstance(value, bool):
        raise ValueError(f"{name} 必須是有限數字")
    try:
        result = float(value)
    except (ValueError, TypeError) as error:
        raise ValueError(f"{name} 必須是有限數字") from error
    if not math.isfinite(result) or not minimum <= result <= maximum:
        raise ValueError(f"{name} 必須介於 {minimum} 與 {maximum}")
    return result


def integer(value, name, minimum, maximum):
    result = number(value, name, minimum, maximum)
    if not result.is_integer():
        raise ValueError(f"{name} 必須是整數")
    return int(result)


def _linked(path):
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def _safe_root(value):
    supplied = Path(value).absolute()
    root = supplied.resolve()
    if supplied != root or _linked(supplied) or not root.is_dir():
        raise ValueError("測量工作目錄必須是實際目錄，不能是連結")
    if not re.fullmatch(r"StreamTogether-Measurements-[0-9a-f]{32}", root.name):
        raise ValueError("不是工具建立的測量工作目錄")
    marker = root / MARKER
    if _linked(marker) or not marker.is_file():
        raise ValueError("測量工作目錄標記缺失或不安全")
    data = json.loads(marker.read_text(encoding="utf-8"))
    if data.get("kind") != KIND or data.get("id") != root.name.rsplit("-", 1)[1]:
        raise ValueError("測量工作目錄標記不符")
    # 拒絕導向其他資料的 junction/symlink；不讀取 .env 或 SQLite。
    for item in root.rglob("*"):
        if _linked(item) or not item.resolve().is_relative_to(root):
            raise ValueError("測量工作目錄內不得有符號連結或 junction")
    for name in ("sessions", "samples", "profiles", "summaries", "evidence"):
        if not (root / name).is_dir():
            raise ValueError("測量工作目錄不完整")
    return root


def _new_json(path, value):
    # x 模式永不覆寫；資料檔是不可變的 append-only 紀錄。
    with path.open("x", encoding="utf-8", newline="\n") as target:
        json.dump(value, target, ensure_ascii=False, indent=2, allow_nan=False)
        target.write("\n")


def create_workspace(parent=None):
    base = Path(parent or tempfile.gettempdir()).absolute()
    if base != base.resolve() or _linked(base) or not base.is_dir():
        raise ValueError("parent 必須是已存在且不是連結的實際目錄")
    ident = uuid.uuid4().hex
    root = base / f"StreamTogether-Measurements-{ident}"
    root.mkdir(exist_ok=False)
    for name in ("sessions", "samples", "profiles", "summaries", "evidence"):
        (root / name).mkdir()
    _new_json(root / MARKER, {"kind": KIND, "id": ident, "created_at": utc_now(),
                             "initial_measurement_count": 0,
                             "note": "尚未輸入測量；建立成功不代表影音驗收通過"})
    return {"status": "CREATED", "workspace": str(root), "measurement_count": 0}


def _records(root, folder):
    files = sorted((root / folder).glob("*.json"))
    if len(files) > MAX_RECORDS:
        raise ValueError("紀錄超過安全上限，請建立新的測量工作目錄")
    result = []
    for path in files:
        if path.stat().st_size > 2_000_000:
            raise ValueError("紀錄檔超過安全大小")
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("id") != path.stem:
            raise ValueError("紀錄 ID 與檔名不符")
        result.append(data)
    return result


def add_session(workspace, *, name, media, method, host_network, viewer_network,
                host_device, viewer_device, host_browser, viewer_browser,
                connection, conditions, recorded_at, observer,
                clock_method=None, clock_uncertainty_ms=None, recording_fps=None,
                audio_sample_rate=None, quality="未記錄", source_commit="未記錄"):
    root = _safe_root(workspace)
    if len(_records(root, "sessions")) >= MAX_RECORDS:
        raise ValueError("情境數量已達上限")
    if media not in MEDIA or method not in METHODS or connection not in CONNECTIONS:
        raise ValueError("不支援的 media、method 或 connection")
    data = {"id": uuid.uuid4().hex, "kind": "operator-entered-session",
            "media": media, "method": method, "connection": connection,
            "recorded_at": timestamp(recorded_at), "entered_at": utc_now()}
    for key, value in {"name": name, "host_network": host_network,
                       "viewer_network": viewer_network, "host_device": host_device,
                       "viewer_device": viewer_device, "host_browser": host_browser,
                       "viewer_browser": viewer_browser, "conditions": conditions,
                       "observer": observer, "quality": quality,
                       "source_commit": source_commit}.items():
        data[key] = text(value, key)
    if method == "calibrated-clocks":
        data["clock_method"] = text(clock_method, "clock_method")
        data["clock_uncertainty_ms"] = number(clock_uncertainty_ms,
                                                "clock_uncertainty_ms", 0.001)
        data["clock_note"] = "輸入值必須已扣除實際量得時差；不可直接相減未同步裝置時間戳"
    elif clock_method is not None or clock_uncertainty_ms is not None:
        raise ValueError("只有 calibrated-clocks 接受時鐘校正欄位")
    if method == "single-recording":
        if media == "video":
            data["recording_fps"] = number(recording_fps, "recording_fps", 1, 1000)
            data["quantization_bound_ms"] = 2000 / data["recording_fps"]
        else:
            data["audio_sample_rate"] = integer(audio_sample_rate, "audio_sample_rate", 8000, 384000)
            data["quantization_bound_ms"] = 2000 / data["audio_sample_rate"]
        data["clock_note"] = "同一錄影/錄音時間軸比較真正來源與觀眾輸出，不使用兩台裝置時鐘"
    elif recording_fps is not None or audio_sample_rate is not None:
        raise ValueError("錄影/錄音取樣率只適用 single-recording")
    if (media == "video" and audio_sample_rate is not None) or (media == "audio" and recording_fps is not None):
        raise ValueError("影音的取樣率欄位不符")
    _new_json(root / "sessions" / f"{data['id']}.json", data)
    return data


def _get_session(root, session_id):
    if not isinstance(session_id, str) or not re.fullmatch(r"[0-9a-f]{32}", session_id):
        raise ValueError("session ID 格式錯誤")
    data = json.loads((root / "sessions" / f"{session_id}.json").read_text(encoding="utf-8"))
    if data.get("id") != session_id or data.get("kind") != "operator-entered-session":
        raise ValueError("session 紀錄不符")
    return data


def add_sample(workspace, *, session_id, delay_ms, uncertainty_ms, event_id,
               recorded_at, observer, evidence=None, note="人工測量", attested=False):
    root = _safe_root(workspace)
    session = _get_session(root, session_id)
    if not attested:
        raise ValueError("必須用 --attest 確認輸入是真實人工量測，非 RTT 或 signaling")
    samples = _records(root, "samples")
    if len(samples) >= MAX_RECORDS:
        raise ValueError("樣本數量已達上限")
    event_id = text(event_id, "event_id", 100)
    if any(item.get("session_id") == session_id and item.get("event_id") == event_id for item in samples):
        raise ValueError("同一情境的事件編號不能重複計入")
    uncertainty = number(uncertainty_ms, "uncertainty_ms", 0.001)
    floor = max(session.get("clock_uncertainty_ms", 0), session.get("quantization_bound_ms", 0))
    if uncertainty < floor:
        raise ValueError(f"不確定度不得小於所填時鐘/取樣條件的保守界限 {floor:.6g} ms")
    data = {"id": uuid.uuid4().hex, "kind": "operator-entered-sample",
            "session_id": session_id, "media": session["media"],
            "delay_ms": number(delay_ms, "delay_ms"), "uncertainty_ms": uncertainty,
            "event_id": event_id, "recorded_at": timestamp(recorded_at),
            "observer": text(observer, "observer"), "note": text(note, "note"),
            "entered_at": utc_now(), "attested_real_measurement": True}
    if evidence is not None:
        rel = Path(evidence)
        path = root / "evidence" / rel
        if rel.is_absolute() or not path.resolve().is_relative_to(root / "evidence") or not path.is_file():
            raise ValueError("evidence 必須是 evidence 目錄內已存在的相對檔名")
        data["evidence"] = rel.as_posix()
        # 不讀取/散列媒體內容；交接時檔案與帳本一起保存。
    _new_json(root / "samples" / f"{data['id']}.json", data)
    return data


def summarize(workspace, *, save=False):
    root = _safe_root(workspace)
    sessions = _records(root, "sessions")
    samples = _records(root, "samples")
    ids = {item["id"] for item in sessions}
    if any(item.get("session_id") not in ids for item in samples):
        raise ValueError("存在沒有對應情境的樣本")
    groups = []
    for session in sessions:
        selected = sorted((item for item in samples if item["session_id"] == session["id"]),
                          key=lambda item: (item["recorded_at"], item["event_id"]))
        if any(item.get("media") != session["media"] or not item.get("attested_real_measurement") for item in selected):
            raise ValueError("樣本的媒體類型或人工確認欄位不符")
        if len({item["event_id"] for item in selected}) != len(selected):
            raise ValueError("重複的測量事件")
        values = [number(item["delay_ms"], "delay_ms") for item in selected]
        uncertainties = [number(item["uncertainty_ms"], "uncertainty_ms", 0.001) for item in selected]
        group = {"session": session, "count": len(values),
                 "sampling_status": "ENOUGH_SAMPLES" if len(values) >= 5 else "NEEDS_MORE_SAMPLES",
                 "measurement_origin": "operator-entered; not independently verified",
                 "samples": selected,
                 "statistics_ms": None if not values else {
                     "mean": statistics.fmean(values), "median": statistics.median(values),
                     "maximum": max(values), "minimum": min(values),
                     "maximum_reported_uncertainty": max(uncertainties)}}
        groups.append(group)
    report = {"kind": KIND, "generated_at": utc_now(), "sessions": groups,
              "sample_count": len(samples), "no_threshold_verdict": True,
              "warning": "未合併不同情境或影音；沒有樣本即無實測結果。RTT/2、signaling、平台canvas標記另行列示，不能冒充含鏡頭/聲音的端到端量測。"}
    if save:
        target = root / "summaries" / f"{uuid.uuid4().hex}.json"
        _new_json(target, report)
        report["saved_to"] = str(target)
    return report


def create_profile(workspace, *, name="bounded-local-application", rooms=2, viewers=4,
                   duration_s=60, chat_per_user_minute=2, polls_per_room=1,
                   gifts_per_user=1, switches_per_user=1, restarts_per_room=1):
    """產生有界計畫，不連網，也不是 WebRTC 媒體負載測試。"""
    root = _safe_root(workspace)
    if len(_records(root, "profiles")) >= MAX_RECORDS:
        raise ValueError("profile 數量已達上限")
    rooms = integer(rooms, "rooms", 1, 4)
    viewers = integer(viewers, "viewers", rooms, 24)
    duration_s = integer(duration_s, "duration_s", 30, 3600)
    chat = integer(chat_per_user_minute, "chat_per_user_minute", 0, 6)
    polls = integer(polls_per_room, "polls_per_room", 0, 4)
    gifts = integer(gifts_per_user, "gifts_per_user", 0, 5)
    switches = integer(switches_per_user, "switches_per_user", 0, 10)
    restarts = integer(restarts_per_room, "restarts_per_room", 0, 2)
    if rooms == 1 and switches:
        raise ValueError("單房間 profile 不可設定跨房間切換")
    # 這是個別 workload 的預算；不是可直接照順序送出的 executable event script。
    chat_count = math.floor(duration_s * chat / 60) * viewers
    counts = {"viewer_join": viewers, "viewer_leave": viewers,
              "chat_send": chat_count, "poll_create": rooms * polls,
              "poll_vote": viewers * polls, "gift_send": viewers * gifts,
              "channel_switch": viewers * switches,
              "host_stop": rooms * restarts, "host_restart": rooms * restarts}
    total = sum(counts.values())
    if total > MAX_EVENTS:
        raise ValueError(f"事件預算 {total} 超過 {MAX_EVENTS}，請減少時間或負載")
    data = {"id": uuid.uuid4().hex, "kind": "bounded-application-simulated-profile",
            "name": text(name, "name"), "created_at": utc_now(), "execution_status": "NOT_RUN",
            "network_requests_sent": 0, "media_streams": 0, "executable": False,
            "scope": "application-simulated; no real WebRTC media throughput claim",
            "limits": {"rooms": rooms, "viewers": viewers, "duration_s": duration_s,
                       "maximum_events": total, "hard_event_limit": MAX_EVENTS,
                       "per_user_chat_per_minute": chat, "polls_per_room": polls,
                       "gifts_per_user": gifts, "switches_per_user": switches,
                       "restarts_per_room": restarts, "maximum_in_flight_per_actor": 1,
                       "gift_points_per_actor_budget": gifts * 10,
                       "planned_gift_code": "rose", "catalog_price_at_review": 10,
                       "required_initial_points_per_actor": 1000},
            "actor_assignment": [{"actor": f"viewer-{index + 1}", "initial_room": f"room-{index % rooms + 1}"}
                                 for index in range(viewers)],
            "event_budget": counts,
            "phases": ["isolated fresh SQLite and normal login; snapshot baseline",
                       "join then bounded chat/poll/gift workloads separately, using current room binding",
                       "switch with acknowledged leave/cleanup and destination join; reject stale events",
                       "stop/restart one host, assert other rooms unchanged; rejoin only that room",
                       "disconnect all owned clients; compare database invariants and resource baseline"],
            "runner_requirements": ["future runner must enforce total duration and all operation budgets",
                                    "only marked fresh TEMP SQLite; no remote or production database",
                                    "preserve existing authentication, ownership, CSRF and rate limits",
                                    "read live server gift catalog before running; abort if planned rose price differs from 10 points",
                                    "never forge media success; no offer/ICE secret logging",
                                    "re-read active room after every switch; give polls and gifts unique IDs",
                                    "stop only clients/service created by the current run"],
            "stop_conditions": ["deadline reached", "event budget reached", "any cross-room delivery",
                                "unexpected authentication/authorization bypass", "SQLite integrity or foreign key error",
                                "deadlock, unhandled exception or failed cleanup", "unexpected rate-limit rejection"],
            "required_metrics": ["accepted/rejected operations and reasons", "application ACK p50/p95/max (not media latency)",
                                 "room/client/peer/task/timer counts before and after cleanup", "CPU/RSS measured externally if available",
                                 "gift point conservation and unique poll votes", "elapsed time and stop reason"],
            "results": None}
    _new_json(root / "profiles" / f"{data['id']}.json", data)
    return data


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    commands = result.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init", help="只建立新的離線測量目錄")
    init.add_argument("--parent")
    session = commands.add_parser("session", help="建立一種網路/裝置/影音測量情境")
    session.add_argument("--workspace", required=True)
    for name in ("name", "host-network", "viewer-network", "host-device", "viewer-device",
                 "host-browser", "viewer-browser", "conditions", "recorded-at", "observer"):
        session.add_argument("--" + name, required=True)
    session.add_argument("--media", required=True, choices=MEDIA)
    session.add_argument("--method", required=True, choices=METHODS)
    session.add_argument("--connection", required=True, choices=CONNECTIONS)
    session.add_argument("--clock-method")
    session.add_argument("--clock-uncertainty-ms", type=float)
    session.add_argument("--recording-fps", type=float)
    session.add_argument("--audio-sample-rate", type=int)
    session.add_argument("--quality", default="未記錄")
    session.add_argument("--source-commit", default="未記錄")
    sample = commands.add_parser("sample", help="輸入實際觀察所得的樣本；不自動測量")
    sample.add_argument("--workspace", required=True)
    for name in ("session-id", "event-id", "recorded-at", "observer"):
        sample.add_argument("--" + name, required=True)
    sample.add_argument("--delay-ms", required=True, type=float)
    sample.add_argument("--uncertainty-ms", required=True, type=float)
    sample.add_argument("--evidence")
    sample.add_argument("--note", default="人工測量")
    sample.add_argument("--attest", dest="attested", action="store_true")
    summary = commands.add_parser("summary", help="影音及情境分組；不判定是否達成延遲目標")
    summary.add_argument("--workspace", required=True)
    summary.add_argument("--save", action="store_true")
    profile = commands.add_parser("profile", help="產生有上限的應用層模擬計畫，不發送請求")
    profile.add_argument("--workspace", required=True)
    profile.add_argument("--name", default="bounded-local-application")
    for name, default in (("rooms", 2), ("viewers", 4), ("duration-s", 60),
                          ("chat-per-user-minute", 2), ("polls-per-room", 1),
                          ("gifts-per-user", 1), ("switches-per-user", 1), ("restarts-per-room", 1)):
        profile.add_argument("--" + name, type=int, default=default)
    return result


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = vars(parser().parse_args(argv))
    command = args.pop("command")
    try:
        actions = {"init": create_workspace, "session": add_session, "sample": add_sample,
                   "summary": summarize, "profile": create_profile}
        answer = actions[command](**args)
        print(json.dumps(answer, ensure_ascii=False, allow_nan=False))
        return 0
    except (ValueError, OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(json.dumps({"status": "ERROR", "error": str(error)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
