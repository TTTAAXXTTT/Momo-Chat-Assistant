"""Operate a verified Android chat UI through a connected OpenATX device."""

from contextlib import redirect_stdout
from dataclasses import dataclass
import json
import os
import re
import sys
import time
from urllib.parse import urlsplit
from xml.etree import ElementTree


class BridgeError(Exception):
    def __init__(self, code, message, *, uncertain=False):
        super().__init__(message)
        self.code = code
        self.uncertain = uncertain


def fail(code, message):
    raise BridgeError(code, message)


_SERIAL = re.compile(r"[A-Za-z0-9_.:\-\[\]%]{1,128}\Z")
_PACKAGE = re.compile(r"[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+\Z")
_ACTIVITY = re.compile(r"\.?[A-Za-z][A-Za-z0-9_.$]{0,199}\Z")
_BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
_ID = re.compile(r"[^\s\x00-\x1f\x7f]{1,180}\Z")
_MATCHERS = {
    "resourceId": "resource-id",
    "text": "text",
    "description": "content-desc",
    "className": "class",
}
_FIELDS = {
    "contactTitle", "threadIdentity", "location", "openContact", "inbound", "inboundId",
    "outgoing", "outgoingId", "outgoingCount", "lastRole", "draft", "send",
}


@dataclass(frozen=True)
class Selector:
    values: dict
    source: str
    prefix: str

    @classmethod
    def parse(cls, raw):
        if isinstance(raw, str):
            raw = {"resourceId": raw}
        if not isinstance(raw, dict) or raw.keys() - (_MATCHERS.keys() | {"valueFrom", "labelPrefix"}):
            fail("invalid_profile", "安卓界面选择器无效")
        values = {}
        for name, attr in _MATCHERS.items():
            if name in raw:
                value = raw[name]
                if not isinstance(value, str) or not value or len(value) > 300 or "\x00" in value:
                    fail("invalid_profile", "安卓界面选择器无效")
                values[attr] = value
        source = raw.get("valueFrom", "text")
        if source not in ("text", "description"):
            fail("invalid_profile", "安卓界面选择器的内容来源无效")
        source = "content-desc" if source == "description" else "text"
        prefix = raw.get("labelPrefix", "")
        if (not source or not isinstance(prefix, str) or len(prefix) > 100
                or "\x00" in prefix or not (values or prefix)):
            fail("invalid_profile", "安卓界面选择器无效")
        return cls(values, source, prefix)

    def matches(self, node):
        return all(node.get(name) == value for name, value in self.values.items()) and (
            not self.prefix or node.get(self.source, "").startswith(self.prefix)
        )

    def value(self, node):
        return node.get(self.source, "")[len(self.prefix):]


def local_url(value):
    address = urlsplit(value)
    if (address.scheme != "http" or address.hostname != "127.0.0.1" or not address.port
            or address.netloc != f"127.0.0.1:{address.port}" or address.query or address.fragment
            or not re.fullmatch(r"/[A-Za-z0-9_~./-]{1,180}", address.path)
            or any(part in (".", "..") for part in address.path.split("/"))):
        raise ValueError("invalid local fixture URL")
    return address


