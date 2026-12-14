"""Read the visible Nearby list and bound greeting controls in official MOMO."""

from hashlib import sha256
import re
import time
import unicodedata

from android_bridge import BridgeError, bounds_center, fail
from momo_bridge import BOUNDS, CHAT, GREET, INBOX, PACKAGE, crop, digest, label, nodes


SYSUI = "com.android.systemui"
PROFILE = ".personalprofile.presentation.activity.PersonalProfileActivityK"
DECORATIONS = {"v_home_bg", "v_top_bg", "personal_profile_background"}
POPUP_IDS = re.compile(r"(?:^|_)(?:popup|dialog|modal|coachmark|interstitial|ad_overlay)(?:_|$)")
MODAL_IDS = re.compile(r"(?:^|_)(?:dialog|modal|interstitial)(?:_|$)")
AD_IDS = re.compile(r"(?:^|_)(?:ad|ads|banner|gdt|ttad|advertisement|sponsored|live(?:_?(?:room|stream|broadcast))?)(?:_|$)")
AD_LABELS = {"广告", "广告推广", "推广", "赞助", "直播", "直播中", "立即安装", "立即下载", "关闭广告", "跳过广告",
             "ai小陌推荐", "正在直播", "直播间", "进入直播间", "进入直播", "看直播", "预约直播", "live", "sponsored"}
AD_DISTANCE = re.compile(r"^0\.02(?:0+)?(?:\s*(?:km|m|公里|千米|米))?(?=$|\s|[·•])", re.IGNORECASE)
POPUP_LABELS = {"关闭广告", "跳过广告", "稍后再说", "暂不开启", "以后再说", "我知道了"}
GREETING_CONTROLS = {"对话": "text", "打招呼": "native"}
TRANSITION_ERRORS = {"nearby_overlay", "nearby_layout", "nearby_screen", "screen_mismatch", "draft_unverified"}
ACTIVITY_STATUS = re.compile(
    r"(?:(?:\d+(?:[.．]\d+)?\s*(?:km|m|公里|米)|[\u4e00-\u9fff]{1,15}(?:地区|市|州|区|县|盟))"
    r"(?:\s*[·•]\s*)?)?"
    r"(?:在线|刚刚|(?:\d+\s*)?(?:秒|分钟|小时|天|周|月)前)?",
    re.IGNORECASE,
)


def resource(node):
    return node.get("resource-id", "").rsplit("/", 1)[-1]


def class_is(node, name):
    return node.get("class", "").rsplit(".", 1)[-1] == name


def visible(node):
    return node.get("visible-to-user", "true") == "true"


def children(node):
    return [child for child in node.findall("node") if visible(child)]


def visible_app_nodes(tree):
    return [node for node in tree.iter("node") if visible(node) and node.get("package") == PACKAGE]


def one(tree, resource_id):
    matches = nodes(tree, resource_id)
    if len(matches) != 1:
        fail("nearby_layout", "陌陌界面的必要控件无法唯一核对，操作已暂停")
    return matches[0]


def rectangle(node):
    match = BOUNDS.fullmatch(node.get("bounds", ""))
    return tuple(map(int, match.groups())) if match else (0, 0, 0, 0)


def contains(box, inner):
    left, top, right, bottom = box
    x1, y1, x2, y2 = inner
    return left <= x1 < x2 <= right and top <= y1 < y2 <= bottom


def known_system_bar(root):
    if root.get("package") != SYSUI:
        return False
    if resource(root) == "navigation_bar_frame":
        return True
    parts = {resource(child) for child in children(root)}
    return (0 < rectangle(root)[3] <= 250 and rectangle(root)[1] == 0 and "status_bar_container" in parts
            and parts <= {"status_bar_launch_animation_container", "status_bar_container"})


def app_root(tree):
    windows = [root for root in children(tree) if not known_system_bar(root)]
    if len(windows) != 1 or windows[0].get("package") != PACKAGE:
        fail("nearby_overlay", "检测到遮挡界面的弹窗，请先在手机上处理")
    return windows[0]


def read_stable(read, transient_codes, attempts=3):
    for attempt in range(attempts):
        try:
            return read()
        except BridgeError as error:
            if error.code not in transient_codes or attempt == attempts - 1:
                raise
            time.sleep(.25)


