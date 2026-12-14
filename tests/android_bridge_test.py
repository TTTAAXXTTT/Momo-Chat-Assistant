from pathlib import Path
from types import SimpleNamespace
import sys
import unittest
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "mobile"))
sys.dont_write_bytecode = True
from android_bridge import operate, BridgeError


PACKAGE = "com.example.browser"
CONTACT = "聊然验收 · 河边鱼友"
PAGE = "http://127.0.0.1:18181/fixed-fixture/"
PROFILE = {
    "package": PACKAGE,
    "activity": ".Viewer",
    "deepLink": PAGE,
    "threadIdentity": "local-thread-a",
    "selectors": {
        "location": "url-bar",
        "contactTitle": "chat-title",
        "threadIdentity": "thread-id",
        "inbound": {"className": "android.widget.TextView", "valueFrom": "description", "labelPrefix": "入："},
        "inboundId": "inbound-id",
        "outgoing": "outgoing",
        "outgoingId": "outgoing-id",
        "outgoingCount": "counter",
        "lastRole": "last-role",
        "draft": "input",
        "send": {"resourceId": "send", "text": "发送"},
    },
}


class Device:
    def __init__(self):
        self.package = PACKAGE
        self.thread = "local-thread-a"
        self.title = CONTACT
        self.location = PAGE
        self.last_role = "peer"
        self.inbound = {"id": "current-1", "body": "周六想看看白鹭"}
        self.outgoing = []
        self.draft = ""
        self.send_attempts = 0
        self.launches = 0
        self.failure = ""
        self.change_after_fill = False
        self.adb_device = self

    def app_current(self):
        return {"package": self.package}

    def dump_hierarchy(self, **_kwargs):
        root = ElementTree.Element("hierarchy")

        def node(resource_id, value="", **attrs):
            attributes = {
                "package": self.package, "resource-id": resource_id, "text": value,
                "class": "android.widget.TextView", "enabled": "true",
            }
            ElementTree.SubElement(root, "node", attributes | attrs)

        node("url-bar", self.location)
        node("chat-title", self.title)
        node("thread-id", self.thread)
        node("inbound-id", self.inbound["id"])
        node("inbound-body", **{"content-desc": f"入：{self.inbound['body']}"})
        for entry in self.outgoing:
            node("outgoing-id", entry["id"])
            node("outgoing", entry["body"])
        node("counter", str(len(self.outgoing)))
        node("last-role", self.last_role)
        node("input", self.draft, **{"class": "android.widget.EditText"})
        node("send", "发送", clickable="true", bounds="[20,30][40,50]")
        return ElementTree.tostring(root, encoding="unicode")

    def shell2(self, command, **_kwargs):
        if command[:2] == ["am", "start"]:
            self.launches += 1
            self.package = PACKAGE
            self.location = PAGE
        else:
            assert command == ["input", "tap", "30", "40"], command
            self.send_attempts += 1
            if self.failure == "lost-before-ack":
                raise TimeoutError()
            self.outgoing.append({"id": f"out-{len(self.outgoing) + 1}", "body": self.draft})
            self.draft = ""
            self.last_role = "self"
            if self.failure == "lost-after-send":
                raise TimeoutError()
        return SimpleNamespace(returncode=0)

    def __call__(self, **kwargs):
        assert kwargs == {"packageName": PACKAGE, "resourceId": "input", "className": "android.widget.EditText"}

        def set_text(text, timeout):
            assert timeout == 2
            self.draft = text
            if self.change_after_fill:
                self.inbound["id"] = "new-2"

        return SimpleNamespace(count=1, set_text=set_text)