@dataclass(frozen=True)
class Profile:
    package: str
    activity: str
    deep_link: str
    loopback: tuple | None
    thread_identity: str
    selectors: dict

    @classmethod
    def parse(cls, raw):
        if not isinstance(raw, dict):
            fail("invalid_profile", "缺少已验证的安卓界面配置")
        package = raw.get("package")
        activity = raw.get("activity", "")
        deep_link = raw.get("deepLink", "")
        loopback = raw.get("loopback")
        thread_identity = raw.get("threadIdentity", "")
        fields = raw.get("selectors")
        if not isinstance(package, str) or not _PACKAGE.fullmatch(package):
            fail("invalid_profile", "安卓应用包名无效")
        if not isinstance(activity, str) or (activity and not _ACTIVITY.fullmatch(activity)):
            fail("invalid_profile", "安卓应用入口无效")
        if not isinstance(fields, dict) or fields.keys() - _FIELDS:
            fail("invalid_profile", "安卓界面配置无效")
        if not {"contactTitle", "inbound", "inboundId", "outgoing", "outgoingId", "outgoingCount", "draft", "send"}.issubset(fields):
            fail("invalid_profile", "安卓界面缺少可核对的会话、消息或发送控件")
        if not isinstance(thread_identity, str) or len(thread_identity) > 200 or "\x00" in thread_identity:
            fail("invalid_profile", "安卓会话识别标记无效")
        if bool(thread_identity) != ("threadIdentity" in fields):
            fail("invalid_profile", "安卓会话识别标记配置不完整")
        if not isinstance(deep_link, str):
            fail("invalid_profile", "安卓测试页面地址无效")
        if deep_link:
            try:
                local_url(deep_link)
            except ValueError:
                fail("invalid_profile", "安卓测试页面地址无效")
            if "location" not in fields or not thread_identity:
                fail("invalid_profile", "测试页面需要可核对的地址和会话标记")
        if loopback is not None:
            if (not isinstance(loopback, dict) or set(loopback) != {"port", "session"}
                    or package != "work.liaoran.fixture" or activity != ".MainActivity" or deep_link):
                fail("invalid_profile", "安卓回环测试入口无效")
            port, session = loopback["port"], loopback["session"]
            if (type(port) is not int or not 1024 <= port <= 65535 or not isinstance(session, str)
                    or not re.fullmatch(r"[0-9a-f]{32}", session) or session != thread_identity):
                fail("invalid_profile", "安卓回环测试会话无效")
            loopback = (port, session)
        return cls(package, activity, deep_link, loopback, thread_identity,
                   {name: Selector.parse(selector) for name, selector in fields.items()})


@dataclass
class Screen:
    nodes: list
    profile: Profile

    def matching(self, name):
        selector = self.profile.selectors.get(name)
        return [node for node in self.nodes if selector and selector.matches(node)]

    def unique(self, name, *, optional=False):
        rows = self.matching(name)
        if optional and not rows:
            return None
        if len(rows) != 1:
            fail("screen_mismatch", f"当前安卓界面无法唯一识别已授权元素（{name}）")
        return rows[0]

    def value(self, name, node):
        return self.profile.selectors[name].value(node)

    def messages(self, direction):
        bodies = self.matching(direction)
        ids = self.matching(direction + "Id")
        if len(bodies) != len(ids) or len(ids) > 100:
            fail("messages_unverified", "安卓消息和可核对的消息编号不一致")
        rows = []
        indexes = set()
        for bubble, marker in zip(bodies, ids):
            body = self.value(direction, bubble)
            identifier = self.value(direction + "Id", marker).strip()
            if not body.strip() or len(body) > 8000 or not _ID.fullmatch(identifier) or identifier in indexes:
                fail("messages_unverified", "安卓消息内容或编号无法可靠核对")
            indexes.add(identifier)
            rows.append({"id": identifier, "body": body})
        return rows

    def last_role(self, inbound, outgoing):
        if "lastRole" in self.profile.selectors:
            role = self.value("lastRole", self.unique("lastRole")).strip() or None
            available = {"peer": bool(inbound), "self": bool(outgoing), None: not (inbound or outgoing)}
            if not available.get(role):
                fail("messages_unverified", "安卓最新消息方向无法核对")
            return role
        visible = {id(node): "peer" for node in self.matching("inbound")}
        for node in self.matching("outgoing"):
            if id(node) in visible:
                fail("messages_unverified", "安卓接收和发出消息无法区分")
            visible[id(node)] = "self"
        return next((visible[id(node)] for node in reversed(self.nodes) if id(node) in visible), None)


def windows_nodes(xml, package):
    if not isinstance(xml, str) or len(xml) > 3_000_000:
        fail("screen_mismatch", "当前安卓界面无法读取")
    try:
        root = ElementTree.fromstring(xml)
    except ElementTree.ParseError:
        fail("screen_mismatch", "当前安卓界面无法读取")
    return [
        node.attrib
        for node in root.iter("node")
        if node.get("package") == package and node.get("visible-to-user", "true") != "false"
    ]


