#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
বৌদ্ধ বিহার ডিরেক্টরি — Telegram বট

শুধু Python standard library ব্যবহার করে, কোনো pip প্যাকেজ লাগে না।
তথ্য আসে Google Sheet থেকে (gviz CSV), ৬ ঘণ্টা পরপর হালনাগাদ হয়।
Long polling পদ্ধতিতে চলে — webhook সেটআপ লাগে না।

Environment variables:
  TELEGRAM_BOT_TOKEN - BotFather থেকে পাওয়া বটের টোকেন (অবশ্যই লাগবে)
  PORT               - থাকলে ছোট্ট health-check সার্ভারও চলবে (Render-এর জন্য)
"""

import csv
import html
import io
import json
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SHEET_ID = "1R9cKa79Pcv3K-2vQC_-MBZwxSjCh_ewRqFwM-0RPNEU"
SHEET_TAB = "বিহার"
CSV_URL = (
    "https://docs.google.com/spreadsheets/d/" + SHEET_ID
    + "/gviz/tq?tqx=out:csv&sheet=" + urllib.parse.quote(SHEET_TAB)
)
CACHE_SECONDS = 6 * 60 * 60  # ৬ ঘণ্টা
PAGE_SIZE = 8                # এক পেজে কয়টি বিহার দেখাবে
DISTRICT_PAGE_SIZE = 12      # এক পেজে কয়টি জেলা বাটন

# কলামের ক্রম (শিটের ১৮ কলাম)
# 0 নাম | 1 বিভাগ | 2 জেলা | 3 উপজেলা | 4 ইউনিয়ন | 5 গ্রাম | 6 প্রতিষ্ঠা সাল
# 7 ছবি | 8-10 ভিক্ষু১ | 11-13 ভিক্ষু২ | 14-16 ভিক্ষু৩ | 17 Maps লিংক

_cache = {"rows": [], "loaded_at": 0.0}
_cache_lock = threading.Lock()

# পেজিনেশন/বাটনের জন্য সার্চ মনে রাখা: token -> (kind, query)
# (Telegram callback_data মাত্র ৬৪ বাইট, তাই পুরো প্রশ্ন বাটনে রাখা যায় না)
_sessions = {}
_session_counter = [0]
_session_lock = threading.Lock()


def _new_session(kind, query):
    with _session_lock:
        _session_counter[0] += 1
        token = str(_session_counter[0])
        _sessions[token] = (kind, query)
        # পুরনো সেশন ছেঁটে ফেলা, যাতে মেমরি না বাড়ে
        if len(_sessions) > 500:
            for old in list(_sessions)[:200]:
                _sessions.pop(old, None)
        return token


def normalize(text):
    """বাংলা বানানের ছোটখাটো পার্থক্য (য়/য, ড়/ড, বাড়তি স্পেস) মিলিয়ে দেয়।"""
    if not text:
        return ""
    t = str(text).strip().lower()
    t = t.replace("য়", "য").replace("ড়", "ড").replace("ঢ়", "ঢ")
    t = t.replace("়", "")
    t = t.replace("‌", "").replace("‍", "")
    return " ".join(t.split())


_BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")
_EN_DIGITS = str.maketrans("0123456789", "০১২৩৪৫৬৭৮৯")


def bn_num(n):
    """সংখ্যা বাংলা অঙ্কে।"""
    return str(n).translate(_EN_DIGITS)


def digits_only(text):
    """লেখা থেকে শুধু অঙ্ক বের করে (বাংলা অঙ্কও ইংরেজিতে বদলে)।"""
    return re.sub(r"\D", "", str(text or "").translate(_BN_DIGITS))


def load_rows(force=False):
    """শিট থেকে তথ্য নামায়; ক্যাশ তাজা থাকলে ক্যাশই ফেরত দেয়।
    নামাতে ব্যর্থ হলে পুরনো ক্যাশ ফেরত দেয় (খালি হলেও)।"""
    now = time.time()
    with _cache_lock:
        if not force and _cache["rows"] and now - _cache["loaded_at"] < CACHE_SECONDS:
            return _cache["rows"]
    try:
        req = urllib.request.Request(CSV_URL, headers={"User-Agent": "bihar-telegram-bot"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = resp.read().decode("utf-8-sig")
        rows = list(csv.reader(io.StringIO(data)))
        clean = []
        for r in rows[1:]:
            r = (r + [""] * 18)[:18]
            if r[0].strip():
                clean.append([c.strip() for c in r])
        if clean:
            with _cache_lock:
                _cache["rows"] = clean
                _cache["loaded_at"] = now
            return clean
    except Exception as e:
        print("Sheet load failed:", e, flush=True)
    with _cache_lock:
        return _cache["rows"]


# ---------------------------------------------------------------- বার্তা

WELCOME = (
    "স্বাগতম! 🙏 <b>বৌদ্ধ বিহার ডিরেক্টরি</b> বটে আপনাকে স্বাগতম।\n\n"
    "বিহার খুঁজতে লিখুন:\n"
    "• বিহারের নাম (পুরো বা আংশিক) — যেমন: বেনুবন\n"
    "• গ্রামের নাম — যেমন: বিলছড়ি\n"
    "• জেলা বা উপজেলার নাম — যেমন: চকরিয়া, রাঙ্গামাটি\n"
    "• ভিক্ষুর নাম\n"
    "• ভিক্ষুর মোবাইল নম্বরের শেষ কয়েকটি অঙ্ক\n\n"
    "নিচের বাটন থেকেও শুরু করতে পারেন।"
)

HELP = (
    "ℹ️ <b>সাহায্য</b>\n\n"
    "• বিহারের নাম, গ্রাম, জেলা, উপজেলা বা ভিক্ষুর নাম লিখে পাঠালেই খুঁজে দেব।\n"
    "• মোবাইল নম্বরের শেষ ৪–৬টি অঙ্ক দিলেও বিহার পাওয়া যাবে।\n"
    "• “জেলা অনুযায়ী” বাটনে জেলার তালিকা থেকে বেছে নেওয়া যায়।\n"
    "• তালিকায় কোনো বিহারের বাটনে চাপ দিলে পুরো বিবরণ আসবে।\n\n"
    "কমান্ড: /start — শুরু, /help — সাহায্য, /district — জেলার তালিকা"
)

NOT_FOUND = (
    "দুঃখিত, এই নামে কোনো বিহার পাওয়া গেল না। 🙏\n\n"
    "এভাবে চেষ্টা করুন:\n"
    "• বিহারের নামের অংশ লিখুন — যেমন: বেনুবন\n"
    "• গ্রামের নাম লিখুন — যেমন: বিলছড়ি\n"
    "• জেলা/উপজেলার নাম লিখুন — যেমন: চকরিয়া, খাগড়াছড়ি"
)

GREETINGS = {
    "হাই", "হ্যালো", "হেলো", "হেল্লো", "নমস্কার", "স্বাগতম", "আসসালামু আলাইকুম",
    "আসসালামুআলাইকুম", "সালাম", "শুভ সকাল", "শুভ সন্ধ্যা",
    "hi", "hello", "hey", "start", "শুরু",
}
HELP_WORDS = {"সাহায্য", "help", "নির্দেশনা"}


def esc(text):
    return html.escape(str(text or ""), quote=False)


def format_detail(r):
    lines = ["🛕 <b>" + esc(r[0]) + "</b>"]
    place = []
    if r[5]:
        place.append("গ্রাম: " + esc(r[5]))
    if r[4]:
        place.append("ইউনিয়ন: " + esc(r[4]))
    if r[3]:
        place.append("উপজেলা: " + esc(r[3]))
    if r[2]:
        place.append("জেলা: " + esc(r[2]))
    if r[1]:
        place.append("বিভাগ: " + esc(r[1]))
    if place:
        lines.append("\n".join(place))
    if r[6]:
        lines.append("প্রতিষ্ঠা: " + esc(r[6]))
    for i in (8, 11, 14):
        name, title, mobile = r[i], r[i + 1], r[i + 2]
        if name or mobile:
            s = "🙏 ভিক্ষু: " + esc(name or "—")
            if title:
                s += " (" + esc(title) + ")"
            if mobile:
                s += "\n📞 মোবাইল: " + esc(mobile)
            lines.append(s)
    if r[17]:
        lines.append('📍 <a href="' + html.escape(r[17], quote=True) + '">Google Maps-এ দেখুন</a>')
    return "\n\n".join(lines)


# ---------------------------------------------------------------- খোঁজা

def search(query):
    """প্রশ্ন অনুযায়ী (index, row) জোড়ার তালিকা ফেরত দেয়।"""
    rows = load_rows()
    q_raw = (query or "").strip()
    q = normalize(q_raw)
    if not q or not rows:
        return []

    # মোবাইল নম্বর দিয়ে খোঁজা: শুধু অঙ্ক, কমপক্ষে ৪টি
    d = digits_only(q_raw)
    if d and len(d) >= 4 and not re.search(r"[^\d\s+\-০-৯]", q_raw):
        tail = d[-6:] if len(d) > 6 else d
        out = []
        for idx, r in enumerate(rows):
            for i in (10, 13, 16):
                if digits_only(r[i]).endswith(tail) or tail in digits_only(r[i]):
                    out.append((idx, r))
                    break
        return out

    # জেলা বা উপজেলার নাম হুবহু মিললে সেই এলাকার সব বিহার
    area = [(i, r) for i, r in enumerate(rows)
            if normalize(r[2]) == q or normalize(r[3]) == q]
    if area:
        return area

    # নাম/গ্রাম/ইউনিয়ন/ভিক্ষুর নামে আংশিক মিল
    def hit(r):
        fields = [r[0], r[5], r[4], r[8], r[11], r[14]]
        return any(q in normalize(f) for f in fields if f)

    matches = [(i, r) for i, r in enumerate(rows) if hit(r)]
    exact = [(i, r) for i, r in matches if normalize(r[0]) == q]
    if len(exact) == 1:
        return exact
    return matches


def districts():
    """(জেলার নাম, বিহার সংখ্যা) তালিকা, সংখ্যা অনুযায়ী বড় থেকে ছোট।"""
    counts = {}
    for r in load_rows():
        if r[2]:
            counts[r[2]] = counts.get(r[2], 0) + 1
    return sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))


# ---------------------------------------------------------------- বাটন

def main_keyboard():
    return {"inline_keyboard": [
        [{"text": "🔍 বিহার খুঁজুন", "callback_data": "menu:search"}],
        [{"text": "🗺 জেলা অনুযায়ী", "callback_data": "menu:district"},
         {"text": "ℹ️ সাহায্য", "callback_data": "menu:help"}],
    ]}


def results_message(query, page=0):
    """(লেখা, বাটন) — ফলাফলের এক পেজ। ফল না থাকলে (NOT_FOUND, None)।"""
    matches = search(query)
    if not matches:
        return NOT_FOUND, None
    if len(matches) == 1:
        return format_detail(matches[0][1]), None

    total_pages = (len(matches) + PAGE_SIZE - 1) // PAGE_SIZE
    page = max(0, min(page, total_pages - 1))
    chunk = matches[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    token = _new_session("search", query)

    text = ("“" + esc(query) + "” দিয়ে মোট <b>" + bn_num(len(matches)) +
            "টি</b> বিহার পাওয়া গেছে (পেজ " + bn_num(page + 1) + "/" +
            bn_num(total_pages) + ")।\nবিস্তারিত জানতে বিহারটির বাটনে চাপ দিন:")
    buttons = []
    for idx, r in chunk:
        loc = ", ".join(x for x in (r[5], r[3]) if x)
        label = r[0] + (" — " + loc if loc else "")
        buttons.append([{"text": label[:60], "callback_data": "detail:" + str(idx)}])
    nav = []
    if page > 0:
        nav.append({"text": "⬅ আগের", "callback_data": "page:" + token + ":" + str(page - 1)})
    if page < total_pages - 1:
        nav.append({"text": "পরের ➡", "callback_data": "page:" + token + ":" + str(page + 1)})
    if nav:
        buttons.append(nav)
    return text, {"inline_keyboard": buttons}


def districts_message(page=0):
    ds = districts()
    if not ds:
        return "দুঃখিত, এই মুহূর্তে তথ্য লোড করা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন। 🙏", None
    total_pages = (len(ds) + DISTRICT_PAGE_SIZE - 1) // DISTRICT_PAGE_SIZE
    page = max(0, min(page, total_pages - 1))
    chunk = ds[page * DISTRICT_PAGE_SIZE:(page + 1) * DISTRICT_PAGE_SIZE]
    buttons = []
    row = []
    for name, count in chunk:
        token = _new_session("district", name)
        row.append({"text": name + " (" + bn_num(count) + ")",
                    "callback_data": "district:" + token})
        if len(row) == 2:
            buttons.append(row)
            row = []
    if row:
        buttons.append(row)
    nav = []
    if page > 0:
        nav.append({"text": "⬅ আগের", "callback_data": "districts:" + str(page - 1)})
    if page < total_pages - 1:
        nav.append({"text": "পরের ➡", "callback_data": "districts:" + str(page + 1)})
    if nav:
        buttons.append(nav)
    text = ("🗺 <b>জেলা অনুযায়ী বিহার</b> (পেজ " + bn_num(page + 1) + "/" +
            bn_num(total_pages) + ")\nজেলার বাটনে চাপ দিলে সেই জেলার বিহারের তালিকা আসবে:")
    return text, {"inline_keyboard": buttons}


# ---------------------------------------------------------------- Telegram API

class TelegramAPI:
    def __init__(self, token):
        self.base = "https://api.telegram.org/bot" + token + "/"

    def call(self, method, payload):
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            self.base + method, data=data,
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=70) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def send(self, chat_id, text, keyboard=None):
        payload = {"chat_id": chat_id, "text": text, "parse_mode": "HTML",
                   "disable_web_page_preview": True}
        if keyboard:
            payload["reply_markup"] = keyboard
        return self.call("sendMessage", payload)

    def edit(self, chat_id, message_id, text, keyboard=None):
        payload = {"chat_id": chat_id, "message_id": message_id, "text": text,
                   "parse_mode": "HTML", "disable_web_page_preview": True}
        if keyboard:
            payload["reply_markup"] = keyboard
        return self.call("editMessageText", payload)

    def answer_callback(self, callback_id):
        try:
            self.call("answerCallbackQuery", {"callback_query_id": callback_id})
        except Exception:
            pass


def handle_message(api, message):
    chat_id = (message.get("chat") or {}).get("id")
    text = (message.get("text") or "").strip()
    if chat_id is None:
        return
    if not text:
        api.send(chat_id, WELCOME, main_keyboard())
        return
    low = normalize(text)
    if text.startswith("/start") or low in GREETINGS:
        api.send(chat_id, WELCOME, main_keyboard())
    elif text.startswith("/help") or low in HELP_WORDS:
        api.send(chat_id, HELP, main_keyboard())
    elif text.startswith("/district"):
        t, kb = districts_message(0)
        api.send(chat_id, t, kb)
    else:
        if not load_rows():
            api.send(chat_id, "দুঃখিত, এই মুহূর্তে তথ্য লোড করা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন। 🙏")
            return
        t, kb = results_message(text, 0)
        api.send(chat_id, t, kb)


def handle_callback(api, callback):
    api.answer_callback(callback.get("id"))
    data = callback.get("data") or ""
    message = callback.get("message") or {}
    chat_id = (message.get("chat") or {}).get("id")
    message_id = message.get("message_id")
    if chat_id is None:
        return

    def show(text, keyboard=None):
        # আগের বার্তাটাই বদলে দাও; না পারলে নতুন বার্তা পাঠাও
        try:
            api.edit(chat_id, message_id, text, keyboard)
        except Exception:
            api.send(chat_id, text, keyboard)

    if data == "menu:search":
        show("🔍 বিহারের নাম, গ্রাম, জেলা, উপজেলা, ভিক্ষুর নাম — অথবা মোবাইল "
             "নম্বরের শেষ কয়েকটি অঙ্ক লিখে পাঠান।\nযেমন: বেনুবন / বিলছড়ি / চকরিয়া")
    elif data == "menu:help":
        show(HELP, main_keyboard())
    elif data == "menu:district":
        t, kb = districts_message(0)
        show(t, kb)
    elif data.startswith("districts:"):
        t, kb = districts_message(int(data.split(":", 1)[1]))
        show(t, kb)
    elif data.startswith("district:"):
        session = _sessions.get(data.split(":", 1)[1])
        if session:
            t, kb = results_message(session[1], 0)
            show(t, kb)
    elif data.startswith("page:"):
        _, token, page = data.split(":", 2)
        session = _sessions.get(token)
        if session:
            t, kb = results_message(session[1], int(page))
            show(t, kb)
    elif data.startswith("detail:"):
        rows = load_rows()
        idx = int(data.split(":", 1)[1])
        if 0 <= idx < len(rows):
            api.send(chat_id, format_detail(rows[idx]))


def handle_update(api, update):
    if "message" in update:
        handle_message(api, update["message"])
    elif "callback_query" in update:
        handle_callback(api, update["callback_query"])


# ---------------------------------------------------------------- চালানো

def health_server(port):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = b"Bihar Directory Telegram Bot is running"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


def main():
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise SystemExit("TELEGRAM_BOT_TOKEN environment variable বসানো হয়নি। "
                         "BotFather থেকে টোকেন নিয়ে বসান (README-BN.md দেখুন)।")
    port = os.environ.get("PORT")
    if port:
        threading.Thread(target=health_server, args=(int(port),), daemon=True).start()

    api = TelegramAPI(token)
    rows = load_rows(force=True)
    print("Loaded", len(rows), "viharas. Bot polling শুরু হলো।", flush=True)

    offset = 0
    while True:
        try:
            result = api.call("getUpdates", {"offset": offset, "timeout": 50})
            for update in result.get("result", []):
                offset = update["update_id"] + 1
                try:
                    handle_update(api, update)
                except Exception as e:
                    print("Update handle failed:", e, flush=True)
        except Exception as e:
            print("Polling error:", e, flush=True)
            time.sleep(5)


if __name__ == "__main__":
    main()
