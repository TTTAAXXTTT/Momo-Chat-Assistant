from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "mobile"))
from android_bridge import BridgeError
from momo_bridge import CHAT, GREET, INBOX, Momo, PACKAGE, PREFIX
from momo_nearby import MomoNearby, PROFILE, assert_clear_point, popup_check


def node(parent, kind="FrameLayout", rid="", bounds="[0,0][720,1200]", **attrs):
    return ET.SubElement(parent, "node", {"package": PACKAGE, "class": "android.widget." + kind,
                                           "resource-id": PREFIX + rid if rid else "", "bounds": bounds,
                                           "enabled": "true", **attrs})


class NearbyDevice:
    def __init__(self):
        self.adb_device = self
        self.stage = INBOX
        self.transition_frames = {}
        self.name = "测试对象"
        self.events = []
        self.popup = None
        self.cover = False
        self.focus_overlay = False
        self.ignore_tab_center = False
        self.shifted = False
        self.first_status = "2km · 在线"
        self.avatar_ignored = False
        self.shift_after_avatar = False
        self.change_profile = False
        self.native = False
        self.tab = "home"
        self.popup_after_greeting = False
        self.announce_after_fill = False
        self.keyboard_on_open = False
        self.keyboard_on_fill = False
        self.greeting_hint = "礼貌地打个招呼..."
        self.keyboard_shown = False
        self.float_bounds = None
        self.float_frames = 0
        self.messages = []
        self.draft = ""
        self.count = 1
        self.scroll = self
        self.image = Image.new("RGB", (720, 1200), "white")
        draw = ImageDraw.Draw(self.image)
        for x in range(10, 300, 10):
            draw.rectangle((x, 110, x + 4, 740), fill="#384060")

    def __call__(self, **selectors):
        return self

    def toBeginning(self, max_swipes, steps):
        return True

    def set_text(self, text, timeout):
        self.events.append("fill")
        self.draft = text
        if self.keyboard_on_fill:
            self.keyboard_shown = True
        if self.announce_after_fill:
            self.popup = "com.android.permissioncontroller"

    def getprop(self, key):
        return ""

    def app_info(self, package):
        return SimpleNamespace(version_code=15294)

    def app_current(self):
        return {"package": PACKAGE, "activity": self.stage, "pid": 42}

    def screenshot(self, error_ok):
        return self.image

    def shell2(self, command, timeout):
        if command[0] == "sh":
            activity = "PopupWindow:1" if self.focus_overlay else PACKAGE + "/" + PACKAGE + self.stage
            return SimpleNamespace(returncode=0, output=f"mCurrentFocus=Window{{1 u0 {activity}}}\nMOMO_PID=42\n")
        if command[0] == "settings":
            return SimpleNamespace(returncode=0, output="com.test.keyboard/.Ime")
        gesture = command[1]
        if gesture == "keyevent" and self.keyboard_shown:
            self.keyboard_shown = False
            self.events.append("dismiss keyboard")
            return SimpleNamespace(returncode=0)
        if gesture == "swipe":
            self.events.append("refresh")
        elif self.stage == INBOX:
            if int(command[3]) >= 1090:
                if self.ignore_tab_center and int(command[3]) == 1145:
                    self.events.append("tab center ignored")
                    return SimpleNamespace(returncode=0)
                self.tab = "home" if int(command[2]) < 150 else "messages"
                self.events.append(self.tab)
            elif self.avatar_ignored and int(command[2]) < 110:
                self.events.append("avatar ignored")
                if self.shift_after_avatar:
                    self.shifted = True
            else:
                self.events.append("open profile")
                self.stage = PROFILE
        elif self.stage == PROFILE:
            if int(command[3]) < 100:
                self.stage = INBOX
                self.events.append("return from profile")
            elif self.native:
                self.events.append("open greeting")
                self.stage = GREET
                self.keyboard_shown = self.keyboard_on_open
                if self.popup_after_greeting:
                    self.popup = PACKAGE
            else:
                self.events.append("open chat")
                self.stage = CHAT
                self.keyboard_shown = self.keyboard_on_open
        elif self.stage == GREET and int(command[3]) < 100:
            self.stage = PROFILE
            self.events.append("close greeting")
        else:
            self.events.append("send")
            self.messages.append(("self", self.draft))
            self.draft = ""
        return SimpleNamespace(returncode=0)

    def card(self, listing, top, alias, promoted=False, live=False, status="2km · 在线", badge=None):
        box = f"[0,{top}][720,{top+140}]"
        row = node(listing, bounds=box, clickable="true")
        group = node(row, "ViewGroup", bounds=box)
        card = node(group, bounds=box)
        avatar = node(card, bounds=f"[12,{top+5}][110,{top+125}]", clickable="true")
        node(avatar, "ImageView", bounds=f"[20,{top+10}][100,{top+90}]")
        details = node(card, "ViewGroup", bounds=f"[125,{top+10}][690,{top+130}]")
        header = node(details, "ViewGroup", bounds=f"[125,{top+10}][690,{top+56}]")
        node(header, "TextView", bounds=f"[126,{top+14}][220,{top+52}]", text=alias)
        node(header, "TextView", bounds=f"[605,{top+14}][690,{top+52}]", text=status)
        node(details, "LinearLayout", bounds=f"[125,{top+59}][200,{top+76}]")
        if badge:
            node(header, "ImageView", badge, f"[460,{top+16}][520,{top+54}]", **{"content-desc":"正在直播"})
        extra = node(details, "ViewGroup", bounds=f"[125,{top+82}][690,{top+130}]")
        node(extra, "TextView", bounds=f"[125,{top+82}][400,{top+130}]", text="广告" if promoted else "喜欢拍照")
        if live:
            node(group, "ViewGroup", bounds=box)

    def dump_hierarchy(self, compressed):
        document = ET.Element("hierarchy")
        root = node(document)
        if self.stage == INBOX:
            bottom = node(root, rid="maintab_layout_nearby", bounds="[0,1090][150,1200]", clickable="true")
            node(bottom, "TextView", "tab_item_tv_label", "[20,1110][80,1150]", text="首页",
                 selected=str(self.tab == "home").lower())
            messages = node(root, rid="maintab_layout_chat", bounds="[160,1090][310,1200]", clickable="true")
            node(messages, "TextView", "tab_item_tv_label", "[200,1110][290,1150]", text="消息",
                 selected=str(self.tab == "messages").lower())
            home = node(root, rid="home_page_layout", bounds="[0,0][720,1070]")
            tabs = node(home, rid="tablayout_id", bounds="[0,0][720,95]")
            node(tabs, "TextView", "tab_title", "[120,10][200,90]", text="附近", selected="true")
            pager = node(home, rid="pagertabcontent", bounds="[0,95][720,1070]")
            container = node(pager, rid="view_root", bounds="[0,95][720,1070]")
            listing = node(container, "RecyclerView", bounds="[0,100][720,1070]", scrollable="true")
            self.card(listing, 120 if not self.shifted else 130, self.name, status=self.first_status)
            self.card(listing, 275, "广告卡片", promoted=True)
            self.card(listing, 430, "直播卡片", live=True)
            self.card(listing, 580, "测试城市状态", status="成都市 · 在线")
            self.card(listing, 735, "广告普通卡形状", status="0.02km · 在线")
            self.card(listing, 890, "直播普通卡形状", badge="nearbyLiveRoomBadge")
            if self.cover:
                node(root, rid="untitled_floating_view", bounds="[0,100][720,950]", clickable="true")
        elif self.stage == PROFILE:
            name = "不是所选对象" if self.change_profile else self.name
            node(root, "TextView", "personal_profile_name", "[20,400][160,450]", text=name)
            node(root, "TextView", "toolbar_title", "[20,0][160,65]", text=name)
            node(root, rid="personal_profile_photo_fl", bounds="[0,70][720,350]")
            footer = node(root, rid="profile_layout_bottom", bounds="[0,900][720,1190]")
            button = node(footer, rid="profile_layout_start_chat", bounds="[30,940][320,1040]", clickable="true")
            caption = "打招呼" if self.native else "对话"
            node(button, "TextView", "profile_tv_start_chat", "[80,945][250,1028]", text=caption)
            node(button, "View", "profile_view_start_chat_back", "[30,940][320,1040]")
            follow = node(footer, rid="profile_layout_start_chat", bounds="[350,940][670,1040]", clickable="true")
            node(follow, "TextView", "profile_tv_start_chat", "[370,945][630,1028]", text="关注")
            node(root, "ImageView", "iv_back", "[10,70][70,95]", clickable="true")
        else:
            if self.stage == GREET:
                node(root, "TextView", "chat_greet_name", "[50,20][430,70]", text=self.name)
                node(root, "ImageView", "bar_left_close", "[10,73][70,95]", clickable="true", **{"content-desc":"关闭"})
            else:
                node(root, "TextView", "chat_user_name", "[50,20][430,80]", text="与" + self.name + "对话")
            listing = node(root, rid="message_chat_recycler_view", bounds="[0,98][720,882]")
            for index, (role, message) in enumerate(self.messages):
                top = 120 + index * 70
                row = node(listing, rid="message_root")
                side = "message_layout_leftcontainer" if role == "self" else "message_layout_rightcontainer"
                lane = node(row, rid=side)
                node(lane, "TextView", "message_tv_layouttextview", f"[160,{top}][650,{top+60}]", text=message)
            hint = self.greeting_hint if self.stage == GREET else "请输入消息..."
            node(root, "EditText", "message_ed_msgeditor", "[50,944][540,1015]",
                 text=self.draft or hint, hint=hint)
            if self.draft:
                node(root, "Button", "message_btn_sendtext", "[580,944][690,1015]", text="发送", clickable="true")
                if self.float_bounds and self.float_frames:
                    node(root, rid="feature_popup_hint", bounds=self.float_bounds, clickable="true")
                    self.float_frames -= 1
        if self.popup:
            ET.SubElement(document, "node", {"package": self.popup, "class": "android.app.Dialog"})
        if self.transition_frames.get(self.stage):
            self.transition_frames[self.stage] -= 1
            node(document)
        if self.keyboard_shown:
            ET.SubElement(document, "node", {"package": "com.test.keyboard", "class": "android.widget.FrameLayout",
                                            "bounds": "[0,900][720,1200]"})
        return ET.tostring(document, encoding="unicode")