def bounds_center(node):
    bounds = _BOUNDS.fullmatch(node.get("bounds", ""))
    if not bounds:
        fail("element_unavailable", "已授权的控件目前无法点击")
    left, top, right, bottom = map(int, bounds.groups())
    if left >= right or top >= bottom:
        fail("element_unavailable", "已授权的控件目前无法点击")
    return (left + right) // 2, (top + bottom) // 2


class AndroidBridge:
    def __init__(self, device, profile, contact, *, wait=time.sleep):
        self.device = device
        self.profile = profile
        self.contact = contact
        self.wait = wait

    def package_is_current(self):
        return self.device.app_current().get("package") == self.profile.package

    def screen(self):
        if not self.package_is_current():
            fail("package_mismatch", "安卓前台已切换到其他应用")
        xml = self.device.dump_hierarchy(compressed=False)
        if not self.package_is_current():
            fail("package_mismatch", "读取期间安卓前台应用发生了变化")
        return Screen(windows_nodes(xml, self.profile.package), self.profile)

    def verify_thread(self, screen):
        title = screen.value("contactTitle", screen.unique("contactTitle"))
        if title != self.contact:
            fail("contact_mismatch", "安卓当前联系人与授权联系人不一致")
        if self.profile.thread_identity:
            marker = screen.value("threadIdentity", screen.unique("threadIdentity"))
            if marker != self.profile.thread_identity:
                fail("contact_mismatch", "安卓当前会话与已授权会话不一致")
        if self.profile.deep_link:
            location = screen.value("location", screen.unique("location"))
            expected = local_url(self.profile.deep_link)
            try:
                actual = local_url(location if location.startswith("http://") else "http://" + location)
            except ValueError:
                fail("contact_mismatch", "浏览器当前地址与已授权测试页面不一致")
            if actual != expected:
                fail("contact_mismatch", "浏览器当前地址与已授权测试页面不一致")

    def snapshot(self):
        screen = self.screen()
        self.verify_thread(screen)
        inbound = screen.messages("inbound")
        outgoing = screen.messages("outgoing")
        count_text = screen.value("outgoingCount", screen.unique("outgoingCount")).strip()
        if not re.fullmatch(r"[0-9]{1,12}", count_text):
            fail("messages_unverified", "无法核对安卓发出消息总数")
        outgoing_count = int(count_text)
        if outgoing_count < len(outgoing) or bool(outgoing_count) != bool(outgoing):
            fail("messages_unverified", "安卓发出消息记录未匹配")
        field = screen.unique("draft")
        return screen, {
            "contact": self.contact,
            "inbound": inbound,
            "outgoing": outgoing,
            "outgoingCount": outgoing_count,
            "lastRole": screen.last_role(inbound, outgoing),
            "lastInboundId": inbound[-1]["id"] if inbound else None,
            "draft": screen.value("draft", field),
        }

    def click_once(self, node):
        if node.get("clickable") != "true" or node.get("enabled") != "true":
            fail("element_unavailable", "已授权的控件目前无法点击")
        x, y = bounds_center(node)
        # A transport loss after issuing a send tap must not replay that tap.
        return self.device.adb_device.shell2(["input", "tap", str(x), str(y)], timeout=5)

    def open_chat(self):
        if self.profile.loopback:
            port, session = self.profile.loopback
            command = ["am", "start", "-n", "work.liaoran.fixture/.MainActivity",
                       "--ei", "port", str(port), "--es", "session", session]
            if self.device.adb_device.shell2(command, timeout=6).returncode != 0:
                fail("launch_failed", "无法打开已授权的安卓回环测试会话")
        elif self.profile.deep_link:
            command = ["am", "start", "-a", "android.intent.action.VIEW", "-d", self.profile.deep_link]
            if self.profile.activity:
                command.extend(["-n", f"{self.profile.package}/{self.profile.activity}"])
            else:
                command.extend(["-p", self.profile.package])
            started = self.device.adb_device.shell2(command, timeout=6)
            if started.returncode != 0:
                fail("launch_failed", "无法打开已授权的安卓测试页面")
        elif not self.package_is_current():
            self.device.app_start(self.profile.package, activity=self.profile.activity or None)

    def inspect(self, can_open):
        if not can_open:
            return self.snapshot()[1]
        try:
            return self.snapshot()[1]
        except BridgeError as error:
            if error.code not in ("package_mismatch", "contact_mismatch", "screen_mismatch"):
                raise
        self.open_chat()
        opened_contact = False
        for _ in range(8):
            try:
                screen = self.screen()
                try:
                    self.verify_thread(screen)
                except BridgeError:
                    row = screen.unique("openContact", optional=True)
                    if row is None or opened_contact or screen.value("openContact", row) != self.contact:
                        raise
                    opened_contact = True
                    self.click_once(row)
                else:
                    return self.snapshot()[1]
            except BridgeError as error:
                if error.code not in ("package_mismatch", "contact_mismatch", "screen_mismatch"):
                    raise
            self.wait(0.3)
        fail("chat_unverified", "未打开或未能核对已授权的安卓会话")

    def fill(self, node, text):
        if node.get("class") != "android.widget.EditText" or node.get("enabled") != "true":
            fail("draft_unverified", "安卓输入框暂时不可核对")
        if node.get("resource-id"):
            identity = {"resourceId": node["resource-id"]}
        elif node.get("content-desc"):
            identity = {"description": node["content-desc"]}
        else:
            fail("draft_unverified", "安卓输入框缺少可唯一定位的标记")
        target = self.device(packageName=self.profile.package, className=node["class"], **identity)
        if target.count != 1:
            fail("draft_unverified", "当前安卓界面存在多个输入框")
        target.set_text(text, timeout=2)

    @staticmethod
    def verify_unchanged(snapshot, message_id, outgoing_count, draft):
        if snapshot["lastInboundId"] != message_id or snapshot["lastRole"] != "peer":
            fail("inbound_changed", "安卓最新来信已变化，请重新读取会话")
        if snapshot["outgoingCount"] != outgoing_count:
            fail("outgoing_changed", "安卓发出记录已变化，请重新读取会话")
        if snapshot["draft"] != draft:
            fail("draft_changed", "安卓输入框与确认时的草稿不一致")

    def send(self, message_id, draft, outgoing_count, pending_draft):
        screen, before = self.snapshot()
        self.verify_unchanged(before, message_id, outgoing_count, pending_draft)
        if pending_draft and pending_draft != draft:
            fail("draft_present", "安卓输入框已有另一条草稿，请在会话中处理")
        if pending_draft != draft:
            self.fill(screen.unique("draft"), draft)
        screen, verified = self.snapshot()
        self.verify_unchanged(verified, message_id, outgoing_count, draft)
        send = screen.unique("send")
        if send.get("enabled") != "true" or send.get("clickable") != "true":
            fail("element_unavailable", "安卓发送按钮目前无法点击")
        bounds_center(send)
        try:
            outcome = self.click_once(send)
            if outcome.returncode != 0:
                raise RuntimeError("tap not acknowledged")
            for _ in range(8):
                _, after = self.snapshot()
                newest = after["outgoing"][-1] if after["outgoing"] else None
                if after["outgoingCount"] > outgoing_count:
                    if (after["outgoingCount"] == outgoing_count + 1 and newest
                            and newest["body"] == draft and not after["draft"]
                            and newest["id"] not in {entry["id"] for entry in before["outgoing"]}):
                        return newest
                    break
                self.wait(0.35)
        except Exception:
            # The click may have reached the app even if its result or UI was lost.
            pass
        raise BridgeError(
            "send_uncertain", "发送操作已发起，暂时无法确认结果；请在安卓会话查看发出记录。",
            uncertain=True,
        )


