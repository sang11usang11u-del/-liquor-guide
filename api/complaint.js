/**
 * 동림주류 사장님 라운지 — 📣 고객 불편 접수창 API (Vercel Serverless Function, Node.js 20+)
 *
 * 파일 위치: 프로젝트 루트 /api/complaint.js  (URL: /api/complaint)
 * 저장소: Vercel Blob (비공개 store, ICN1 서울) — 환경변수 BLOB_READ_WRITE_TOKEN / BLOB_STORE_ID / VERCEL_OIDC_TOKEN 자동 주입
 *   접수 1건당 JSON 1개: complaints/v1/C-YYYYMMDD-XXXX.json
 *   관리자 자격: complaints/v1/_admin.json  (salt + SHA-256 해시만 저장, 비밀번호 원문 저장 안 함)
 *   잠금 기록  : complaints/v1/_admin-lock.json (5회 오입력 → 10분 잠금)
 *   알림 조회키: complaints/v1/_watch.json  (15분 자동 알림 check.sh 전용 — salt + SHA-256 해시만 저장, 읽기 전용)
 *
 * action 목록:
 *   POST submit             { type, store, phone, content, website? }   → { ok, id, receivedAt, message }
 *   POST admin-status       {}                                          → { ok, configured }
 *   POST admin-setup        { pin }                                     → 최초 1회만 관리자 비밀번호 설정
 *   POST admin-login        { pin }                                     → { ok }
 *   POST admin-list         { pin, month? } 또는 { watchKey, month? }    → 접수 목록(최신순)·월 목록·요약
 *   POST admin-delete       { pin, id }                                 → 접수 1건 삭제
 *   POST admin-change-pin   { pin, newPin }                             → 관리자 비밀번호 변경
 *   POST watch-setup        { pin, watchKey }                           → 자동 알림 조회 전용 키 설정(관리자만)
 *   GET  health / (no action)                                           → { ok, service: "complaint", ... }
 *
 * 모든 시각은 서버(KST = UTC+9) 기준으로 기록한다.
 */

const crypto = require("node:crypto");
let blobSdk = null;
try {
  blobSdk = require("@vercel/blob");
} catch (e) {
  blobSdk = null;
}

const PREFIX = "complaints/v1/";
const ITEM_PREFIX = PREFIX + "C-";
const ADMIN_PATH = PREFIX + "_admin.json";
const LOCK_PATH = PREFIX + "_admin-lock.json";
const WATCH_PATH = PREFIX + "_watch.json";
const KST_MS = 9 * 60 * 60 * 1000;
const ID_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 헷갈리는 0·O·1·I 제외
const TYPES = ["배송 지연·오배송", "제품·파손", "결제·정산", "직원·응대", "기타"];
const PIN_MAX_TRY = 5;
const PIN_LOCK_MIN = 10;
const MAX_LIST_PAGES = 10;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

/* ───────────────────────── 공통 유틸 ───────────────────────── */

