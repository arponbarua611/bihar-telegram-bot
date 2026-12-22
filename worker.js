// বৌদ্ধ বিহার ডিরেক্টরি — Telegram বট (Cloudflare Workers, webhook সংস্করণ)
//
// Python সংস্করণের (../bot.py) একই সার্চ লজিক ও বাংলা UI, কিন্তু long polling-এর
// বদলে webhook: Telegram নিজে এই Worker-এ update পাঠায়, তাই কোনো সার্ভার
// সারাক্ষণ চালু রাখতে হয় না। Cloudflare Workers ফ্রি প্ল্যানেই চলে, কার্ড লাগে না।
//
// Secrets (Worker-এর Settings → Variables and Secrets-এ বসাতে হবে):
//   TELEGRAM_BOT_TOKEN  BotFather থেকে পাওয়া টোকেন (অবশ্যই লাগবে)
//   WEBHOOK_SECRET      নিজের বানানো লম্বা গোপন লেখা (setWebhook-এর secret_token;
//                       বসালে প্রতিটি webhook অনুরোধে মিলিয়ে দেখা হয়)
//
// তথ্য আসে Google Sheet থেকে (gviz CSV)। ক্যাশ: isolate মেমরি + Cache API,
// ৬ ঘণ্টা TTL — শিটে নতুন বিহার যোগ হলে সর্বোচ্চ ৬ ঘণ্টার মধ্যে বটে আসবে।

const SHEET_ID = "1R9cKa79Pcv3K-2vQC_-MBZwxSjCh_ewRqFwM-0RPNEU";
const SHEET_TAB = "বিহার";
const CSV_URL =
  "https://docs.google.com/spreadsheets/d/" + SHEET_ID +
  "/gviz/tq?tqx=out:csv&sheet=" + encodeURIComponent(SHEET_TAB);
const CACHE_SECONDS = 6 * 60 * 60; // ৬ ঘণ্টা
const PAGE_SIZE = 8;               // এক পেজে কয়টি বিহার
const DISTRICT_PAGE_SIZE = 12;     // এক পেজে কয়টি জেলা বাটন

// কলামের ক্রম (শিটের ১৮ কলাম)
// 0 নাম | 1 বিভাগ | 2 জেলা | 3 উপজেলা | 4 ইউনিয়ন | 5 গ্রাম | 6 প্রতিষ্ঠা সাল
// 7 ছবি | 8-10 ভিক্ষু১ | 11-13 ভিক্ষু২ | 14-16 ভিক্ষু৩ | 17 Maps লিংক

// ------------------------------------------------------------------ ক্যাশ

let memCache = { rows: [], loadedAt: 0 };

export function _resetCache() { // শুধু পরীক্ষার জন্য
  memCache = { rows: [], loadedAt: 0 };
}

function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field); field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function loadRows() {
  const now = Date.now();
  if (memCache.rows.length && now - memCache.loadedAt < CACHE_SECONDS * 1000) {
    return memCache.rows;
  }
  try {
    let text = null;
    const cache = (typeof caches !== "undefined" && caches.default) || null;
    const cacheKey = new Request(CSV_URL);
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) text = await hit.text();
    }
    if (text === null) {
      const resp = await fetch(CSV_URL, {
        headers: { "User-Agent": "bihar-telegram-bot-worker" },
      });
      if (!resp.ok) throw new Error("sheet HTTP " + resp.status);
      text = await resp.text();
      if (cache) {
        await cache.put(cacheKey, new Response(text, {
          headers: { "Cache-Control": "public, max-age=" + CACHE_SECONDS },
        }));
      }
    }
    const clean = [];
    for (const r of parseCSV(text.replace(/^﻿/, "")).slice(1)) {
      const cells = (r.concat(Array(18).fill(""))).slice(0, 18)
        .map((c) => (c || "").trim());
      if (cells[0]) clean.push(cells);
    }
    if (clean.length) {
      memCache = { rows: clean, loadedAt: now };
      return clean;
    }
  } catch (e) {
    console.log("Sheet load failed:", e && e.message);
  }
  return memCache.rows; // পুরনো ক্যাশ (খালি হলেও)
}

// ------------------------------------------------------------------ সহায়ক

export function normalize(text) {
  if (!text) return "";
  let t = String(text).trim().toLowerCase();
  t = t.replaceAll("য়", "য").replaceAll("ড়", "ড").replaceAll("ঢ়", "ঢ");
  t = t.replaceAll("\u09df", "\u09af").replaceAll("\u09dc", "\u09a1").replaceAll("\u09dd", "\u09a2");
  t = t.replaceAll("়", "");
  t = t.replaceAll("‌", "").replaceAll("‍", "");
  return t.split(/\s+/).filter(Boolean).join(" ");
}