def popup_check(root, listing=None, point=None):
    inline = set(listing.iter("node")) if listing is not None else set()
    for node in visible_app_nodes(root):
        if node in inline:
            continue
        name = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", resource(node)).lower()
        captions = {label(node), node.get("content-desc", "").strip()}
        left, top, right, bottom = rectangle(node)
        valid_bounds = left < right and top < bottom
        at_target = point is not None and (not valid_bounds or
            left <= point[0] < right and top <= point[1] < bottom)
        cls = node.get("class", "")
        modal = MODAL_IDS.search(name) or resource(node) in {"parentPanel", "buttonPanel"} or cls.endswith("Dialog")
        floating = (POPUP_IDS.search(name) or cls.endswith(("PopupWindow", "WebView"))
                    or node.get("clickable") == "true" and captions & POPUP_LABELS)
        if modal or floating and (not valid_bounds or at_target):
            fail("nearby_overlay", "发现广告或弹窗，请先在手机上处理")


def backdrop(activity, parent, branch, node):
    if (node.get("package") != PACKAGE or children(node) or label(node) or node.get("content-desc")
            or any(node.get(key) != "false" for key in ("clickable", "focusable", "long-clickable"))):
        return False
    ids = tuple(resource(item) for item in (parent, branch, node))
    if activity in (CHAT, GREET) and ids == ("message_layout_editor_text", "input_bottom_layout",
                                    "input_bottom_layout_background"):
        return node.get("class") == "android.widget.FrameLayout"
    branch_name = {PROFILE: "layout_content", GREET: "root_view", INBOX: "pagertabcontent"}.get(activity)
    box, content = rectangle(node), rectangle(branch)
    parent_class = "android.widget.RelativeLayout" if activity == INBOX else "android.widget.FrameLayout"
    if activity == INBOX and not branch.get("class", "").endswith(".ViewPager"):
        return False
    if activity == INBOX and ids == ("", "pagertabcontent", "view_top"):
        return (parent.get("class") == parent_class and node.get("class") == "android.widget.ImageView"
                and box[:3] == content[:3] and box[1] < box[3] < content[3])
    verified_chat = (activity == CHAT and ids == ("", "", "")
                     and branch.get("class") == "android.widget.RelativeLayout"
                     and len(nodes(branch, "chat_user_name")) == len(nodes(branch, "message_ed_msgeditor")) == 1)
    return ((verified_chat or branch_name is not None and ids == ("", branch_name, ""))
            and parent.get("class") == parent_class and node.get("class") == "android.view.View"
            and box[0::2] == content[0::2] and box[3] == content[3])


def outside_inbox_float(activity, parent, branch, wrapper, point):
    if (activity != INBOX or resource(parent) != "session_list_page_layout"
            or resource(branch) != "session_list_inner_container"
            or wrapper.get("package") != PACKAGE or resource(wrapper)
            or wrapper.get("class") != "android.widget.FrameLayout"
            or rectangle(wrapper) != rectangle(branch)
            or label(wrapper) or wrapper.get("content-desc")
            or any(wrapper.get(key) != "false" for key in ("clickable", "focusable", "long-clickable"))):
        return False
    floating = children(wrapper)
    if len(floating) != 1:
        return False
    control, = floating
    if (control.get("package") != PACKAGE or resource(control) != "mf_view"
            or control.get("class") != "android.widget.FrameLayout" or control.get("clickable") != "true"):
        return False
    box = rectangle(control)
    if not contains(rectangle(wrapper), box) or any(
            not contains(box, rectangle(item)) for item in control.iter("node") if visible(item)):
        return False
    x, y = point
    return not (box[0] <= x < box[2] and box[1] <= y < box[3])


def assert_clear_point(root, target, point, activity=None):
    """Check siblings drawn above the target along the whole view path."""
    parents = {child: parent for parent in root.iter("node") for child in children(parent)}
    x, y = point
    while target is not root:
        parent = parents.get(target)
        if parent is None:
            fail("nearby_overlay", "未能核对当前控件的显示位置")
        siblings = children(parent)
        for sibling in siblings[siblings.index(target) + 1:]:
            if resource(sibling) in DECORATIONS and not children(sibling) and sibling.get("clickable") != "true":
                continue
            left, top, right, bottom = rectangle(sibling)
            if (left <= x < right and top <= y < bottom and not backdrop(activity, parent, target, sibling)
                    and not outside_inbox_float(activity, parent, target, sibling, point)):
                fail("nearby_overlay", "目标位置有其他界面覆盖，请在手机上检查")
        target = parent