function send(res, status, body) {
  res.statusCode = status;
  for (const k of Object.keys(CORS_HEADERS)) res.setHeader(k, CORS_HEADERS[k]);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

const E = (status, code, message) => ({ status, body: { ok: false, code, message } });

function kstNow(ms) {
  const t = ms == null ? Date.now() : ms;
  const d = new Date(t + KST_MS);
  const iso = d.toISOString();
  return {
    ts: t,
    date: iso.slice(0, 10),
    month: iso.slice(0, 7),
    time: iso.slice(11, 16),
    at: iso.slice(0, 19) + "+09:00",
    display: iso.slice(0, 10) + " " + iso.slice(11, 16),
  };
}

function cleanText(v, max) {
  return String(v == null ? "" : v)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function normStore(v) {
  return cleanText(v, 80).replace(/[ \t]+/g, " ").slice(0, 40);
}

function normPhone(v) {
  const raw = String(v == null ? "" : v).trim();
  if (!raw) return "";
  if (/[^0-9\-\s().+]/g.test(raw)) return "";
  const d = raw.replace(/\D/g, "");
  if (d.length < 8 || d.length > 11) return "";
  if (d.startsWith("0")) {
    if (d.length === 11) return d.slice(0, 3) + "-" + d.slice(3, 7) + "-" + d.slice(7);
    if (d.length === 10) {
      return d.startsWith("02")
        ? d.slice(0, 2) + "-" + d.slice(2, 6) + "-" + d.slice(6)
        : d.slice(0, 3) + "-" + d.slice(3, 6) + "-" + d.slice(6);
    }
    if (d.length === 9) return d.slice(0, 2) + "-" + d.slice(2, 5) + "-" + d.slice(5);
    if (d.length === 8) return d.slice(0, 4) + "-" + d.slice(4);
    return d;
  }
  if (/^1[5-9]\d{7}$/.test(d)) return d.slice(0, 4) + "-" + d.slice(4);
  return "";
}

function normPin(v) {
  const s = String(v == null ? "" : v).trim();
  return s.length >= 4 && s.length <= 64 && /^[A-Za-z0-9\-_!@#$%^&*+=.]+$/.test(s) ? s : "";
}

function hashPin(pin, salt) {
  return crypto.createHash("sha256").update(String(salt) + ":" + pin).digest("hex");
}

function sameHash(a, b) {
  const h1 = Buffer.from(String(a || ""), "hex");
  const h2 = Buffer.from(String(b || ""), "hex");
  if (h1.length === 0 || h1.length !== h2.length) return false;
  return crypto.timingSafeEqual(h1, h2);
}

function randomId(now) {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 4; i++) out += ID_CHARS[bytes[i] % ID_CHARS.length];
  return "C-" + now.date.replace(/-/g, "") + "-" + out;
}

function validId(v) {
  return /^C-\d{8}-[A-Z0-9]{4}$/.test(String(v || ""));
}

/* ───────────────────────── 저장소 (Vercel Blob) ───────────────────────── */

function blobReady() {
  if (!blobSdk) return false;
  return !!(process.env.BLOB_READ_WRITE_TOKEN || (process.env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN));
}

async function loadJson(pathname) {
  const { get } = blobSdk;
  const r = await get(pathname, { access: "private", useCache: false });
  if (!r || r.statusCode !== 200 || !r.stream) return null;
  const text = await new Response(r.stream).text();
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" ? data : null;
  } catch (e) {
    return null;
  }
}

async function saveJson(pathname, data, allowOverwrite = true) {
  const { put } = blobSdk;
  return put(pathname, JSON.stringify(data), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60,
  });
}

/* ───────────────────────── 관리자 인증 ───────────────────────── */

async function verifyAdmin(pinRaw) {
  const admin = await loadJson(ADMIN_PATH);
  if (!admin || !admin.pinHash || !admin.pinSalt) {
    return { ok: false, status: 409, code: "NOT_CONFIGURED", message: "관리자 비밀번호가 아직 설정되지 않았어요." };
  }
  const pin = String(pinRaw == null ? "" : pinRaw).trim();
  if (!pin) return { ok: false, status: 400, code: "BAD_PIN", message: "관리자 비밀번호를 입력해 주세요." };

  let lock = null;
  try {
    lock = await loadJson(LOCK_PATH);
  } catch (e) {
    lock = null;
  }
  const now = Date.now();
  if (lock && lock.lockUntil && lock.lockUntil > now) {
    const min = Math.max(1, Math.ceil((lock.lockUntil - now) / 60000));
    return {
      ok: false,
      status: 429,
      code: "LOCKED",
      message: "비밀번호를 여러 번 틀렸어요. " + min + "분 뒤에 다시 시도해 주세요.",
    };
  }

  const ok = sameHash(hashPin(pin, admin.pinSalt), admin.pinHash);
  if (!ok) {
    const prevFails = lock && lock.lockUntil && lock.lockUntil <= now ? 0 : Number((lock && lock.fails) || 0);
    const fails = prevFails + 1;
    if (fails >= PIN_MAX_TRY) {
      await saveJson(LOCK_PATH, { fails: 0, lockUntil: now + PIN_LOCK_MIN * 60000, at: new Date(now).toISOString() });
      return {
        ok: false,
        status: 429,
        code: "LOCKED",
        message: "비밀번호를 " + PIN_MAX_TRY + "번 틀렸어요. " + PIN_LOCK_MIN + "분 뒤에 다시 시도해 주세요.",
      };
    }
    await saveJson(LOCK_PATH, { fails, lockUntil: 0, at: new Date(now).toISOString() });
    return {
      ok: false,
      status: 401,
      code: "BAD_PIN",
      message: "비밀번호가 맞지 않아요. (" + (PIN_MAX_TRY - fails) + "번 더 시도할 수 있어요)",
    };
  }
  if (lock && (lock.fails || lock.lockUntil)) {
    await saveJson(LOCK_PATH, { fails: 0, lockUntil: 0, at: new Date(now).toISOString() });
  }
  return { ok: true, admin };
}

