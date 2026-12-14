"""Read and operate only the official MOMO Android chat UI exposed to OpenATX."""

import base64
from hashlib import sha256
from http.client import RemoteDisconnected
import io
import json
import re
import time
import unicodedata
from xml.etree import ElementTree

from PIL import Image, ImageOps

from android_bridge import BridgeError, bounds_center, fail


PACKAGE = "com.immomo.momo"
INBOX = ".maintab.MaintabActivity"
CHAT = ".message.activity.ChatActivity"
GREET = ".message.sayhi.activity.GreetDialog"
EDITOR = "message_ed_msgeditor"
SEND = "message_btn_sendtext"
PREFIX = PACKAGE + ":id/"
BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
WINDOW_FOCUS = re.compile(r"mCurrentFocus=(?:Window\{[^{}\n]*\s([\w./$]+)\}|(\S+))")
WINDOW_PID = re.compile(r"^MOMO_PID=([1-9]\d*)\s*$", re.M)
WINDOW_QUERY = 'dumpsys window displays && printf "\nMOMO_PID=%s\n" "$(pidof com.immomo.momo)"'
USB_SERIAL = re.compile(r"(?!emulator-)[A-Za-z0-9._-]{1,120}\Z")
SYSTEM_CONVERSATIONS = {"订阅内容", "系统通知", "服务通知", "陌陌团队", "陌陌小助手", "陌陌官方"}


def clean_input(value, limit):
    if (not isinstance(value, str) or not value.strip() or len(value) > limit
            or any(ord(character) < 32 for character in value)):
        fail("invalid_request", "陌陌操作参数格式有误")
    return value


def nodes(tree, name):
    return [node for node in tree.iter("node") if node.get("package") == PACKAGE
            and node.get("resource-id") == PREFIX + name and node.get("visible-to-user", "true") == "true"]


def single(tree, name, optional=False):
    matches = nodes(tree, name)
    if optional and not matches:
        return None
    if len(matches) != 1:
        fail("screen_mismatch", "陌陌界面缺少唯一的必要控件，请保持在消息页或指定私聊")
    return matches[0]


def label(node):
    return node.get("text", "").strip() if node is not None else ""


def preview_text(row):
    text = label(single(row, "chatlist_item_tv_content", optional=True))
    return re.sub(r"^\d+(?:[.,]\d+)?\s*(?:km|m|公里|米)\s*[·•]\s*", "", text, flags=re.IGNORECASE)


