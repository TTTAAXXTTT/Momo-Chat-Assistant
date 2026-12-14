from pathlib import Path
from http.client import RemoteDisconnected
from hashlib import sha256
import sys
from types import SimpleNamespace
import unittest
from xml.etree import ElementTree

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "mobile"))
from android_bridge import BridgeError
from momo_bridge import CHAT, EDITOR, INBOX, Momo, PACKAGE, PREFIX, SEND, digest, directory_entry, single


def node(parent, name, **attributes):
    return ElementTree.SubElement(parent, "node", {"resource-id": PREFIX + name, "package": PACKAGE, **attributes})


class Device:
    def __init__(self):
        self.adb_device = self
        self.title = "已登记测试会话"
        self.draft = ""
        self.tap_count = 0
        self.rows = [("peer", "今天看到一只白鹭。")]
        self.count = 1
        self.drop_after_tap = False
        self.hide_send = False

    def __call__(self, **selector):
        return self

    def set_text(self, text, timeout):
        self.draft = text

    def get_text(self, timeout):
        return self.draft

    def app_current(self):
        return {"package": PACKAGE, "activity": CHAT, "pid": 12}

    def screenshot(self, error_ok):
        return Image.new("RGB", (700, 500), "white")

    def shell2(self, command, timeout):
        if command[0] == "sh":
            app = self.app_current()
            return SimpleNamespace(returncode=0, output=
                f"mCurrentFocus=Window{{1 u0 {app['package']}/{app['activity']}}}\nMOMO_PID={app['pid']}\n")
        self.tap_count += 1
        if self.drop_after_tap:
            raise OSError("USB disconnected")
        self.rows.append(("self", self.draft))
        self.draft = ""
        return SimpleNamespace(returncode=0)

    def dump_hierarchy(self, compressed):
        hierarchy = ElementTree.Element("hierarchy")
        root = node(hierarchy, "root_view")
        node(root, "chat_user_name", text=self.title)
        node(root, EDITOR, text=self.draft or "请输入消息...", enabled="true", **{"class":"android.widget.EditText"})
        if self.draft and not self.hide_send:
            node(root, SEND, text="发送", enabled="true", clickable="true", bounds="[600,420][680,480]")
        messages = node(root, "message_chat_recycler_view")
        for i, (role, body) in enumerate(self.rows):
            row = node(messages, "message_root")
            side = "right" if role == "peer" else "left"
            container = node(row, "message_layout_" + side + "container")
            if body is None:
                container.set("bounds", f"[20,{30+i*60}][210,{70+i*60}]")
            else:
                node(container, "message_tv_layouttextview", text=body, bounds=f"[20,{30+i*60}][210,{70+i*60}]")
        return ElementTree.tostring(hierarchy, encoding="unicode")