def connect_attached(serial, connections=None):
    try:
        import adbutils
        import uiautomator2
    except ImportError:
        fail("dependency_missing", "当前 Python 环境缺少 OpenATX uiautomator2")
    adb = adbutils.AdbClient(host="127.0.0.1", port=5037, socket_timeout=6)
    connected = [entry for entry in adb.list(extended=True) if entry.serial == serial and entry.state == "device"]
    if len(connected) != 1:
        if connections is not None:
            connections.pop(serial, None)
        fail("device_not_authorized", "找不到已连接并通过 ADB 授权的安卓设备")
    transport_id = connected[0].transport_id
    cached = connections.get(serial) if connections is not None else None
    if transport_id and cached is not None and cached[0] == transport_id:
        return cached[1]
    device = uiautomator2.connect(adb.device(transport_id=transport_id) if transport_id else adb.device(serial=serial))
    if connections is not None and transport_id:
        connections[serial] = (transport_id, device)
    return device


def operate(payload, connect=connect_attached):
    if isinstance(payload, dict) and payload.get("op") == "momo":
        from momo_bridge import operate_momo

        return operate_momo(payload, connect)
    if not isinstance(payload, dict) or payload.get("op") not in ("inspect", "send"):
        fail("invalid_request", "安卓操作请求无效")
    serial = payload.get("device")
    contact = payload.get("expectedContact")
    if not isinstance(serial, str) or not _SERIAL.fullmatch(serial):
        fail("invalid_device", "安卓设备序列号无效")
    if (not isinstance(contact, str) or not contact.strip() or len(contact) > 200
            or any(ord(char) < 32 for char in contact)):
        fail("invalid_request", "缺少准确的安卓联系人名称")
    profile = Profile.parse(payload.get("profile"))
    if payload["op"] == "inspect":
        can_open = payload.get("open", False)
        if type(can_open) is not bool:
            fail("invalid_request", "安卓会话打开授权无效")
        return AndroidBridge(connect(serial), profile, contact).inspect(can_open)
    identifier = payload.get("messageId")
    draft = payload.get("draft")
    outgoing = payload.get("outgoingCount")
    pending = payload.get("pendingDraft", "")
    if (not isinstance(identifier, str) or not _ID.fullmatch(identifier)
            or not isinstance(draft, str) or not draft.strip() or len(draft) > 3500
            or any(ord(char) < 32 and char != "\n" for char in draft)
            or type(outgoing) is not int or outgoing < 0 or outgoing > 999_999_999_999
            or not isinstance(pending, str) or len(pending) > 3500):
        fail("invalid_request", "安卓发送请求缺少可核对的消息或草稿")
    return AndroidBridge(connect(serial), profile, contact).send(identifier, draft, outgoing, pending)