def digest(parts):
    return sha256(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def input_text(text, activity):
    if text == "请输入消息..." or (activity == GREET and text == "礼貌地打个招呼..."):
        return ""
    return text or ""


def draft_hash(payload):
    expected = payload.get("expectedDraftHash")
    if "expectedDraftHash" in payload and (not isinstance(expected, str)
                                           or not re.fullmatch(r"[a-f0-9]{64}", expected)):
        fail("invalid_request", "陌陌草稿核对标记无效")
    return expected


def verify_draft(text, expected):
    if expected is None:
        if text:
            fail("draft_present", "陌陌输入框已有草稿，已暂停以保留草稿")
    elif sha256(text.encode("utf-8")).hexdigest() != expected:
        fail("draft_changed", "草稿已变化，正在重新核对")


def directory_entry(row):
    name = label(single(row, "chatlist_item_tv_name", optional=True))
    if not name:
        return None
    time_label = label(single(row, "chatlist_item_tv_timestamp", optional=True))
    preview = preview_text(row)
    return {"id": digest([name, preview]), "alias": name, "preview": preview[:240],
            "time": time_label, "unread": bool(nodes(row, "chatlist_item_tv_status_new") or
                nodes(row, "chatlist_item_iv_status_point"))}


def crop(image, node, media=False):
    match = BOUNDS.fullmatch(node.get("bounds", ""))
    if not match:
        return None
    left, top, right, bottom = map(int, match.groups())
    max_width, max_height = image.size if media else (1100, 400)
    if not (0 <= left < right <= image.width and 0 <= top < bottom <= image.height
            and right - left <= max_width and 12 <= bottom - top <= max_height):
        return None
    return image.crop((left, top, right, bottom)).convert("L")


def text_tile(tile):
    if sum(tile.histogram()[128:]) < tile.width * tile.height / 2:
        tile = ImageOps.invert(tile)
    scale = 2 if tile.height < 32 and tile.width < 900 else 1
    tile = ImageOps.autocontrast(tile)
    if scale > 1:
        tile = tile.resize((tile.width * scale, tile.height * scale), Image.Resampling.LANCZOS)
    tile = ImageOps.expand(tile, border=12, fill=255)
    output = io.BytesIO()
    tile.save(output, format="PNG")
    return base64.b64encode(output.getvalue()).decode("ascii")


class Momo:
    def __init__(self, device):
        self.device = device

    def preflight(self):
        adb = self.device.adb_device
        if any(adb.getprop(name).strip() == "1" for name in ("ro.kernel.qemu", "ro.boot.qemu")):
            fail("invalid_device", "陌陌监控需要连接实体安卓手机")
        if adb.app_info(PACKAGE) is None:
            fail("app_not_installed", "手机上未找到陌陌，请安装并登录后重试")

    def window_focus(self):
        result = self.device.adb_device.shell2(["sh", "-c", WINDOW_QUERY], timeout=5)
        if result.returncode:
            return None, None
        focused = WINDOW_FOCUS.findall(result.output)
        pids = WINDOW_PID.findall(result.output)
        return (focused[0][0] if len(focused) == 1 else None,
                int(pids[0]) if len(pids) == 1 else None)

    def current(self):
        focus, pid = self.window_focus()
        if focus and pid and focus.startswith(PACKAGE + "/"):
            activity = focus.split("/", 1)[1].removeprefix(PACKAGE)
            return {"package": PACKAGE, "activity": activity, "pid": pid}
        return self.device.app_current()

    def foreground(self, activity):
        current = self.current()
        if current.get("package") != PACKAGE or current.get("activity") != activity:
            fail("screen_mismatch", "请保持官方陌陌的消息页或已登记的私聊在前台")
        return current

    def tree(self, activity, observed=None):
        app = observed
        if not app or app.get("package") != PACKAGE or app.get("activity") != activity:
            app = self.foreground(activity)
        for attempt in range(3):
            try:
                if attempt:
                    self.device.start_uiautomator()
                tree = ElementTree.fromstring(self.device.dump_hierarchy(compressed=False))
                break
            except RemoteDisconnected:
                if attempt == 2:
                    fail("android_unavailable", "安卓界面读取服务未恢复，陌陌监控已暂停")
                time.sleep(0.45)
                if self.foreground(activity) != app:
                    fail("screen_mismatch", "安卓读取服务恢复期间陌陌界面发生变化")
        if self.foreground(activity) != app:
            fail("screen_mismatch", "陌陌前台在读取时发生变化")
        return app, tree

    def inbox_view(self):
        for attempt in range(3):
            app, tree = self.tree(INBOX)
            tabs = nodes(tree, "tab_item_tv_label")
            if sum(label(tab) == "消息" and tab.get("selected") == "true" for tab in tabs) == 1:
                listing = single(tree, "recyclerview", optional=True)
                if listing is not None:
                    return app, tree, listing
            if attempt < 2:
                time.sleep(0.3)
        fail("screen_mismatch", "请打开陌陌底部的消息页")

    def inbox(self):
        return self.inbox_view()[2]

    def visible_rows(self, aliases):
        result = {}
        for row in self.inbox().findall("node"):
            name = label(single(row, "chatlist_item_tv_name", optional=True))
            if name not in aliases:
                continue
            if name in result:
                fail("contact_mismatch", "陌陌消息页有重名对象，无法唯一定位已登记会话")
            result[name] = row
        return result

    def find_rows(self, aliases):
        found = self.visible_rows(aliases)
        if len(found) == len(aliases):
            return found
        scroll = self.device(packageName=PACKAGE, resourceId=PREFIX + "recyclerview", scrollable=True)
        if scroll.count != 1:
            return found
        self.foreground(INBOX)
        scroll.scroll.toBeginning(max_swipes=8, steps=20)
        for page in range(9):
            found.update(self.visible_rows(aliases))
            if len(found) == len(aliases) or page == 8:
                break
            self.foreground(INBOX)
            if not scroll.scroll.forward(steps=24):
                break
        return found

    def directory_pages(self):
        listing = self.inbox()
        scroll = self.device(packageName=PACKAGE, resourceId=PREFIX + "recyclerview", scrollable=True)
        scroll_count = scroll.count
        if scroll_count > 1:
            fail("screen_mismatch", "当前陌陌消息页存在多个可滚动列表")
        scrollable = scroll_count == 1
        from_top = True
        if scrollable:
            self.foreground(INBOX)
            from_top = scroll.scroll.toBeginning(max_swipes=40, steps=20) is True
            listing = self.inbox()
        previous = None
        deadline = time.monotonic() + 65
        while time.monotonic() < deadline:
            page = [(entry, row) for row in listing.findall("node") if (entry := directory_entry(row)) is not None]
            keys = [entry["id"] for entry, _ in page]
            if previous == keys:
                return False
            yield page
            if not scrollable:
                return True
            previous = keys
            self.foreground(INBOX)
            if not scroll.scroll.forward(steps=24):
                return from_top
            listing = self.inbox()
        return False

    def directory(self, leave_title, leave_guard):
        self.preflight()
        changed = self.leave(leave_title, leave_guard)
        pages = self.directory_pages()
        entries = []
        while True:
            try:
                page = [entry for entry, _ in next(pages)]
            except StopIteration as end:
                return {"items": entries, "complete": end.value is True, "changed": changed}
            overlap = min(len(entries), len(page))
            while overlap and [item["id"] for item in entries[-overlap:]] != [item["id"] for item in page[:overlap]]:
                overlap -= 1
            entries.extend(page[overlap:])

    def history(self, alias, fingerprint, leave_title, leave_guard):
        self.preflight()
        self.leave(leave_title, leave_guard)
        view, _ = self.open_directory_chat(alias, fingerprint)
        clean_title = unicodedata.normalize("NFKC", view["title"])
        clean_alias = unicodedata.normalize("NFKC", alias)
        if clean_title not in (clean_alias, f"与{clean_alias}对话"):
            fail("contact_mismatch", "打开后的私聊标题与所选会话不一致")
        return {**self.public(view), "history": [self.message(item) for item in view["messages"]]}

    def tap(self, node):
        if node.get("enabled") != "true" or node.get("clickable") != "true":
            fail("element_unavailable", "陌陌当前控件不可点击")
        x, y = bounds_center(node.attrib)
        return self.device.adb_device.shell2(["input", "tap", str(x), str(y)], timeout=5)

    def leave(self, title, guard):
        if not title:
            return False
        current = self.current()
        changed = False
        if current.get("package") == PACKAGE and current.get("activity") == CHAT:
            from momo_nearby import MomoNearby, popup_check
            nearby = MomoNearby(self)
            opened = self.snapshot(title, observed=current)
            changed = bool(guard and opened["guard"] != guard and opened["latest"]["role"] == "peer")
            for attempt in range(2):
                if self.current().get("activity") != CHAT:
                    break
                if attempt:
                    current, tree = self.tree(CHAT)
                    if (current.get("pid") != opened["pid"]
                            or label(single(tree, "chat_user_name")) != title):
                        fail("screen_mismatch", "安卓会话在返回时发生变化")
                else:
                    current, tree = self.foreground(CHAT), opened["tree"]
                    if current.get("pid") != opened["pid"]:
                        fail("screen_mismatch", "安卓会话在返回时发生变化")
                root, _ = nearby.composer_windows(tree)
                popup_check(root, point=(-1, -1))
                nearby.check_focus(current, CHAT)
                if self.device.adb_device.shell2(["input", "keyevent", "4"], timeout=5).returncode:
                    fail("screen_mismatch", "无法安全返回陌陌消息页")
                for _ in range(6):
                    time.sleep(0.2)
                    if self.current().get("activity") != CHAT:
                        break
            time.sleep(0.3)
        return changed

    def restart_ui(self, tab, restart=True):
        from momo_nearby import MomoNearby
        self.preflight()
        app = self.current()
        nearby = MomoNearby(self)
        if restart or app.get("package") != PACKAGE or app.get("activity") != INBOX:
            self.device.app_stop(PACKAGE)
            self.device.app_start(PACKAGE)
            deadline = time.monotonic() + 9
            while time.monotonic() < deadline:
                app = self.current()
                if app.get("package") == PACKAGE and app.get("activity") == INBOX:
                    break
                time.sleep(.35)
            else:
                fail("screen_mismatch", "重启陌陌后未能进入主界面")
        try:
            return nearby.navigate(tab)
        except BridgeError as error:
            if not restart and error.code in ("screen_mismatch", "nearby_screen", "nearby_layout"):
                return self.restart_ui(tab)
            raise

    def open_directory_chat(self, alias, fingerprint, *, watching=False):
        from momo_nearby import MomoNearby, app_root, popup_check, rectangle, contains, read_stable

        def visible_view():
            app, tree, listing = self.inbox_view()
            matched = [(entry, row) for row in listing.findall("node") if
                       (entry := directory_entry(row)) and entry["alias"] == alias]
            if len(matched) > 1:
                fail("contact_mismatch", "找到多个同名会话")
            if matched and matched[0][0]["id"] == fingerprint:
                return app, tree, matched[0][0]

        def locate():
            if view := visible_view():
                return view
            for page in self.directory_pages():
                if any(item["id"] == fingerprint and item["alias"] == alias for item, _ in page):
                    if view := visible_view():
                        return view
                    fail("contact_mismatch", "会话已变化，请重新读取消息列表")
            fail("contact_mismatch", "会话已移出消息目录")

        nearby = MomoNearby(self)
        def open_checked_row():
            app, tree, selected = locate()
            root = app_root(tree)
            listing = single(root, "recyclerview")
            popup_check(root, listing)
            matches = [row for row in listing.findall("node")
                       if (entry := directory_entry(row)) and entry["id"] == fingerprint]
            if len(matches) != 1:
                fail("contact_mismatch", "会话已变化，请重新读取消息列表")
            row = single(matches[0], "item_layout")
            name_label = single(row, "chatlist_item_tv_name")
            if row.get("clickable") != "true" or not contains(rectangle(row), rectangle(name_label)):
                fail("screen_mismatch", "会话的昵称位置无法核对")
            if nearby.press(app, INBOX, root, name_label, require_button=False).returncode:
                fail("screen_mismatch", "没有打开指定会话")
            return selected

        selected = read_stable(open_checked_row, {"nearby_overlay"})
        for _ in range(12):
            time.sleep(.22)
            current = self.current()
            if current.get("package") != PACKAGE:
                fail("screen_mismatch", "会话打开时前台发生变化")
            if current.get("activity") == CHAT:
                break
            if current.get("activity") != INBOX:
                if watching:
                    self.restart_ui("messages")
                fail("unsupported_chat", "不是可核对的一对一私聊")
        else:
            fail("screen_mismatch", "没有进入陌陌私聊")
        return self.snapshot(allow_empty=watching, observed=current), selected["preview"]

    def watched(self, alias, fingerprint, anchor=None):
        if alias in SYSTEM_CONVERSATIONS:
            fail("unsupported_chat", "系统会话无需自动回复")
        view, preview = self.open_directory_chat(alias, fingerprint, watching=True)
        title = unicodedata.normalize("NFKC", view["title"])
        name = unicodedata.normalize("NFKC", alias)
        if title not in (name, f"与{name}对话") or not nodes(view["tree"], "chat_toolbar_avatar"):
            self.leave(view["title"], view["guard"])
            fail("unsupported_chat", "无法核对独立联系人私聊")
        positions = [index for index, key in enumerate(view["keys"]) if key == anchor]
        return {**self.public(view, max(positions) if positions else None),
                "history": [self.message(item) for item in view["messages"] if item["role"] in ("peer", "self")],
                "preview": preview, "visibleKeys": view["keys"]}

    def scan(self, aliases, leave_title, leave_guard):
        changed = self.leave(leave_title, leave_guard)
        found = []
        for name, row in self.find_rows(aliases).items():
            unread = single(row, "chatlist_item_tv_status_new", optional=True) is not None
            preview = preview_text(row)
            found.append({"alias": name, "unread": unread, "preview": digest(preview)})
        return {"sessions": found, "changed": changed}

    def sent_preview(self, alias, title, guard):
        view = self.snapshot(title)
        if view["guard"] != guard or view["draft"] or view["latest"]["role"] != "self":
            fail("send_uncertain", "返回消息页前未能核对发出气泡")
        self.leave(title, guard)
        row = self.find_rows([alias]).get(alias)
        if row is None:
            fail("send_uncertain", "消息页未找到刚发送的会话")
        return {"preview": preview_text(row)}

    def recheck_preview(self, alias, title, guard, expected_draft=None):
        before = self.snapshot(title)
        if (before["guard"] != guard or before["latest"]["role"] != "peer"
                or expected_draft is None and before["draft"]):
            fail("inbound_changed", "来信已变化，无法再次校对消息正文")
        verify_draft(before["draft"], expected_draft)
        self.leave(title, guard)
        preview = self.open(alias, False)
        after = self.snapshot(title)
        if after["guard"] != guard or expected_draft is None and after["draft"]:
            fail("inbound_changed", "切回会话时来信已变化")
        verify_draft(after["draft"], expected_draft)
        return {"preview": preview}

    def open(self, alias, require_unread):
        row = self.find_rows([alias]).get(alias)
        if row is None:
            fail("contact_mismatch", "在陌陌消息页找不到唯一的已登记会话")
        return self.open_row(alias, directory_entry(row)["id"], require_unread)

    def open_row(self, alias, fingerprint, require_unread=False):
        row = self.visible_rows([alias]).get(alias)
        if row is None or directory_entry(row)["id"] != fingerprint:
            fail("contact_mismatch", "会话列表已更新，请重新扫描后再打开该会话")
        if require_unread and single(row, "chatlist_item_tv_status_new", optional=True) is None:
            fail("unread_changed", "此会话的未读标记已更新，正在重新核对")
        preview = preview_text(row)
        self.foreground(INBOX)
        if self.tap(single(row, "item_layout")).returncode:
            fail("screen_mismatch", "未能打开指定的陌陌会话")
        for _ in range(10):
            app = self.current()
            if app.get("package") != PACKAGE:
                break
            if app.get("activity") == CHAT:
                return preview
            time.sleep(0.2)
        fail("screen_mismatch", "陌陌未进入指定的私聊界面")

    def snapshot(self, expected_title=None, *, allow_empty=False, activity=CHAT, observed=None):
        app, tree = self.tree(activity, observed)
        title = label(single(tree, "chat_greet_name" if activity == GREET else "chat_user_name"))
        if not title or (expected_title is not None and title != expected_title):
            fail("contact_mismatch", "陌陌私聊标题与启动时登记的对象不一致")
        editor = single(tree, EDITOR)
        if editor.get("class") != "android.widget.EditText" or editor.get("enabled") != "true":
            fail("draft_unverified", "陌陌输入框当前不可核对")
        draft = input_text(editor.get("text"), activity)
        if activity == GREET and draft and draft == editor.get("hint") and not nodes(tree, SEND):
            draft = ""
        listing = single(tree, "message_chat_recycler_view")
        rows = nodes(listing, "message_root")[-7:]
        if not rows and not allow_empty:
            fail("messages_unverified", "当前陌陌私聊没有可核对的消息")
        image = self.device.adb_device.screenshot(error_ok=False) if rows else None
        if self.foreground(activity) != app:
            fail("screen_mismatch", "截图时陌陌前台发生变化")
        messages = []
        for row in rows:
            peer = nodes(row, "message_layout_rightcontainer")
            own = nodes(row, "message_layout_leftcontainer")
            role = "peer" if peer and not own else "self" if own and not peer else "unknown"
            bubble = single(row, "message_tv_layouttextview", optional=True)
            tile = crop(image, bubble) if bubble is not None else None
            body = label(bubble) or (bubble.get("content-desc", "") if bubble is not None else "")
            signature = ([role, tile.size, sha256(tile.tobytes()).hexdigest(), body] if tile is not None
                         else [role, body, bool(bubble is not None)])
            media = None
            if role != "unknown" and not body and tile is None:
                media = crop(image, (peer or own)[0], media=True) or crop(image, row, media=True)
            if media is not None:
                signature.extend([media.size, sha256(media.tobytes()).hexdigest()])
            messages.append({"role": role, "key": digest(signature), "body": body, "tile": tile,
                             "verified": role != "unknown" and bool(body or tile is not None or media is not None)})
        keys = [m["key"] for m in messages]
        for index, message in enumerate(messages):
            message["event"] = digest(keys[max(0, index - 3):index + 1])
        anchors = [m["key"] for m in messages if m["verified"]]
        latest = messages[-1] if messages else {"role": "unknown", "event": digest([]), "body": "", "tile": None}
        return {"title": title, "draft": draft, "keys": keys, "latest": latest, "pid": app.get("pid"),
                "anchors": anchors[-3:], "messages": messages, "guard": digest([title, app.get("pid"), keys[-3:]]),
                "tree": tree, "editor": editor}

    @staticmethod
    def message(message):
        tile = message["tile"]
        return {**{key: message[key] for key in ("role", "event", "body")},
                "verified": message.get("verified", False),
                "png": text_tile(tile) if not message["body"] and tile is not None else None}

    def public(self, view, after=None):
        latest = self.message(view["latest"])
        result = {**{key: view[key] for key in ("title", "draft", "pid", "anchors", "guard")}, "latest": latest}
        if after is not None:
            result["incoming"] = [self.message(item) for item in view["messages"][after + 1:-1]
                                  if item["role"] == "peer"][-2:] + ([latest] if latest["role"] == "peer" else [])
        return result

    def read(self, alias, title, anchors, require_unread):
        preview = self.open(alias, require_unread=require_unread)
        view = self.snapshot(title)
        expected = anchors[-2:]
        visible = [(index, item["key"]) for index, item in enumerate(view["messages"]) if item["verified"]]
        overlap = [visible[index + len(expected) - 1][0] for index in range(len(visible) - len(expected) + 1)
                   if expected and [item[1] for item in visible[index:index + len(expected)]] == expected]
        if anchors and not overlap:
            fail("contact_mismatch", "陌陌会话缺少与上次一致的消息锚点，已暂停发送")
        return {**self.public(view, max(overlap) if overlap else None), "preview": preview}

    def send(self, title, guard, draft, require_peer=True, *, first_message=False,
             protect=None, activity=CHAT, expected_draft=None):
        from momo_nearby import MomoNearby, read_stable
        transient = {"nearby_overlay", "keyboard_busy"}
        before = self.snapshot(title, allow_empty=first_message, activity=activity)
        if first_message and before["keys"]:
            fail("nearby_existing_chat", "这段私聊已有消息，请从原会话继续")
        verify_draft(before["draft"], expected_draft)
        def same_rows(reference, other):
            count = min(len(reference["keys"]), len(other["keys"]))
            return (reference["pid"] == other["pid"] and
                    (reference["keys"][-count:] == other["keys"][-count:] if count
                     else not reference["keys"] and not other["keys"]))

        def read_ready(view=None):
            if view is None:
                view = self.snapshot(title, allow_empty=first_message, activity=activity)
            if protect is not None:
                if MomoNearby(self).dismiss_keyboard(view["tree"], view["pid"], activity):
                    view = self.snapshot(title, allow_empty=first_message, activity=activity)
            return view

        first_view = before
        def prepare_editor():
            nonlocal first_view
            initial, first_view = first_view, None
            ready = read_ready(initial)
            if guard not in (before["guard"], ready["guard"]) or (require_peer and ready["latest"]["role"] != "peer"):
                fail("inbound_changed", "来信在生成期间发生变化，未点击发送")
            if not same_rows(before, ready):
                fail("inbound_changed", "输入法收起后会话已变化")
            verify_draft(ready["draft"], expected_draft)
            if protect is not None:
                protect(ready["tree"], ready["editor"], ready["pid"])
            return ready

        before = read_stable(prepare_editor, transient)
        editor = self.device(packageName=PACKAGE, resourceId=PREFIX + EDITOR, className="android.widget.EditText")
        if editor.count != 1:
            fail("draft_unverified", "陌陌输入框无法唯一定位")
        if expected_draft is not None:
            verify_draft(input_text(editor.get_text(timeout=1), activity), expected_draft)
        self.foreground(activity)

        def verify_filled(view):
            if not same_rows(before, view):
                fail("inbound_changed", "来信已变化，未点击发送")
            if view["draft"] != draft:
                fail("draft_changed" if expected_draft is not None else "draft_unverified",
                     "输入框内容已变化，未点击发送")

        try:
            editor.set_text(draft, timeout=2)

            def prepare_send():
                current = read_ready()
                verify_filled(current)
                button = single(current["tree"], SEND, optional=True)
                if button is None or button.get("enabled") != "true" or "发送" not in (label(button), button.get("content-desc")):
                    fail("send_control_missing", "无法核对陌陌发送按钮")
                if protect is not None:
                    protect(current["tree"], button, current["pid"])
                return current, button

            current, button = read_stable(prepare_send, transient | {"send_control_missing"}, attempts=4)
            self.foreground(activity)
        except Exception:
            # Restore the previous text only while the exact automated text still occupies this composer.
            if protect is not None:
                try:
                    own = self.snapshot(title, allow_empty=first_message, activity=activity)
                    if own["draft"] == draft and same_rows(before, own):
                        protect(own["tree"], own["editor"], own["pid"])
                        editor.set_text(before["draft"], timeout=2)
                except Exception:
                    pass
            raise
        try:
            if self.tap(button).returncode:
                raise RuntimeError("tap not acknowledged")
            for _ in range(6):
                time.sleep(0.4)
                after_activity = activity
                after_title = title
                app = self.current()
                if activity == GREET and app.get("package") == PACKAGE and app.get("activity") == CHAT:
                    after_activity = CHAT
                    after_title = None
                after = self.snapshot(after_title, allow_empty=first_message, activity=after_activity, observed=app)
                if after["title"] not in (title, f"与{title}对话"):
                    fail("contact_mismatch", "发送后手机打开了另一段会话")
                previous = (len(after["keys"]) >= 2 and after["keys"][-2] == current["keys"][-1]
                            if current["keys"] else first_message and len(after["keys"]) == 1)
                if (not after["draft"] and after["pid"] == current["pid"] and after["latest"]["role"] == "self"
                        and previous and after["guard"] != current["guard"]):
                    receipt = {**self.public(after), "activity": after_activity}
                    if first_message:
                        receipt["submitted"] = current["draft"]
                    return receipt
        except Exception as failure:
            raise BridgeError("send_uncertain", "陌陌发送动作已执行，结果待核对", uncertain=True) from failure
        raise BridgeError("send_uncertain", "陌陌发送动作已执行，结果待核对", uncertain=True)


def operate_momo(payload, connect):
    serial = payload.get("device")
    if not isinstance(serial, str) or not USB_SERIAL.fullmatch(serial) or "._adb" in serial:
        fail("invalid_device", "请通过 USB 连接已授权的实体安卓手机")
    try:
        device = connect(serial)
    except RemoteDisconnected:
        time.sleep(0.45)
        device = connect(serial)
    bridge = Momo(device)
    action = payload.get("action")
    if action in ("prepare", "restart"):
        return bridge.restart_ui(payload.get("tab", "messages"), restart=action == "restart")
    if action == "watchDirectory":
        title = payload.get("leaveTitle")
        guard = payload.get("leaveGuard")
        result = bridge.directory(clean_input(title, 80) if title else None, clean_input(guard, 64) if guard else None)
        result["items"] = [row for row in result["items"] if row["alias"] not in SYSTEM_CONVERSATIONS]
        return result
    if action == "openWatched":
        anchor = payload.get("anchor")
        if anchor is not None and (not isinstance(anchor, str) or not re.fullmatch(r"[a-f0-9]{64}", anchor)):
            fail("invalid_request", "陌陌监控锚点无效")
        return bridge.watched(clean_input(payload.get("alias"), 80), clean_input(payload.get("fingerprint"), 64), anchor)
    if action in ("nearbyList", "nearbyOpen", "nearbyGreet", "nearbyNavigate", "nearbyReturnProfile"):
        from momo_nearby import MomoNearby
        nearby = MomoNearby(bridge)
        if action == "nearbyList":
            return nearby.listing(payload.get("refresh") is True)
        if action == "nearbyNavigate":
            bridge.preflight()
            origin = payload.get("origin")
            if origin is not None:
                if not isinstance(origin, dict):
                    fail("invalid_request", "陌陌返回参数无效")
                origin = {key: clean_input(origin.get(key), 120)
                          for key in ("activity", "title", "guard", "identity", "alias")}
            return nearby.navigate(payload.get("tab"), origin)
        guard = clean_input(payload.get("guard"), 64)
        if action == "nearbyOpen":
            return nearby.open_profile(guard, clean_input(payload.get("fingerprint"), 64))
        if action == "nearbyReturnProfile":
            bridge.preflight()
            return nearby.return_profile(clean_input(payload.get("alias"), 60),
                                         clean_input(payload.get("identity"), 64), guard)
        mode = payload.get("mode")
        if mode not in ("text", "native"):
            fail("invalid_request", "陌陌打招呼方式有误")
        draft = clean_input(payload.get("draft"), 120)
        return nearby.greet(guard, clean_input(payload.get("identity"), 64),
                            clean_input(payload.get("alias"), 60), draft, mode=mode)
    if action in ("directory", "history"):
        title = payload.get("leaveTitle")
        guard = payload.get("leaveGuard")
        leave = (clean_input(title, 80) if title else None, clean_input(guard, 64) if guard else None)
        if action == "directory":
            return bridge.directory(*leave)
        return bridge.history(clean_input(payload.get("alias"), 80), clean_input(payload.get("fingerprint"), 64), *leave)
    if action == "preflight":
        bridge.preflight()
        if not payload.get("receiverTitle"):
            bridge.inbox()
            return {}
    if action in ("preflight", "receiver"):
        title = clean_input(payload.get("receiverTitle"), 80)
        return bridge.public(bridge.snapshot(title))
    if action == "scan":
        aliases = payload.get("aliases")
        if not isinstance(aliases, list) or not 1 <= len(aliases) <= 10:
            fail("invalid_request", "请选择 1 到 10 个已登记的陌陌会话")
        title = payload.get("leaveTitle")
        guard = payload.get("leaveGuard")
        return bridge.scan([clean_input(name, 80) for name in aliases], clean_input(title, 80) if title else None,
                           clean_input(guard, 64) if guard else None)
    if action in ("bind", "read"):
        alias = clean_input(payload.get("alias"), 80)
        if action == "bind":
            return bridge.read(alias, None, [], False)
        anchors = payload.get("anchors")
        if (not isinstance(anchors, list) or not 1 <= len(anchors) <= 3
                or any(not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key) for key in anchors)):
            fail("invalid_request", "陌陌会话缺少可验证的消息锚点")
        return bridge.read(alias, clean_input(payload.get("title"), 80), anchors, payload.get("force") is not True)
    if action in ("send", "historySend"):
        from momo_nearby import MomoNearby
        return bridge.send(clean_input(payload.get("title"), 80), clean_input(payload.get("guard"), 64),
                           clean_input(payload.get("draft"), 500), require_peer=action == "send",
                           protect=MomoNearby(bridge).protect_chat,
                           expected_draft=draft_hash(payload) if action == "send" else None)
    if action == "sentPreview":
        return bridge.sent_preview(clean_input(payload.get("alias"), 80), clean_input(payload.get("title"), 80),
                                   clean_input(payload.get("guard"), 64))
    if action == "recheckPreview":
        return bridge.recheck_preview(clean_input(payload.get("alias"), 80), clean_input(payload.get("title"), 80),
                                      clean_input(payload.get("guard"), 64), draft_hash(payload))
    fail("invalid_request", "未知的陌陌操作")