/* 15분 자동 알림(check.sh) 전용 읽기 키 — 4자리 관리자 비밀번호는 vault가 셸 명령에 넘겨주지 않으므로(6자 미만)
   길다란 랜덤 키를 따로 두고 admin-list 읽기만 허용한다. */
function normWatchKey(v) {
  const s = String(v == null ? "" : v).trim();
  return s.length >= 16 && s.length <= 128 && /^[A-Za-z0-9\-_]+$/.test(s) ? s : "";
}

async function verifyWatch(watchRaw) {
  let watch = null;
  try {
    watch = await loadJson(WATCH_PATH);
  } catch (e) {
    watch = null;
  }
  if (!watch || !watch.hash || !watch.salt) {
    return { ok: false, status: 409, code: "WATCH_NOT_CONFIGURED", message: "알림 조회 키가 아직 설정되지 않았어요." };
  }
  const key = String(watchRaw == null ? "" : watchRaw).trim();
  if (!key) return { ok: false, status: 400, code: "BAD_WATCH_KEY", message: "조회 키를 입력해 주세요." };
  if (!sameHash(hashPin(key, watch.salt), watch.hash)) {
    return { ok: false, status: 401, code: "BAD_WATCH_KEY", message: "조회 키가 맞지 않아요." };
  }
  return { ok: true };
}

async function handleWatchSetup(body) {
  const auth = await verifyAdmin(body.pin);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };
  const key = normWatchKey(body.watchKey);
  if (!key) return E(400, "BAD_WATCH_KEY", "알림 조회 키는 영문·숫자·-·_ 16자 이상으로 정해 주세요.");
  const salt = crypto.randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  await saveJson(WATCH_PATH, { v: 1, salt, hash: hashPin(key, salt), createdAt: now, updatedAt: now });
  return { status: 200, body: { ok: true } };
}

/* ───────────────────────── action 처리 ───────────────────────── */

async function handleSubmit(body) {
  // 스팸 봇 덫(사람에게는 보이지 않는 website 필드) — 값이 있으면 조용히 거절한다.
  if (String(body.website || "").trim()) {
    return E(400, "SPAM", "접수할 수 없어요. 잠시 뒤 다시 시도해 주세요.");
  }
  const typeRaw = cleanText(body.type, 30);
  const type = TYPES.includes(typeRaw) ? typeRaw : TYPES[0];
  const store = normStore(body.store);
  if (!store) return E(400, "BAD_STORE", "매장명 / 상호를 입력해 주세요.");
  const phone = normPhone(body.phone);
  if (!phone) return E(400, "BAD_PHONE", "연락처를 확인해 주세요. 예) 010-0000-0000");
  const content = cleanText(body.content, 1000);
  if (!content) return E(400, "BAD_CONTENT", "불편 내용을 입력해 주세요.");

  const now = kstNow();
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomId(now);
    const rec = {
      v: 1,
      id,
      type,
      store,
      phone,
      content,
      status: "new",
      createdAt: new Date(now.ts).toISOString(),
      receivedAt: now.display,
      date: now.date,
      month: now.month,
      source: "lounge-home",
    };
    try {
      await saveJson(ITEM_PREFIX + id + ".json", rec, false);
      return {
        status: 201,
        body: {
          ok: true,
          id,
          receivedAt: now.display,
          type,
          message: "접수되었습니다. 확인 후 빠르게 연락드리겠습니다.",
        },
      };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if ((e && e.status === 409) || /already exists|overwrite|conflict/i.test(msg)) continue;
      throw e;
    }
  }
  return E(500, "ID_CONFLICT", "접수 번호를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.");
}