def respond(raw, connect=connect_attached):
    try:
        if len(raw) > 65536:
            fail("invalid_request", "安卓操作请求过长")
        with redirect_stdout(sys.stderr):
            return {"ok": True, **operate(json.loads(raw), connect)}
    except BridgeError as error:
        return {"ok": False, "error": {
            "code": error.code, "message": str(error), "uncertain": error.uncertain,
        }}
    except (ValueError, UnicodeError):
        return {"ok": False, "error": {
            "code": "invalid_request", "message": "安卓操作请求格式无效", "uncertain": False,
        }}
    except Exception:
        return {"ok": False, "error": {
            "code": "android_unavailable", "message": "安卓设备或界面暂时无法连接", "uncertain": False,
        }}


def write_response(result):
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def serve():
    connections = {}

    def connect(serial):
        return connect_attached(serial, connections)

    while request := sys.stdin.buffer.readline(65538):
        write_response(respond(request.removesuffix(b"\n"), connect))
        if len(request) == 65538:
            break


if __name__ == "__main__":
    # Embedded Python omits the script directory from its fixed search path.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    sys.modules["android_bridge"] = sys.modules[__name__]
    if sys.argv[1:] == ["--serve"]:
        serve()
    else:
        write_response(respond(sys.stdin.buffer.read(65537)))