class AndroidBridgeTest(unittest.TestCase):
    def setUp(self):
        self.device = Device()

    def call(self, op, **extras):
        request = {"op": op, "profile": PROFILE, "device": "emulator-5554", "expectedContact": CONTACT} | extras
        return operate(request, connect=lambda device: self.device)

    def send(self, **extras):
        return self.call("send", **({"messageId": "current-1", "draft": "周六下午去看看？", "outgoingCount": 0} | extras))

    def test_inspect_returns_visible_roles_and_ids(self):
        inspected = self.call("inspect")
        self.assertEqual(inspected["inbound"], [{"id": "current-1", "body": "周六想看看白鹭"}])
        self.assertEqual(inspected["outgoing"], [])
        self.assertEqual(inspected["lastRole"], "peer")
        self.assertEqual(inspected["lastInboundId"], "current-1")
        self.assertEqual(inspected["outgoingCount"], 0)

    def test_keeps_current_app_unless_open_is_explicitly_authorized(self):
        self.device.package = "com.example.other"
        with self.assertRaises(BridgeError) as paused:
            self.call("inspect")
        self.assertEqual(paused.exception.code, "package_mismatch")
        self.assertEqual(self.device.launches, 0)
        self.assertEqual(self.call("inspect", open=True)["contact"], CONTACT)
        self.assertEqual(self.device.launches, 1)

    def test_native_loopback_opens_only_the_authorized_fixed_activity(self):
        token = "0123456789abcdef" * 2
        profile = {
            "package": "work.liaoran.fixture", "activity": ".MainActivity",
            "loopback": {"port": 24891, "session": token}, "threadIdentity": token,
            "selectors": {name: selector for name, selector in PROFILE["selectors"].items() if name != "location"},
        }
        calls = []

        def open_fixture(args, **_kwargs):
            calls.append(args)
            self.device.package = "work.liaoran.fixture"
            self.device.thread = token
            return SimpleNamespace(returncode=0)

        self.device.shell2 = open_fixture
        self.assertEqual(self.call("inspect", profile=profile, open=True)["contact"], CONTACT)
        self.assertEqual(calls, [[
            "am", "start", "-n", "work.liaoran.fixture/.MainActivity",
            "--ei", "port", "24891", "--es", "session", token,
        ]])

    def test_send_confirms_new_outgoing_exactly_once(self):
        result = self.send()
        self.assertEqual(result, {"id": "out-1", "body": "周六下午去看看？"})
        self.assertEqual(self.device.outgoing, [result])
        self.assertEqual(self.device.send_attempts, 1)
        with self.assertRaises(BridgeError) as result:
            self.send(outgoingCount=1)
        self.assertEqual(result.exception.code, "inbound_changed")
        self.assertEqual(self.device.send_attempts, 1)

    def test_thread_and_url_are_checked_before_filling(self):
        for attribute, value in (("thread", "local-thread-b"), ("location", PAGE + "different/"), ("title", "另一位")):
            with self.subTest(attribute=attribute):
                self.device = Device()
                setattr(self.device, attribute, value)
                with self.assertRaises(BridgeError) as error:
                    self.send()
                self.assertEqual(error.exception.code, "contact_mismatch")
                self.assertEqual(self.device.draft, "")
                self.assertEqual(self.device.send_attempts, 0)

    def test_changed_inputs_are_rejected_before_click(self):
        with self.assertRaises(BridgeError) as inbox:
            self.send(messageId="older")
        self.assertEqual(inbox.exception.code, "inbound_changed")
        with self.assertRaises(BridgeError) as count:
            self.send(outgoingCount=1)
        self.assertEqual(count.exception.code, "outgoing_changed")
        self.device.draft = "自己没发的草稿"
        with self.assertRaises(BridgeError) as draft:
            self.send()
        self.assertEqual(draft.exception.code, "draft_changed")
        self.assertEqual(self.device.draft, "自己没发的草稿")
        self.assertEqual(self.device.send_attempts, 0)

    def test_thread_rechecked_after_fill(self):
        self.device.change_after_fill = True
        with self.assertRaises(BridgeError) as result:
            self.send()
        self.assertEqual(result.exception.code, "inbound_changed")
        self.assertEqual(self.device.send_attempts, 0)

    def test_transport_failure_after_tap_is_uncertain_and_never_retried(self):
        self.device.failure = "lost-after-send"
        with self.assertRaises(BridgeError) as result:
            self.send()
        self.assertEqual(result.exception.code, "send_uncertain")
        self.assertTrue(result.exception.uncertain)
        self.assertEqual(self.device.send_attempts, 1)
        self.assertEqual(len(self.device.outgoing), 1)

    def test_rejects_invalid_profile_or_device_without_connecting(self):
        for key, value, code in (
            ("device", "emulator-5554; whoami", "invalid_device"),
            ("profile", PROFILE | {"deepLink": "https://public.example/fixed-fixture/"}, "invalid_profile"),
        ):
            request = {"op": "inspect", "profile": PROFILE, "device": "emulator-5554", "expectedContact": CONTACT} | {key: value}
            with self.assertRaises(BridgeError) as result:
                operate(request, connect=lambda _: self.fail("profile or serial should be validated before connecting"))
            self.assertEqual(result.exception.code, code)


if __name__ == "__main__":
    unittest.main()