class NearbyBridgeTests(unittest.TestCase):
    def setUp(self):
        clock = patch("time.sleep")
        clock.start()
        self.addCleanup(clock.stop)
        self.device = NearbyDevice()
        self.nearby = MomoNearby(Momo(self.device))

    def choose(self):
        listed = self.nearby.listing(False)
        return self.nearby.open_profile(listed["guard"], listed["items"][0]["id"])

    def greet(self, profile):
        return self.nearby.greet(profile["guard"], profile["identity"], profile["alias"], "嗨，你也喜欢拍照啊。")

    def test_excludes_ads_and_gallery_and_refresh_never_taps(self):
        view = self.nearby.listing(True)
        self.assertEqual([item["alias"] for item in view["items"]], [self.device.name, "测试城市状态"])
        self.assertEqual(self.device.events, ["refresh"])

    def test_nearby_rechecks_ad_distance_before_any_profile_tap(self):
        view = self.nearby.listing(False)
        for distance in ("0.02", "0.020 km · 在线", "0．02公里 · 在线"):
            with self.subTest(distance=distance):
                self.device.first_status = distance
                with self.assertRaises(BridgeError) as error:
                    self.nearby.open_profile(view["guard"], view["items"][0]["id"])
                self.assertEqual(error.exception.code, "nearby_stale")
        self.assertEqual(self.device.events, [])

    def test_verified_profile_can_return_without_opening_composer(self):
        profile = self.choose()
        self.assertEqual(self.nearby.return_profile(profile["alias"], profile["identity"], profile["guard"]),{"tab":"home"})
        self.assertEqual(self.device.events,["open profile","return from profile"])

    def test_nearby_first_read_rechecks_a_window_that_is_dismissing(self):
        self.device.transition_frames = {INBOX: 1}
        view = self.nearby.listing(False)
        self.assertEqual([item["alias"] for item in view["items"]], [self.device.name, "测试城市状态"])
        self.assertEqual(self.device.events, [])

    def test_refresh_rechecks_nearby_once_portraits_have_loaded(self):
        blank = Image.new("RGB", self.device.image.size, "white")
        with patch.object(self.device, "screenshot", side_effect=[blank, self.device.image]) as capture:
            view = self.nearby.listing(True)
        self.assertEqual(capture.call_count, 2)
        self.assertEqual([item["alias"] for item in view["items"]], [self.device.name, "测试城市状态"])
        self.assertEqual(self.device.events, ["refresh"])

    def test_popup_and_overlaid_position_prevent_any_gesture(self):
        self.device.popup = PACKAGE
        with self.assertRaisesRegex(BridgeError, "弹窗"):
            self.nearby.listing(True)
        self.device.popup = None
        self.device.cover = True
        with self.assertRaisesRegex(BridgeError, "覆盖"):
            self.nearby.listing(True)
        self.assertEqual(self.device.events, [])

    def test_message_list_can_open_a_row_under_its_inert_top_background(self):
        root = node(ET.Element("hierarchy"))
        layout = node(root,"RelativeLayout")
        pager = node(layout,rid="pagertabcontent")
        pager.set("class","androidx.viewpager.widget.ViewPager")
        label = node(pager,"TextView","chatlist_item_tv_name","[70,190][135,225]",text="测试会话")
        decoration = node(layout,"ImageView","view_top","[0,0][720,340]",clickable="false",
                          focusable="false",**{"long-clickable":"false"})
        assert_clear_point(root,label,(100,210),INBOX)
        decoration.set("clickable","true")
        with self.assertRaises(BridgeError) as error:
            assert_clear_point(root,label,(100,210),INBOX)
        self.assertEqual(error.exception.code,"nearby_overlay")

    def test_stale_list_or_popup_focus_never_opens_a_card(self):
        view = self.nearby.listing(False)
        self.device.shifted = True
        with self.assertRaisesRegex(BridgeError, "列表已变化"):
            self.nearby.open_profile(view["guard"], view["items"][0]["id"])
        self.device.shifted = False
        self.device.focus_overlay = True
        with self.assertRaisesRegex(BridgeError, "焦点"):
            self.nearby.open_profile(view["guard"], view["items"][0]["id"])
        self.assertEqual(self.device.events, [])

    def test_message_list_only_ignores_the_inert_area_of_the_known_floating_entry(self):
        root = node(ET.Element("hierarchy"), "RelativeLayout", "session_list_page_layout")
        listing = node(root, rid="session_list_inner_container")
        first = node(listing, "TextView", "chatlist_item_tv_name", "[80,260][250,330]")
        covered = node(listing, "TextView", "chatlist_item_tv_name", "[560,1000][670,1080]")
        wrapper = node(root, clickable="false", focusable="false", **{"long-clickable":"false"})
        floating = node(wrapper,"FrameLayout","mf_view","[490,980][700,1100]",clickable="true")
        node(floating,"ImageView","iv_icon","[490,980][700,1100]")
        assert_clear_point(root,first,(165,295),INBOX)
        with self.assertRaisesRegex(BridgeError, "覆盖"):
            assert_clear_point(root,covered,(615,1040),INBOX)
        node(wrapper,"FrameLayout","unverified_layer","[30,240][270,420]",clickable="true")
        with self.assertRaisesRegex(BridgeError, "覆盖"):
            assert_clear_point(root,first,(165,295),INBOX)

    def test_installed_versions_can_read_nearby_without_a_version_gate(self):
        for version in (14000, 15294, 19000):
            with self.subTest(version=version), patch.object(
                    self.device, "app_info", return_value=SimpleNamespace(version_code=version)) as lookup:
                view = self.nearby.listing(False)
                self.assertEqual(len(view["items"]), 2)
                lookup.assert_called_once_with(PACKAGE)

    def test_missing_app_stops_before_nearby_gestures(self):
        with patch.object(self.device, "app_info", return_value=None):
            with self.assertRaises(BridgeError) as error:
                self.nearby.listing(True)
        self.assertEqual(error.exception.code, "app_not_installed")
        self.assertEqual(self.device.events, [])

    def test_float_is_checked_at_the_target_and_a_modal_still_blocks(self):
        root = node(ET.Element("hierarchy"))
        node(root, rid="feature_popup_hint", bounds="[0,0][200,80]", clickable="true")
        popup_check(root, point=(350,50))
        with self.assertRaisesRegex(BridgeError, "弹窗"):
            popup_check(root, point=(100,50))
        node(root, rid="permission_dialog", bounds="[0,0][200,80]")
        with self.assertRaisesRegex(BridgeError, "弹窗"):
            popup_check(root, point=(350,50))

    def test_send_waits_for_a_transient_float_but_never_taps_a_covered_button(self):
        for bounds, frames, allowed in (
                ("[0,200][260,300]", 20, True),
                ("[570,930][700,1030]", 1, True),
                ("[570,930][700,1030]", 20, False)):
            with self.subTest(bounds=bounds, frames=frames):
                self.device = NearbyDevice()
                self.nearby = MomoNearby(Momo(self.device))
                self.device.native = True
                self.device.float_bounds, self.device.float_frames = bounds, frames
                profile = self.choose()
                args = (profile["guard"],profile["identity"],profile["alias"],"哈喽哈喽")
                if allowed:
                    self.nearby.greet(*args, mode="native")
                    self.assertEqual(self.device.events.count("send"), 1)
                else:
                    with self.assertRaises(BridgeError) as error:
                        self.nearby.greet(*args, mode="native")
                    self.assertEqual(error.exception.code, "nearby_overlay")
                    self.assertNotIn("send", self.device.events)
                    self.assertEqual(self.device.draft, "")

    def test_unresponsive_avatar_tries_the_same_verified_card_nickname(self):
        self.device.avatar_ignored = True
        profile = self.choose()
        self.assertEqual(profile["alias"], self.device.name)
        self.assertEqual(self.device.events, ["avatar ignored", "open profile"])
        self.assertTrue(profile["canGreet"])

    def test_unresponsive_avatar_does_not_try_a_card_after_the_feed_changes(self):
        self.device.avatar_ignored = True
        self.device.shift_after_avatar = True
        with self.assertRaises(BridgeError) as error:
            self.choose()
        self.assertEqual(error.exception.code, "nearby_stale")
        self.assertEqual(self.device.events, ["avatar ignored"])

    def test_changed_profile_or_existing_chat_never_sends(self):
        self.device.change_profile = True
        with self.assertRaisesRegex(BridgeError, "资料与所选"):
            self.choose()
        self.device.stage = INBOX
        self.device.change_profile = False
        profile = self.choose()
        self.device.messages.append(("peer", "这是一条原有私聊。"))
        with self.assertRaisesRegex(BridgeError, "已有消息"):
            self.greet(profile)
        self.assertNotIn("fill", self.device.events)
        self.assertNotIn("send", self.device.events)

    def test_popup_after_filling_prevents_clicking_send(self):
        profile = self.choose()
        self.device.announce_after_fill = True
        with self.assertRaisesRegex(BridgeError, "遮挡"):
            self.greet(profile)
        self.assertEqual(self.device.events, ["open profile", "open chat", "fill"])
        self.assertFalse(self.device.messages)

    def test_fresh_profile_can_send_one_verified_first_message(self):
        result = self.greet(self.choose())
        self.assertEqual(result["latest"]["body"], "嗨，你也喜欢拍照啊。")
        self.assertEqual(result["latest"]["role"], "self")
        self.assertEqual(self.device.events, ["open profile", "open chat", "fill", "send"])

    def test_greeting_sends_text_then_returns_and_supports_switch_and_refresh(self):
        self.device.native = True
        profile = self.choose()
        self.assertEqual(profile["mode"], "native")
        result = self.nearby.greet(profile["guard"], profile["identity"], profile["alias"], "你好", mode="native")
        self.assertEqual(result["latest"]["body"], "你好")
        self.assertEqual(self.nearby.navigate("home", result["origin"]), {"tab": "home"})
        self.assertEqual(self.nearby.navigate("messages"), {"tab": "messages"})
        self.assertEqual(len(self.nearby.listing(True)["items"]), 2)
        self.assertEqual(self.device.events, ["open profile", "open greeting", "fill", "send",
                                             "close greeting", "return from profile", "messages", "home", "refresh"])

    def test_tab_with_no_response_rechecks_and_uses_verified_caption(self):
        self.device.ignore_tab_center = True
        self.assertEqual(self.nearby.navigate("messages"), {"tab": "messages"})
        self.assertEqual(self.device.events,["tab center ignored","messages"])

    def test_native_greet_blocks_popup_before_entering_text(self):
        self.device.native = True
        self.device.popup_after_greeting = True
        profile = self.choose()
        with self.assertRaises(BridgeError) as error:
            self.nearby.greet(profile["guard"], profile["identity"], profile["alias"], "你好", mode="native")
        self.assertFalse(error.exception.uncertain)
        self.assertEqual(self.device.events, ["open profile", "open greeting"])

    def test_native_greeting_hint_is_recognized_with_an_empty_composer(self):
        self.device.native = True
        self.device.greeting_hint = "聊聊周末可以去哪玩吧"
        profile = self.choose()
        result = self.nearby.greet(profile["guard"], profile["identity"], profile["alias"], "哈喽哈喽", mode="native")
        self.assertEqual(result["latest"]["body"], "哈喽哈喽")
        self.assertEqual(result["submitted"], "哈喽哈喽")
        self.assertEqual(self.device.events.count("send"), 1)

    def test_real_draft_matching_the_hint_is_preserved_when_send_is_present(self):
        self.device.native = True
        self.device.greeting_hint = self.device.draft = "聊聊周末可以去哪玩吧"
        profile = self.choose()
        with self.assertRaises(BridgeError) as error:
            self.nearby.greet(profile["guard"], profile["identity"], profile["alias"], "哈喽哈喽", mode="native")
        self.assertEqual(error.exception.code, "draft_present")
        self.assertEqual(self.device.draft, self.device.greeting_hint)
        self.assertEqual(self.device.events, ["open profile", "open greeting"])

    def test_nearby_greeting_waits_for_both_page_transitions_and_sends_once(self):
        self.device.native = True
        self.device.transition_frames = {PROFILE: 1, GREET: 1}
        profile = self.choose()
        result = self.nearby.greet(profile["guard"], profile["identity"], profile["alias"],
                                   "你好", mode=profile["mode"])
        self.assertEqual(result["latest"]["body"], "你好")
        self.assertEqual(self.nearby.navigate("home", result["origin"]), {"tab": "home"})
        self.assertEqual(self.device.events, ["open profile", "open greeting", "fill", "send",
                                             "close greeting", "return from profile"])

    def test_keyboard_is_dismissed_before_tapping_send_in_both_composers(self):
        for native in (False, True):
            with self.subTest(native=native):
                self.device = NearbyDevice()
                self.device.native = native
                self.device.keyboard_on_open = self.device.keyboard_on_fill = True
                self.nearby = MomoNearby(Momo(self.device))
                profile = self.choose()
                result = self.nearby.greet(profile["guard"], profile["identity"], profile["alias"],
                                           "你好", mode=profile["mode"])
                self.assertEqual(result["latest"]["body"], "你好")
                self.assertEqual(self.device.events[2:], ["dismiss keyboard", "fill", "dismiss keyboard", "send"])


if __name__ == "__main__":
    unittest.main()