const BN_TO_EN = { "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
                   "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9" };
const EN_TO_BN = Object.fromEntries(
  Object.entries(BN_TO_EN).map(([k, v]) => [v, k]));

function bnNum(n) {
  return String(n).replace(/[0-9]/g, (d) => EN_TO_BN[d]);
}

function digitsOnly(text) {
  return String(text || "")
    .replace(/[০-৯]/g, (d) => BN_TO_EN[d])
    .replace(/\D/g, "");
}

function esc(text) {
  return String(text || "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escAttr(text) {
  return esc(text).replaceAll('"', "&quot;");
}

// ------------------------------------------------------------------ বার্তা

const WELCOME =
  "স্বাগতম! 🙏 <b>বৌদ্ধ বিহার ডিরেক্টরি</b> বটে আপনাকে স্বাগতম।\n\n" +
  "বিহার খুঁজতে লিখুন:\n" +
  "• বিহারের নাম (পুরো বা আংশিক) — যেমন: বেনুবন\n" +
  "• গ্রামের নাম — যেমন: বিলছড়ি\n" +
  "• জেলা বা উপজেলার নাম — যেমন: চকরিয়া, রাঙ্গামাটি\n" +
  "• ভিক্ষুর নাম\n" +
  "• ভিক্ষুর মোবাইল নম্বরের শেষ কয়েকটি অঙ্ক\n\n" +
  "নিচের বাটন থেকেও শুরু করতে পারেন।";

const HELP =
  "ℹ️ <b>সাহায্য</b>\n\n" +
  "• বিহারের নাম, গ্রাম, জেলা, উপজেলা বা ভিক্ষুর নাম লিখে পাঠালেই খুঁজে দেব।\n" +
  "• মোবাইল নম্বরের শেষ ৪–৬টি অঙ্ক দিলেও বিহার পাওয়া যাবে।\n" +
  "• “জেলা অনুযায়ী” বাটনে জেলার তালিকা থেকে বেছে নেওয়া যায়।\n" +
  "• তালিকায় কোনো বিহারের বাটনে চাপ দিলে পুরো বিবরণ আসবে।\n\n" +
  "কমান্ড: /start — শুরু, /help — সাহায্য, /district — জেলার তালিকা";

const NOT_FOUND =
  "দুঃখিত, এই নামে কোনো বিহার পাওয়া গেল না। 🙏\n\n" +
  "এভাবে চেষ্টা করুন:\n" +
  "• বিহারের নামের অংশ লিখুন — যেমন: বেনুবন\n" +
  "• গ্রামের নাম লিখুন — যেমন: বিলছড়ি\n" +
  "• জেলা/উপজেলার নাম লিখুন — যেমন: চকরিয়া, খাগড়াছড়ি";

const LOAD_FAIL =
  "দুঃখিত, এই মুহূর্তে তথ্য লোড করা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন। 🙏";

const GREETINGS = new Set([
  "হাই", "হ্যালো", "হেলো", "হেল্লো", "নমস্কার", "স্বাগতম", "আসসালামু আলাইকুম",
  "আসসালামুআলাইকুম", "সালাম", "শুভ সকাল", "শুভ সন্ধ্যা",
  "hi", "hello", "hey", "start", "শুরু",
]);
const HELP_WORDS = new Set(["সাহায্য", "help", "নির্দেশনা"]);

export function formatDetail(r) {
  const lines = ["🛕 <b>" + esc(r[0]) + "</b>"];
  const place = [];
  if (r[5]) place.push("গ্রাম: " + esc(r[5]));
  if (r[4]) place.push("ইউনিয়ন: " + esc(r[4]));
  if (r[3]) place.push("উপজেলা: " + esc(r[3]));
  if (r[2]) place.push("জেলা: " + esc(r[2]));
  if (r[1]) place.push("বিভাগ: " + esc(r[1]));
  if (place.length) lines.push(place.join("\n"));
  if (r[6]) lines.push("প্রতিষ্ঠা: " + esc(r[6]));
  for (const i of [8, 11, 14]) {
    const name = r[i], title = r[i + 1], mobile = r[i + 2];
    if (name || mobile) {
      let s = "🙏 ভিক্ষু: " + esc(name || "—");
      if (title) s += " (" + esc(title) + ")";
      if (mobile) s += "\n📞 মোবাইল: " + esc(mobile);
      lines.push(s);
    }
  }
  if (r[17]) {
    lines.push('📍 <a href="' + escAttr(r[17]) + '">Google Maps-এ দেখুন</a>');
  }
  return lines.join("\n\n");
}

// ------------------------------------------------------------------ খোঁজা

export function searchRows(rows, query) {
  const qRaw = (query || "").trim();
  const q = normalize(qRaw);
  if (!q || !rows.length) return [];

  // মোবাইল নম্বর: শুধু অঙ্ক, কমপক্ষে ৪টি (বাংলা অঙ্কও চলবে)
  const d = digitsOnly(qRaw);
  if (d && d.length >= 4 && !/[^\d\s+\-০-৯]/.test(qRaw)) {
    const tail = d.length > 6 ? d.slice(-6) : d;
    const out = [];
    rows.forEach((r, idx) => {
      for (const i of [10, 13, 16]) {
        const num = digitsOnly(r[i]);
        if (num.endsWith(tail) || num.includes(tail)) {
          out.push([idx, r]);
          break;
        }
      }
    });
    return out;
  }

  // জেলা বা উপজেলার নাম হুবহু মিললে সেই এলাকার সব বিহার
  const area = [];
  rows.forEach((r, idx) => {
    if (normalize(r[2]) === q || normalize(r[3]) === q) area.push([idx, r]);
  });
  if (area.length) return area;

  // নাম/গ্রাম/ইউনিয়ন/ভিক্ষুর নামে আংশিক মিল
  const matches = [];
  rows.forEach((r, idx) => {
    const fields = [r[0], r[5], r[4], r[8], r[11], r[14]];
    if (fields.some((f) => f && normalize(f).includes(q))) matches.push([idx, r]);
  });
  const exact = matches.filter(([, r]) => normalize(r[0]) === q);
  return exact.length === 1 ? exact : matches;
}

export function districtList(rows) {
  const counts = new Map();
  for (const r of rows) {
    if (r[2]) counts.set(r[2], (counts.get(r[2]) || 0) + 1);
  }
  // সংখ্যা বড় থেকে ছোট, তারপর নামের ক্রম — সবসময় একই ক্রম (index নির্ভরযোগ্য)
  return [...counts.entries()].sort((a, b) =>
    b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// ------------------------------------------------- callback_data (≤৬৪ বাইট)
// সেশন/মেমরি নেই, তাই অবস্থা বাটনেই বহন করতে হয়:
//   menu:search|help|district   মূল মেনু
//   D:<page>                    জেলার তালিকার পেজ
//   a:<জেলা-index>:<page>       জেলা বেছে তার বিহারের পেজ
//   d:<সারি-index>              বিহারের বিবরণ
//   s:<page>:<base64url>        ফ্রি-টেক্সট সার্চের পেজ (প্রশ্ন ছোট হলে)
//   p:<page>                    লম্বা প্রশ্ন: প্রশ্নটা বার্তার লেখা থেকে পড়া হয়

function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64urlDecode(s) {
  const b64 = s.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function searchPageCallback(query, page) {
  const encoded = b64urlEncode(query);
  const data = "s:" + page + ":" + encoded;
  // ৬৪ বাইটের মধ্যে না এলে বার্তা-পড়া পদ্ধতি
  return data.length <= 64 ? data : "p:" + page;
}

function queryFromMessageText(text) {
  const m = /“([^”]*)”/.exec(text || "");
  return m ? m[1] : null;
}

// ------------------------------------------------------------------ বাটন

function mainKeyboard() {
  return { inline_keyboard: [
    [{ text: "🔍 বিহার খুঁজুন", callback_data: "menu:search" }],
    [{ text: "🗺 জেলা অনুযায়ী", callback_data: "menu:district" },
     { text: "ℹ️ সাহায্য", callback_data: "menu:help" }],
  ] };
}

// navData(page) → পেজ বদলের callback_data
export function resultsMessage(rows, query, page, navData) {
  const matches = searchRows(rows, query);
  if (!matches.length) return [NOT_FOUND, null];
  if (matches.length === 1) return [formatDetail(matches[0][1]), null];

  const totalPages = Math.ceil(matches.length / PAGE_SIZE);
  page = Math.max(0, Math.min(page, totalPages - 1));
  const chunk = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const text = "“" + esc(query) + "” দিয়ে মোট <b>" + bnNum(matches.length) +
    "টি</b> বিহার পাওয়া গেছে (পেজ " + bnNum(page + 1) + "/" +
    bnNum(totalPages) + ")।\nবিস্তারিত জানতে বিহারটির বাটনে চাপ দিন:";
  const buttons = chunk.map(([idx, r]) => {
    const loc = [r[5], r[3]].filter(Boolean).join(", ");
    const label = r[0] + (loc ? " — " + loc : "");
    return [{ text: label.slice(0, 60), callback_data: "d:" + idx }];
  });
  const nav = [];
  if (page > 0) nav.push({ text: "⬅ আগের", callback_data: navData(page - 1) });
  if (page < totalPages - 1) {
    nav.push({ text: "পরের ➡", callback_data: navData(page + 1) });
  }
  if (nav.length) buttons.push(nav);
  return [text, { inline_keyboard: buttons }];
}

export function districtsMessage(rows, page) {
  const ds = districtList(rows);
  if (!ds.length) return [LOAD_FAIL, null];
  const totalPages = Math.ceil(ds.length / DISTRICT_PAGE_SIZE);
  page = Math.max(0, Math.min(page, totalPages - 1));
  const chunk = ds.slice(
    page * DISTRICT_PAGE_SIZE, (page + 1) * DISTRICT_PAGE_SIZE);
  const startIdx = page * DISTRICT_PAGE_SIZE;
  const buttons = [];
  let row = [];
  chunk.forEach(([name, count], i) => {
    row.push({
      text: name + " (" + bnNum(count) + ")",
      callback_data: "a:" + (startIdx + i) + ":0",
    });
    if (row.length === 2) { buttons.push(row); row = []; }
  });
  if (row.length) buttons.push(row);
  const nav = [];
  if (page > 0) nav.push({ text: "⬅ আগের", callback_data: "D:" + (page - 1) });
  if (page < totalPages - 1) {
    nav.push({ text: "পরের ➡", callback_data: "D:" + (page + 1) });
  }
  if (nav.length) buttons.push(nav);
  const text = "🗺 <b>জেলা অনুযায়ী বিহার</b> (পেজ " + bnNum(page + 1) + "/" +
    bnNum(totalPages) + ")\nজেলার বাটনে চাপ দিলে সেই জেলার বিহারের তালিকা আসবে:";
  return [text, { inline_keyboard: buttons }];
}

// ------------------------------------------------------------- Telegram API

async function tg(env, method, payload) {
  const resp = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  return resp.json().catch(() => ({}));
}

function send(env, chatId, text, keyboard) {
  const payload = {
    chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true,
  };
  if (keyboard) payload.reply_markup = keyboard;
  return tg(env, "sendMessage", payload);
}

async function editOrSend(env, chatId, messageId, text, keyboard) {
  const payload = {
    chat_id: chatId, message_id: messageId, text,
    parse_mode: "HTML", disable_web_page_preview: true,
  };
  if (keyboard) payload.reply_markup = keyboard;
  const res = await tg(env, "editMessageText", payload);
  if (!res.ok) await send(env, chatId, text, keyboard);
}

// ------------------------------------------------------------------ হ্যান্ডলার

async function handleMessage(env, message) {
  const chatId = message.chat && message.chat.id;
  const text = (message.text || "").trim();
  if (chatId == null) return;
  if (!text) { await send(env, chatId, WELCOME, mainKeyboard()); return; }
  const low = normalize(text);
  if (text.startsWith("/start") || GREETINGS.has(low)) {
    await send(env, chatId, WELCOME, mainKeyboard());
  } else if (text.startsWith("/help") || HELP_WORDS.has(low)) {
    await send(env, chatId, HELP, mainKeyboard());
  } else if (text.startsWith("/district")) {
    const rows = await loadRows();
    const [t, kb] = districtsMessage(rows, 0);
    await send(env, chatId, t, kb);
  } else {
    const rows = await loadRows();
    if (!rows.length) { await send(env, chatId, LOAD_FAIL); return; }
    const [t, kb] = resultsMessage(
      rows, text, 0, (p) => searchPageCallback(text, p));
    await send(env, chatId, t, kb);
  }
}

async function handleCallback(env, callback) {
  await tg(env, "answerCallbackQuery",
    { callback_query_id: callback.id }).catch(() => {});
  const data = callback.data || "";
  const message = callback.message || {};
  const chatId = message.chat && message.chat.id;
  const messageId = message.message_id;
  if (chatId == null) return;
  const show = (t, kb) => editOrSend(env, chatId, messageId, t, kb);

  if (data === "menu:search") {
    await show("🔍 বিহারের নাম, গ্রাম, জেলা, উপজেলা, ভিক্ষুর নাম — অথবা মোবাইল " +
      "নম্বরের শেষ কয়েকটি অঙ্ক লিখে পাঠান।\nযেমন: বেনুবন / বিলছড়ি / চকরিয়া");
  } else if (data === "menu:help") {
    await show(HELP, mainKeyboard());
  } else if (data === "menu:district" || data.startsWith("D:")) {
    const page = data === "menu:district" ? 0 : parseInt(data.slice(2), 10) || 0;
    const rows = await loadRows();
    const [t, kb] = districtsMessage(rows, page);
    await show(t, kb);
  } else if (data.startsWith("a:")) {
    const [, idxStr, pageStr] = data.split(":");
    const rows = await loadRows();
    const ds = districtList(rows);
    const entry = ds[parseInt(idxStr, 10)];
    if (!entry) return;
    const name = entry[0];
    const [t, kb] = resultsMessage(rows, name, parseInt(pageStr, 10) || 0,
      (p) => "a:" + idxStr + ":" + p);
    await show(t, kb);
  } else if (data.startsWith("s:") || data.startsWith("p:")) {
    let page, query;
    if (data.startsWith("s:")) {
      const rest = data.slice(2);
      const sep = rest.indexOf(":");
      page = parseInt(rest.slice(0, sep), 10) || 0;
      try { query = b64urlDecode(rest.slice(sep + 1)); } catch { return; }
    } else {
      page = parseInt(data.slice(2), 10) || 0;
      query = queryFromMessageText(message.text);
      if (!query) return;
    }
    const rows = await loadRows();
    const [t, kb] = resultsMessage(
      rows, query, page, (p) => searchPageCallback(query, p));
    await show(t, kb);
  } else if (data.startsWith("d:")) {
    const rows = await loadRows();
    const idx = parseInt(data.slice(2), 10);
    if (idx >= 0 && idx < rows.length) {
      await send(env, chatId, formatDetail(rows[idx]));
    }
  }
}

export async function handleUpdate(env, update) {
  if (update.message) await handleMessage(env, update.message);
  else if (update.callback_query) await handleCallback(env, update.callback_query);
}

// ------------------------------------------------------------------ প্রবেশদ্বার

function statusPage(env, count) {
  const tokenSet = Boolean(env.TELEGRAM_BOT_TOKEN);
  const status = tokenSet
    ? "✅ বট চালু আছে। টেলিগ্রামে বটকে বার্তা পাঠিয়ে পরীক্ষা করুন।"
    : "⚠️ টোকেন বসানো হয়নি। Worker-এর Settings → Variables and Secrets-এ " +
      "TELEGRAM_BOT_TOKEN secret বসিয়ে আবার Deploy করুন।";
  const countLine = count
    ? "<p>লোড হওয়া বিহার: " + bnNum(count) + "টি</p>" : "";
  return "<!doctype html><html lang=\"bn\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>বৌদ্ধ বিহার ডিরেক্টরি বট</title></head>" +
    "<body style=\"font-family:sans-serif;background:#241605;color:#f5e6c8;" +
    "text-align:center;padding:3rem 1rem\">" +
    "<h1>🪷 বৌদ্ধ বিহার ডিরেক্টরি টেলিগ্রাম বট</h1>" +
    "<p>" + status + "</p>" + countLine + "</body></html>";
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "POST" &&
        (url.pathname === "/webhook" || url.pathname.startsWith("/webhook/"))) {
      if (env.WEBHOOK_SECRET) {
        const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (given !== env.WEBHOOK_SECRET) {
          return new Response("forbidden", { status: 403 });
        }
      }
      let update;
      try { update = await request.json(); }
      catch { return new Response("bad request", { status: 400 }); }
      if (!env.TELEGRAM_BOT_TOKEN) {
        console.log("TELEGRAM_BOT_TOKEN secret বসানো হয়নি");
        return new Response("ok"); // Telegram যাতে বারবার না পাঠায়
      }
      const work = handleUpdate(env, update).catch((e) =>
        console.log("Update handle failed:", e && e.message));
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(work);
        return new Response("ok");
      }
      await work;
      return new Response("ok");
    }

    if (request.method === "GET" &&
        (url.pathname === "/" || url.pathname === "/health")) {
      let count = memCache.rows.length;
      if (!count) {
        try { count = (await loadRows()).length; } catch { count = 0; }
      }
      return new Response(statusPage(env, count), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("not found", { status: 404 });
  },
};