def is_promoted(row):
    for node in visible_app_nodes(row):
        name = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", resource(node)).lower()
        captions = [unicodedata.normalize("NFKC", value).strip(" []【】()（）").casefold()
                    for value in (label(node), node.get("content-desc", ""))]
        if (AD_IDS.search(name) or any(value in AD_LABELS or re.match(r"^(?:广告|广告推广|推广|直播间)(?:\s*[·|:：]|\s+)", value)
                                      for value in captions) or class_is(node, "WebView")):
            return True
    return False


def parse_card(row, listing):
    """The current Nearby client exposes native card structure without resource IDs."""
    if (not class_is(row, "FrameLayout") or row.get("clickable") != "true" or row.get("enabled") != "true"
            or not contains(rectangle(listing), rectangle(row)) or is_promoted(row)):
        return None
    root_parts = children(row)
    if len(root_parts) != 1 or not class_is(root_parts[0], "ViewGroup"):
        return None
    content = children(root_parts[0])
    if len(content) != 1 or not class_is(content[0], "FrameLayout"):
        return None
    card = children(content[0])
    if len(card) != 2 or not class_is(card[0], "FrameLayout") or not class_is(card[1], "ViewGroup"):
        return None
    avatar, details = card
    if avatar.get("clickable") != "true" or avatar.get("enabled") != "true":
        return None
    groups = children(details)
    if len(groups) < 2 or not class_is(groups[0], "ViewGroup") or not class_is(groups[1], "LinearLayout"):
        return None
    header = children(groups[0])
    if not header or not class_is(header[0], "TextView"):
        return None
    nickname = header[0]
    name = label(nickname)
    statuses = [label(node) for node in header[1:] if class_is(node, "TextView") and label(node)]
    if not name or len(name) > 60 or len(statuses) != 1 or not ACTIVITY_STATUS.fullmatch(statuses[0]):
        return None
    if AD_DISTANCE.match(unicodedata.normalize("NFKC", statuses[0])):
        return None
    portraits = [node for node in visible_app_nodes(avatar) if class_is(node, "ImageView")
                 and contains(rectangle(avatar), rectangle(node))
                 and (rectangle(node)[2] - rectangle(node)[0]) >= 60]
    if len(portraits) != 1 or not contains(rectangle(details), rectangle(nickname)):
        return None
    summary_nodes = children(groups[2]) if len(groups) == 3 and class_is(groups[2], "ViewGroup") else []
    summary = label(summary_nodes[0])[:120] if len(summary_nodes) == 1 and class_is(summary_nodes[0], "TextView") else ""
    return name, statuses[0], summary, portraits[0], nickname


def portrait_mark(image, node):
    tile = crop(image, node)
    if tile is None:
        return ""
    x, y = tile.width // 4, tile.height // 4
    center = tile.crop((x, y, tile.width - x, tile.height - y))
    if center.getextrema()[0] == center.getextrema()[1]:
        return ""
    return sha256(center.tobytes()).hexdigest()