async function handleAdminStatus() {
  const admin = await loadJson(ADMIN_PATH);
  return {
    status: 200,
    body: { ok: true, configured: !!(admin && admin.pinHash && admin.pinSalt) },
  };
}

async function handleAdminSetup(body) {
  const pin = normPin(body.pin);
  if (!pin || pin.length < 4) {
    return E(400, "BAD_PIN", "관리자 비밀번호는 영문·숫자 4자 이상으로 정해 주세요.");
  }
  const existing = await loadJson(ADMIN_PATH);
  if (existing && existing.pinHash) {
    return E(409, "ALREADY_SET", "관리자 비밀번호가 이미 설정되어 있어요.");
  }
  const salt = crypto.randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  try {
    await saveJson(ADMIN_PATH, { v: 1, pinSalt: salt, pinHash: hashPin(pin, salt), createdAt: now, updatedAt: now }, false);
  } catch (e) {
    return E(409, "ALREADY_SET", "관리자 비밀번호가 이미 설정되어 있어요.");
  }
  return { status: 201, body: { ok: true, configured: true } };
}

async function handleAdminLogin(body) {
  const auth = await verifyAdmin(body.pin);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };
  return { status: 200, body: { ok: true } };
}

async function handleAdminChangePin(body) {
  const auth = await verifyAdmin(body.pin);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };
  const newPin = normPin(body.newPin);
  if (!newPin || newPin.length < 4) {
    return E(400, "BAD_NEW_PIN", "새 비밀번호는 영문·숫자 4자 이상으로 정해 주세요.");
  }
  const salt = crypto.randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  await saveJson(ADMIN_PATH, {
    v: 1,
    pinSalt: salt,
    pinHash: hashPin(newPin, salt),
    createdAt: auth.admin.createdAt || now,
    updatedAt: now,
  });
  return { status: 200, body: { ok: true } };
}

async function listAllBlobs() {
  const { list } = blobSdk;
  let cursor;
  let all = [];
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await list({ prefix: ITEM_PREFIX, limit: 1000, cursor });
    all = all.concat(res.blobs || []);
    if (!res.hasMore || !res.cursor) break;
    cursor = res.cursor;
  }
  return all;
}

async function handleAdminList(body) {
  const hasWatch = body.watchKey !== undefined && body.watchKey !== null && String(body.watchKey).trim() !== "";
  const auth = hasWatch ? await verifyWatch(body.watchKey) : await verifyAdmin(body.pin);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };

  const blobs = await listAllBlobs();
  const items = [];
  // 한 번에 너무 많이 읽지 않도록 8개씩 나눠 읽는다.
  for (let i = 0; i < blobs.length; i += 8) {
    const chunk = blobs.slice(i, i + 8);
    const got = await Promise.all(
      chunk.map(async (b) => {
        try {
          const rec = await loadJson(b.pathname);
          if (!rec || !rec.id) return null;
          return rec;
        } catch (e) {
          return null;
        }
      })
    );
    for (const rec of got) if (rec) items.push(rec);
  }
  items.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || String(b.id).localeCompare(String(a.id)));

  const months = [...new Set(items.map((x) => x.month || String(x.date || "").slice(0, 7)).filter(Boolean))].sort().reverse();
  const now = kstNow();
  const monthFilter = /^\d{4}-\d{2}$/.test(String(body.month || "")) ? String(body.month) : "";
  const filtered = monthFilter ? items.filter((x) => (x.month || String(x.date || "").slice(0, 7)) === monthFilter) : items;
  const todayCount = items.filter((x) => x.date === now.date).length;

  return {
    status: 200,
    body: {
      ok: true,
      items: filtered,
      total: items.length,
      today: todayCount,
      month: monthFilter,
      months,
      now,
      types: TYPES,
    },
  };
}