class MomoBridgeTests(unittest.TestCase):
    def setUp(self):
        self.device = Device()
        self.adapter = Momo(self.device)
        self.before = self.adapter.snapshot(self.device.title)

    def test_send_taps_once_and_returns_new_self_message(self):
        receipt = self.adapter.send(self.device.title, self.before["guard"], "拍到这一张挺难得。")
        self.assertEqual(receipt["latest"]["role"], "self")
        self.assertEqual(receipt["latest"]["body"], "拍到这一张挺难得。")
        self.assertEqual(self.device.tap_count, 1)
        self.assertFalse(self.device.draft)

    def test_late_message_prevents_stale_reply(self):
        self.device.rows.append(("peer", "刚刚那只又飞回来了。"))
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, self.before["guard"], "拍到这一张挺难得。")
        self.assertEqual(error.exception.code, "inbound_changed")
        self.assertFalse(self.device.draft)
        self.assertFalse(self.device.tap_count)

    def test_media_can_anchor_a_verified_incoming_without_exposing_image_to_model(self):
        self.device.rows = [("peer", None)]
        media = self.adapter.snapshot(self.device.title)
        latest = self.adapter.public(media)["latest"]
        self.assertEqual(latest["role"], "peer")
        self.assertEqual(latest["body"], "")
        self.assertTrue(latest["verified"])
        self.assertIsNone(latest["png"])
        self.assertTrue(media["anchors"])
        self.device.screenshot = lambda error_ok: Image.new("RGB", (700, 500), "blue")
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, media["guard"], "这条内容后来变了。")
        self.assertEqual(error.exception.code, "inbound_changed")
        self.assertEqual(self.device.tap_count, 0)

    def test_wrong_title_and_existing_draft_are_preserved(self):
        self.device.draft = "手机上原有的草稿。"
        with self.assertRaises(BridgeError) as error:
            self.adapter.send("另一个对象", self.before["guard"], "拍到这一张挺难得。")
        self.assertEqual(error.exception.code, "contact_mismatch")
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, self.before["guard"], "拍到这一张挺难得。")
        self.assertEqual(error.exception.code, "draft_present")
        self.assertEqual(self.device.draft, "手机上原有的草稿。")
        self.assertFalse(self.device.tap_count)

    def test_monitored_send_replaces_only_the_verified_draft_and_sends_the_new_text(self):
        old = "手机上原有的草稿。"
        self.device.draft = old
        marker = sha256(old.encode()).hexdigest()
        new = "这次拍到了白鹭。"
        result = self.adapter.send(self.device.title, self.before["guard"], new,
                                   protect=lambda *args: None, expected_draft=marker)
        self.assertEqual(result["latest"]["body"], new)
        self.assertEqual(self.device.rows[-1], ("self", new))
        self.assertEqual(self.device.tap_count, 1)
        self.assertFalse(self.device.draft)

    def test_changed_draft_is_rechecked_without_tapping_send(self):
        self.device.draft = "刚输入的新草稿"
        expected = sha256("前一个草稿".encode()).hexdigest()
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, self.before["guard"], "要发的回复", expected_draft=expected)
        self.assertEqual(error.exception.code, "draft_changed")
        self.assertEqual(self.device.draft, "刚输入的新草稿")
        self.assertEqual(self.device.tap_count, 0)

    def test_failed_send_control_restores_original_draft_before_any_tap(self):
        old = "原草稿"
        self.device.draft = old
        self.device.hide_send = True
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, self.before["guard"], "新回复",
                              protect=lambda *args: None, expected_draft=sha256(old.encode()).hexdigest())
        self.assertEqual(error.exception.code, "send_control_missing")
        self.assertEqual(self.device.draft, old)
        self.assertEqual(self.device.tap_count, 0)

    def test_loss_during_click_is_uncertain_and_never_replayed(self):
        self.device.drop_after_tap = True
        with self.assertRaises(BridgeError) as error:
            self.adapter.send(self.device.title, self.before["guard"], "拍到这一张挺难得。")
        self.assertTrue(error.exception.uncertain)
        self.assertEqual(self.device.tap_count, 1)

    def test_read_recovers_when_previous_automation_process_is_closing(self):
        read = self.device.dump_hierarchy
        recoveries = []

        def transient(compressed):
            if not recoveries:
                raise RemoteDisconnected()
            return read(compressed)

        self.device.dump_hierarchy = transient
        self.device.start_uiautomator = lambda: recoveries.append(True)
        snapshot = self.adapter.snapshot(self.device.title)
        self.assertEqual(snapshot["guard"], self.before["guard"])
        self.assertEqual(recoveries, [True])
        self.assertEqual(self.device.tap_count, 0)

    def test_watched_conversation_exposes_both_sides_of_verified_visible_history(self):
        self.device.rows = [("self", "上次你说想看白鹭。"), ("peer", "我现在把照片找出来了。")]
        view = self.adapter.snapshot(self.device.title)
        node(view["tree"], "chat_toolbar_avatar")
        self.adapter.open_directory_chat = lambda *args, **kwargs: (view, "我现在把照片找出来了。")
        response = self.adapter.watched(self.device.title,"verified")
        self.assertEqual([(item["role"],item["body"]) for item in response["history"]], self.device.rows)
        self.assertEqual(response["latest"]["event"],response["history"][-1]["event"])

    def test_foreground_still_rejects_process_change_during_hierarchy_dump(self):
        current = self.device.app_current
        read = self.device.dump_hierarchy

        def switched(compressed):
            self.device.app_current = lambda: {**current(), "pid": 42}
            return read(compressed)

        self.device.dump_hierarchy = switched
        with self.assertRaises(BridgeError) as error:
            self.adapter.snapshot(self.device.title)
        self.assertEqual(error.exception.code, "screen_mismatch")
        self.assertEqual(self.device.tap_count, 0)