def profile_picture(image, root):
    strips = nodes(root, "link_to_photo_rv")
    thumbnails = nodes(strips[0], "image") if len(strips) == 1 else []
    if thumbnails:
        return portrait_mark(image, thumbnails[0])
    left, top, right, bottom = rectangle(one(root, "personal_profile_photo_fl"))
    if not (0 <= left < right <= image.width and 0 <= top < bottom <= image.height):
        return ""
    middle = image.crop((left + (right - left) // 3, top + (bottom - top) // 3,
                         right - (right - left) // 3, bottom - (bottom - top) // 3)).convert("L")
    if middle.getextrema()[0] == middle.getextrema()[1]:
        return ""
    return sha256(middle.tobytes()).hexdigest()


class MomoNearby:
    def __init__(self, momo):
        self.momo = momo
        self.device = momo.device

    def screen(self, activity):
        try:
            app, tree = self.momo.tree(activity)
        except BridgeError as error:
            if error.code != "screen_mismatch":
                raise
            fail("nearby_screen", "陌陌已离开当前操作页面，或有弹窗遮挡，请查看手机")
        return app, app_root(tree)

    def home(self, screen=None):
        app, root = screen or self.screen(INBOX)
        bottom = one(one(root, "maintab_layout_nearby"), "tab_item_tv_label")
        tabs = one(one(root, "home_page_layout"), "tablayout_id")
        selected = [node for node in nodes(tabs, "tab_title") if node.get("selected") == "true"]
        if (label(bottom) != "首页" or bottom.get("selected") != "true"
                or len(selected) != 1 or label(selected[0]) != "附近"):
            fail("nearby_screen", "请在手机上打开陌陌首页的「附近」页")
        container = one(one(root, "pagertabcontent"), "view_root")
        lists = [node for node in visible_app_nodes(container)
                 if class_is(node, "RecyclerView") and node.get("scrollable") == "true"]
        if len(lists) != 1:
            fail("nearby_layout", "附近的人列表正在加载或当前不可核对，请稍后重试")
        listing = lists[0]
        popup_check(root, listing)
        return app, root, listing

    def page(self, home=None):
        app, root, listing = home or self.home()
        image = self.device.adb_device.screenshot(error_ok=False)
        if self.momo.foreground(INBOX) != app:
            fail("nearby_screen", "读取期间陌陌页面发生变化")
        records = []
        for row in children(listing):
            if (parsed := parse_card(row, listing)) is None:
                continue
            name, status, summary, portrait, nickname = parsed
            mark = portrait_mark(image, portrait)
            if not mark:
                continue
            identity = digest([name, summary, mark])
            records.append(({"id": identity, "alias": name, "status": status, "summary": summary}, (portrait, nickname)))
        guard = digest([app.get("pid"), rectangle(listing),
                        [(item["id"], [rectangle(target) for target in targets]) for item, targets in records]])
        return app, root, listing, records, guard

    def listing(self, refresh):
        self.momo.preflight()
        home = self.home(self.select_tab("home"))
        if refresh:
            home = self.refresh(home)
        _, _, _, records, guard = self.page(home)
        if refresh and not records:
            for _ in range(2):
                time.sleep(.35)
                _, _, _, records, guard = self.page()
                if records:
                    break
        return {"items": [item for item, _ in records], "guard": guard}

    @staticmethod
    def refresh_points(root, listing):
        left, top, right, bottom = rectangle(listing)
        if right - left < 250 or bottom - top < 420:
            fail("nearby_layout", "附近列表可用范围太小，未执行刷新")
        point = ((left + right) // 2, top + (bottom - top) // 8)
        end = (point[0], top + (bottom - top) * 5 // 8)
        for spot in (point, (point[0], (point[1] + end[1]) // 2), end):
            popup_check(root, listing, point=spot)
            assert_clear_point(root, listing, spot)
        return point, end

    def refresh(self, home):
        app, root, listing = home
        self.refresh_points(root, listing)
        self.check_focus(app, INBOX)
        scroll = self.device(packageName=PACKAGE, className=listing.get("class"), scrollable=True)
        if scroll.count != 1 or scroll.scroll.toBeginning(max_swipes=5, steps=20) is not True:
            fail("nearby_refresh", "无法确认已回到附近列表顶部")
        app, root, listing = self.home()
        point, end = self.refresh_points(root, listing)
        self.check_focus(app, INBOX)
        result = self.device.adb_device.shell2(
            ["input", "swipe", str(point[0]), str(point[1]), str(end[0]), str(end[1]), "520"], timeout=5)
        if result.returncode:
            fail("nearby_refresh", "手机未确认下拉刷新动作")
        time.sleep(0.9)
        for _ in range(3):
            try:
                return self.home()
            except BridgeError as error:
                if error.code != "nearby_layout":
                    raise
                time.sleep(0.4)
        fail("nearby_refresh", "刷新后附近列表尚未恢复，请稍后再读")

    def check_focus(self, app, activity):
        focus, pid = self.momo.window_focus()
        acceptable = {PACKAGE + "/" + activity, PACKAGE + "/" + PACKAGE + activity}
        if focus not in acceptable:
            fail("nearby_overlay", "陌陌页面没有取得操作焦点，请先在手机上处理遮挡")
        same_process = pid == app["pid"] if pid and app.get("pid") else self.device.app_current() == app
        if not same_process:
            fail("nearby_overlay", "陌陌页面没有取得操作焦点，请先在手机上处理遮挡")

    def press(self, app, activity, root, target, require_button=True):
        if target.get("enabled") != "true" or require_button and target.get("clickable") != "true":
            fail("nearby_layout", "目标控件当前不可点击")
        point = bounds_center(target.attrib)
        popup_check(root, point=point)
        assert_clear_point(root, target, point, activity)
        self.check_focus(app, activity)
        return self.device.adb_device.shell2(["input", "tap", str(point[0]), str(point[1])], timeout=5)

    def wait_for_activity(self, expected, allow_staying=None):
        for _ in range(16):
            time.sleep(0.25)
            app = self.momo.current()
            if app.get("package") != PACKAGE:
                break
            if app.get("activity") == expected:
                return True
            if allow_staying is not None and app.get("activity") != allow_staying:
                break
        else:
            if allow_staying is not None:
                return False
        fail("nearby_screen", "陌陌没有进入预期界面，请在手机上核对")

    def read_after_transition(self, activity, read):
        self.wait_for_activity(activity)
        return read_stable(read, TRANSITION_ERRORS)

    def profile(self, alias):
        app, root = self.screen(PROFILE)
        popup_check(root)
        name = label(one(root, "personal_profile_name"))
        if name != alias or label(one(root, "toolbar_title")) != name:
            fail("nearby_identity", "打开后的资料与所选卡片不一致")
        footer = one(root, "profile_layout_bottom")
        actions = []
        for candidate in nodes(footer, "profile_layout_start_chat"):
            titles = nodes(candidate, "profile_tv_start_chat")
            if len(titles) == 1 and len(nodes(candidate, "profile_view_start_chat_back")) == 1:
                actions.append((candidate,label(titles[0])))
        action, caption = actions[0] if len(actions) == 1 else (None,"")
        mode = (GREETING_CONTROLS.get(caption) if action is not None and action.get("clickable") == "true"
                and action.get("enabled") == "true" else None)
        picture = profile_picture(self.device.adb_device.screenshot(error_ok=False), root)
        if self.momo.foreground(PROFILE) != app:
            fail("nearby_identity", "个人资料未加载完或已变化，请在手机上核对")
        if not picture:
            fail("nearby_profile_loading", "个人资料的头像还未加载，请稍后重试")
        identity = digest([name, picture])
        guard = digest([identity, app.get("pid"), caption, rectangle(action) if action is not None else None])
        return app, root, action, {"alias": name, "identity": identity, "guard": guard,
                                   "canGreet": mode is not None, "mode": mode, "caption": caption}

    def open_profile(self, expected_guard, fingerprint):
        self.momo.preflight()

        def open_selected(target_index):
            app, root, _, records, guard = self.page()
            matches = [(entry, targets) for entry, targets in records if entry["id"] == fingerprint]
            if guard != expected_guard or len(matches) != 1:
                fail("nearby_stale", "附近列表已变化，请重新读取再选择")
            entry, targets = matches[0]
            if sum(row["alias"] == entry["alias"] for row, _ in records) != 1:
                fail("nearby_identity", "附近列表存在同名卡片，请在手机上核对身份")
            if self.press(app, INBOX, root, targets[target_index], require_button=False).returncode:
                fail("nearby_screen", "手机未确认打开资料")
            return entry["alias"]

        for attempt in range(2):
            alias = read_stable(lambda: open_selected(attempt), {"nearby_overlay"})
            if self.wait_for_activity(PROFILE, allow_staying=INBOX):
                return read_stable(lambda: self.profile(alias),
                                   TRANSITION_ERRORS | {"nearby_profile_loading"}, attempts=6)[3]
        fail("nearby_open_unresponsive", "附近卡片未打开资料，请重新读取列表")

    def return_profile(self, alias, identity, guard=None):
        app, root, _, profile = self.read_after_transition(PROFILE, lambda: self.profile(alias))
        if profile["identity"] != identity or guard is not None and profile["guard"] != guard:
            fail("nearby_identity", "当前资料已变化，未自动返回")
        if self.press(app, PROFILE, root, one(root, "iv_back")).returncode:
            fail("nearby_screen", "未能从资料页返回首页")
        self.wait_for_activity(INBOX)
        return {"tab": "home"}

    def protect_chat(self, tree, target, pid):
        self.protect_composer(tree, target, pid, CHAT)

    def protect_greeting(self, tree, target, pid):
        self.protect_composer(tree, target, pid, GREET)

    def composer_windows(self, tree):
        windows = [node for node in children(tree) if not known_system_bar(node)]
        keyboard = None
        if len(windows) == 2:
            ime = self.device.adb_device.shell2(["settings", "get", "secure", "default_input_method"], timeout=5)
            match = re.fullmatch(r"([\w.]+)/[\w.$]+", ime.output.strip()) if not ime.returncode else None
            key = match.group(1) if match else None
            keyboards = [window for window in windows if window.get("package") == key and key != PACKAGE]
            if len(keyboards) == 1:
                keyboard = keyboards[0]
                windows.remove(keyboard)
        if len(windows) != 1 or windows[0].get("package") != PACKAGE:
            fail("nearby_overlay", "检测到非输入法窗口遮挡，请检查陌陌")
        return windows[0], keyboard

    def dismiss_keyboard(self, tree, pid, activity):
        root, keyboard = self.composer_windows(tree)
        popup_check(root, point=(-1, -1))
        if keyboard is None:
            return False
        app = self.momo.foreground(activity)
        if app.get("pid") != pid:
            fail("screen_mismatch", "输入法收起前陌陌前台已变化")
        self.check_focus(app, activity)
        if self.device.adb_device.shell2(["input", "keyevent", "4"], timeout=5).returncode:
            fail("keyboard_busy", "无法收起手机输入法")
        for _ in range(4):
            time.sleep(.25)
            _, fresh = self.momo.tree(activity)
            if self.composer_windows(fresh)[1] is None:
                return True
        fail("keyboard_busy", "手机输入法尚未收起")

    def protect_composer(self, tree, target, pid, activity):
        root, keyboard = self.composer_windows(tree)
        point = bounds_center(target.attrib)
        if keyboard is not None:
            left, top, right, bottom = rectangle(keyboard)
            if left >= right or top >= bottom or left <= point[0] < right and top <= point[1] < bottom:
                fail("keyboard_busy", "输入法遮挡了发送控件")
        popup_check(root, point=point)
        assert_clear_point(root, target, point, activity)
        app = self.momo.foreground(activity)
        if app.get("pid") != pid:
            fail("nearby_screen", "陌陌输入窗口已变化")
        self.check_focus(app, activity)

    def greeting_composer(self, activity):
        view = self.momo.snapshot(allow_empty=True, activity=activity)
        root, _ = self.composer_windows(view["tree"])
        popup_check(root, point=(-1, -1))
        return view

    def greet(self, expected_guard, identity, alias, draft, mode="text"):
        self.momo.preflight()
        app, root, button, profile = self.profile(alias)
        if (profile["identity"] != identity or profile["guard"] != expected_guard or not profile["canGreet"]
                or profile["mode"] != mode):
            fail("nearby_identity", "个人资料或对话按钮已变化，请重新核对")
        if self.press(app, PROFILE, root, button).returncode:
            fail("nearby_screen", "手机未确认打开输入窗口")
        activity = GREET if mode == "native" else CHAT
        before = self.read_after_transition(activity, lambda: self.greeting_composer(activity))
        names = (alias,) if activity == GREET else (alias, "与" + alias + "对话")
        if before["title"] not in names:
            fail("nearby_identity", "私聊标题与核对的个人资料不一致")
        protect = self.protect_greeting if activity == GREET else self.protect_chat
        receipt = self.momo.send(before["title"], before["guard"], draft, require_peer=False,
                                 first_message=True, protect=protect, activity=activity)
        return {"alias": alias, "latest": receipt["latest"], "submitted": receipt["submitted"],
                "origin": {"activity": receipt["activity"], "title": receipt["title"], "guard": receipt["guard"],
                           "identity": identity, "alias": alias}}

    def leave_greeting(self, origin):
        activity = origin["activity"]
        if activity not in (GREET, CHAT):
            fail("nearby_screen", "无法核对招呼窗口")
        view = self.momo.snapshot(origin["title"], activity=activity)
        if view["guard"] != origin["guard"] or view["draft"] or view["latest"]["role"] != "self":
            fail("nearby_screen", "发出后手机画面已变化，请在手机上返回")
        if activity == GREET:
            if self.dismiss_keyboard(view["tree"], view["pid"], activity):
                fresh = self.momo.snapshot(origin["title"], activity=activity)
                if fresh["draft"] or fresh["pid"] != view["pid"] or fresh["keys"][-1:] != view["keys"][-1:]:
                    fail("nearby_screen", "收起输入法后无法核对发出消息")
                view = fresh
            close = one(view["tree"], "bar_left_close")
            if "关闭" not in (label(close), close.get("content-desc")):
                fail("nearby_layout", "无法核对招呼窗口的关闭按钮")
            self.protect_greeting(view["tree"], close, view["pid"])
            app = self.momo.foreground(GREET)
            if self.press(app, GREET, self.composer_windows(view["tree"])[0], close).returncode:
                fail("nearby_screen", "未能关闭已核对的招呼窗口")
        else:
            self.protect_chat(view["tree"], view["editor"], view["pid"])
            self.momo.leave(origin["title"], origin["guard"])
        for _ in range(12):
            time.sleep(.25)
            state = self.momo.current()
            if state.get("package") != PACKAGE:
                break
            if state.get("activity") == INBOX:
                return
            if state.get("activity") == PROFILE:
                self.return_profile(origin["alias"], origin["identity"])
                return
        fail("nearby_screen", "未能返回陌陌首页")

    def navigate(self, tab, origin=None):
        self.select_tab(tab, origin)
        return {"tab": tab}

    def select_tab(self, tab, origin=None):
        if tab not in ("home", "messages"):
            fail("invalid_request", "请选择陌陌首页或消息")
        if origin is not None:
            self.leave_greeting(origin)
        target_id, expected = ("maintab_layout_nearby", "首页") if tab == "home" else ("maintab_layout_chat", "消息")
        if origin is not None:
            app, root = self.read_after_transition(INBOX, lambda: self.screen(INBOX))
        else:
            app, root = read_stable(lambda: self.screen(INBOX), {"nearby_overlay"})
        for use_caption in (False, True):
            target = one(root, target_id)
            caption = one(target, "tab_item_tv_label")
            if label(caption) != expected:
                fail("nearby_layout", "陌陌底部页面入口无法核对")
            if caption.get("selected") == "true":
                break
            popup_check(root)
            if (target.get("clickable") != "true" or not contains(rectangle(target), rectangle(caption))
                    or self.press(app, INBOX, root, caption if use_caption else target,
                                  require_button=not use_caption).returncode):
                fail("nearby_screen", "手机未确认页面切换")
            for _ in range(8):
                time.sleep(.25)
                app, root = self.screen(INBOX)
                caption = one(one(root, target_id), "tab_item_tv_label")
                if label(caption) == expected and caption.get("selected") == "true":
                    break
            else:
                continue
            break
        else:
            fail("nearby_screen", "陌陌没有切换到指定页面")
        if tab == "home":
            return self.select_nearby(app, root)
        return app, root

    def select_nearby(self, app, root):
        tabs = one(one(root, "home_page_layout"), "tablayout_id")
        matches = [node for node in nodes(tabs, "tab_title") if label(node) == "附近"]
        if len(matches) != 1:
            fail("nearby_layout", "陌陌首页的附近子页无法核对")
        title = matches[0]
        if title.get("selected") == "true":
            return app, root
        candidates = [node for node in visible_app_nodes(tabs)
                      if node.get("class") == "androidx.appcompat.app.ActionBar$Tab" and title in node.iter("node")]
        if len(candidates) != 1:
            fail("nearby_layout", "陌陌附近子页按钮无法核对")
        popup_check(root)
        if self.press(app, INBOX, root, candidates[0]).returncode:
            fail("nearby_screen", "手机未确认切到附近")
        for _ in range(6):
            time.sleep(.25)
            try:
                nearby_app, nearby_root, _ = self.home()
                return nearby_app, nearby_root
            except BridgeError as error:
                if error.code not in ("nearby_screen", "nearby_layout"):
                    raise
        fail("nearby_screen", "未能打开陌陌首页的附近列表")