async function handleAdminDelete(body) {
  const auth = await verifyAdmin(body.pin);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };
  const id = String(body.id || "").trim();
  if (!validId(id)) return E(400, "BAD_ID", "삭제할 접수 번호가 올바르지 않아요.");
  const { del, list } = blobSdk;
  const targetPath = ITEM_PREFIX + id + ".json";
  const res = await list({ prefix: targetPath, limit: 10 });
  const found = (res.blobs || []).find((b) => b.pathname === targetPath);
  if (!found) return E(404, "NOT_FOUND", "이미 삭제되었거나 없는 접수예요.");
  await del(found.url);
  return { status: 200, body: { ok: true, id } };
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    const t = String(req.body);
    if (!t) return {};
    try {
      return JSON.parse(t);
    } catch (e) {
      return {};
    }
  }
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

module.exports = async function handler(req, res) {
  try {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.statusCode = 204;
      for (const k of Object.keys(CORS_HEADERS)) res.setHeader(k, CORS_HEADERS[k]);
      res.setHeader("Access-Control-Max-Age", "86400");
      res.end();
      return;
    }

    const q = req.query || {};
    const qUrl = (() => {
      try {
        return new URL(req.url || "/", "https://local.invalid").searchParams;
      } catch (e) {
        return new URLSearchParams();
      }
    })();
    let body = method === "POST" ? await readBody(req) : {};
    if (!body || typeof body !== "object") body = {};

    let action = String(q.action || qUrl.get("action") || body.action || "").trim().toLowerCase();

    if (action === "health" || (!action && method === "GET")) {
      return send(res, 200, {
        ok: true,
        service: "complaint",
        storage: blobSdk ? (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID ? "vercel-blob" : "vercel-blob (env missing)") : "sdk missing",
        blobSdk: !!blobSdk,
        hasToken: !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL_OIDC_TOKEN),
        hasStoreId: !!process.env.BLOB_STORE_ID,
        now: kstNow(),
      });
    }

    if (method === "GET") {
      return send(res, 405, E(405, "METHOD", "POST로 요청해 주세요.").body);
    }
    if (!action) action = "submit";

    if (!blobReady()) {
      return send(res, 503, E(503, "DB_NOT_READY", "접수 저장소가 아직 연결되지 않았어요. 잠시 뒤 다시 시도해 주세요.").body);
    }

    let out;
    switch (action) {
      case "submit":
        out = await handleSubmit(body);
        break;
      case "admin-status":
        out = await handleAdminStatus();
        break;
      case "admin-setup":
        out = await handleAdminSetup(body);
        break;
      case "admin-login":
        out = await handleAdminLogin(body);
        break;
      case "admin-list":
        out = await handleAdminList(body);
        break;
      case "admin-delete":
        out = await handleAdminDelete(body);
        break;
      case "admin-change-pin":
        out = await handleAdminChangePin(body);
        break;
      case "watch-setup":
        out = await handleWatchSetup(body);
        break;
      default:
        out = E(404, "BAD_ACTION", "알 수 없는 요청이에요: " + action);
    }
    return send(res, out.status, out.body);
  } catch (err) {
    console.error("[complaint] error:", err && (err.stack || err.message || err));
    try {
      return send(res, 500, {
        ok: false,
        code: "SERVER",
        message: "서버에서 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.",
        detail: String((err && err.message) || err).slice(0, 200),
      });
    } catch (e2) {
      try {
        res.statusCode = 500;
        res.end("error");
      } catch (e3) {}
    }
  }
};