class InboxDevice(Device):
    def __init__(self, pages):
        super().__init__()
        self.pages = pages
        self.page = 0
        self.scroll = self

    def app_current(self):
        return {"package": PACKAGE, "activity": INBOX, "pid": 12}

    def toBeginning(self, max_swipes, steps):
        self.page = 0
        return True

    def forward(self, steps):
        if self.page + 1 >= len(self.pages):
            return False
        self.page += 1
        return True

    def dump_hierarchy(self, compressed):
        root = ElementTree.Element("hierarchy")
        node(root, "tab_item_tv_label", text="消息", selected="true")
        listing = node(root, "recyclerview")
        for name, text, unread in self.pages[self.page]:
            row = node(listing, "item_layout")
            node(row, "chatlist_item_tv_name", text=name)
            node(row, "chatlist_item_tv_content", text=text)
            if unread:
                node(row, "chatlist_item_tv_status_new", text="1")
        return ElementTree.tostring(root, encoding="unicode")


class MomoInboxTests(unittest.TestCase):
    def test_monitors_two_whitelisted_contacts_across_pages(self):
        device = InboxDevice([
            [("乙", "0.01km·乙先发的新消息", True), ("未登记", "另一条未读消息", True)],
            [("丙", "0.4km·丙刚发的测试消息", True)],
        ])
        result = Momo(device).scan(["乙", "丙"], None, None)
        self.assertEqual(result["sessions"], [
            {"alias": "乙", "unread": True, "preview": digest("乙先发的新消息")},
            {"alias": "丙", "unread": True, "preview": digest("丙刚发的测试消息")},
        ])
        self.assertEqual(device.tap_count, 0)

    def test_duplicate_nicknames_are_blocked_before_switching(self):
        device = InboxDevice([[("乙", "第一条", True), ("乙", "另一条", True)]])
        with self.assertRaises(BridgeError) as error:
            Momo(device).scan(["乙"], None, None)
        self.assertEqual(error.exception.code, "contact_mismatch")
        self.assertEqual(device.tap_count, 0)

    def test_directory_visits_all_pages_and_keeps_one_copy_of_boundary_rows(self):
        device = InboxDevice([
            [("乙", "第一条", True), ("丙", "第二条", False)],
            [("丙", "第二条", False), ("丁", "第三条", False)],
            [("丁", "第三条", False), ("戊", "第四条", False)],
        ])
        adapter = Momo(device)
        adapter.preflight = lambda: None
        catalog = adapter.directory(None, None)
        self.assertTrue(catalog["complete"])
        self.assertEqual([item["alias"] for item in catalog["items"]], ["乙", "丙", "丁", "戊"])
        self.assertEqual(device.tap_count, 0)

    def test_row_fingerprint_is_stable_when_the_relative_time_ticks(self):
        device = InboxDevice([[('乙', '原消息', True)]])
        adapter = Momo(device)
        adapter.preflight = lambda: None
        before = ElementTree.fromstring(device.dump_hierarchy(False)).find(f'.//node[@resource-id="{PREFIX}item_layout"]')
        node(before, 'chatlist_item_tv_timestamp', text='刚刚')
        first = directory_entry(before)
        single(before, 'chatlist_item_tv_timestamp').set('text','1分钟前')
        update = directory_entry(before)
        self.assertNotEqual(first['time'], update['time'])
        self.assertEqual(first['id'], update['id'])

    def test_open_revalidates_the_visible_row_before_tapping(self):
        device = InboxDevice([[('乙', '最新消息', False)]])
        adapter = Momo(device)
        with self.assertRaises(BridgeError) as outdated:
            adapter.open_row('乙', digest(['乙','先前的消息']))
        self.assertEqual(outdated.exception.code, 'contact_mismatch')
        with self.assertRaises(BridgeError) as cleared:
            adapter.open_row('乙', digest(['乙','最新消息']), require_unread=True)
        self.assertEqual(cleared.exception.code, 'unread_changed')
        self.assertEqual(device.tap_count, 0)


if __name__ == "__main__":
    unittest.main()
