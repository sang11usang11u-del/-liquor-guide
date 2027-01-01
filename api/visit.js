/**
 * 동림주류 사장님 라운지 — 📊 무표시 방문·클릭 집계 API (Vercel Serverless Function, Node.js 20+)
 *
 * 파일 위치: 프로젝트 루트 /api/visit.js  (URL: /api/visit)
 * 저장소: Vercel Blob (비공개 store) — 일별 집계 JSON 1개: visits/v1/days/YYYY-MM-DD.json
 *   조회 자격: complaints/v1/_watch.json (기존 📣 고객 불편 접수창의 15분 자동 알림 읽기 전용 키
 *              COMPLAINT_WATCH_KEY 의 salt + SHA-256 해시를 그대로 검증·재사용한다)
 *
 * 방문자 화면에는 아무것도 표시하지 않는다(비콘 전용). 실명·전화번호·IP 원문·카카오 계정 같은
 * 개인 식별 정보는 저장하지 않는다. uvIds 에는 클라이언트의 완전 익명 랜덤 ID(anon-…)를
 * 날짜별 SHA-256 해시(16자)로 바꿔 저장한다.
 *
 * action 목록:
 *   POST hit   { kind: "open"|"view"|"click", target?, src?, device?, sid? } → { ok: true }
 *   POST stats { watchKey, date?, days? }                                   → 일별 요약(uvIds 원시 배열 제외)
 *   GET  health / (no action)                                                → { ok: true, service: "visit" }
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

const PREFIX = "visits/v1/";
const DAY_PREFIX = PREFIX + "days/";
const WATCH_PATH = "complaints/v1/_watch.json";
const KST_MS = 9 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_UV = 2000;      /* uvIds 배열 최대 길이(넘으면 카운터만 증가) */
const MAX_KEYS = 80;      /* sources / views / clicks / regions 키 최대 개수 */
const MAX_KEY_LEN = 40;   /* 키 최대 길이 */
const MAX_BODY = 4096;    /* 요청 본문 최대 바이트 */
const MAX_DAYS = 7;

/* 검색엔진·미리보기 크롤러·자동화(헤드리스) UA — 집계하지 않는다. */
const BOT_RE = /bot\b|bot\/|crawler|spider|slurp|bingpreview|facebookexternalhit|kakaotalk-scrap|daumoa|yeti|headless|lighthouse|pagespeed|scrapy|phantomjs|selenium|puppeteer|playwright/i;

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

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

function kstNow(ms) {
  const t = ms == null ? Date.now() : ms;
  const d = new Date(t + KST_MS);
  const iso = d.toISOString();
  return {
    ts: t,
    date: iso.slice(0, 10),
    time: iso.slice(11, 16),
    hour: iso.slice(11, 13),
    at: iso.slice(0, 19) + "+09:00",
    display: iso.slice(0, 10) + " " + iso.slice(11, 16),
  };
}

/* 해시 인증 — complaint.js 의 watchKey 검증과 같은 방식(salt + ":" + key → SHA-256 hex) */
function hashPin(pin, salt) {
  return crypto.createHash("sha256").update(String(salt) + ":" + pin).digest("hex");
}

function sameHash(a, b) {
  const h1 = Buffer.from(String(a || ""), "hex");
  const h2 = Buffer.from(String(b || ""), "hex");
  if (h1.length === 0 || h1.length !== h2.length) return false;
  return crypto.timingSafeEqual(h1, h2);
}

/* ASCII 키 정제: 소문자·숫자·_ - . : 만 남기고 40자 */
function cleanKey(v) {
  return String(v == null ? "" : v)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-.:]/g, "")
    .slice(0, MAX_KEY_LEN);
}

function cleanSrc(v) {
  return String(v == null ? "" : v)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-]/g, "")
    .slice(0, MAX_KEY_LEN);
}

function normSid(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  return /^anon-[a-z0-9]{6,32}$/.test(s) ? s : "";
}

/* 익명 랜덤 ID → 날짜별 해시(16자 hex). 원시 ID 는 저장하지 않는다. */
function hashSid(sid, date) {
  return crypto.createHash("sha256").update("visit:" + date + ":" + sid).digest("hex").slice(0, 16);
}

function isMobileUa(ua) {
  return /Mobi|Android|iPhone|iPad|iPod/i.test(String(ua || ""));
}

function bump(map, key) {
  if (!key) return;
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    map[key] = (Number(map[key]) || 0) + 1;
    return;
  }
  if (Object.keys(map).length >= MAX_KEYS) return;
  map[key] = 1;
}

/* 지역 — Vercel 이 붙여 주는 x-vercel-ip-city(없으면 country 코드)만 도시명으로 카운트. 원문 IP 는 보지 않는다. */
function regionFromHeaders(headers) {
  if (!headers) return "";
  const get = (n) => {
    const v = headers[n] != null ? headers[n] : headers[n.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };
  let raw = get("x-vercel-ip-city") || get("x-vercel-ip-country") || "";
  if (!raw) return "";
  try {
    raw = decodeURIComponent(String(raw));
  } catch (e) {}
  const s = String(raw)
    .replace(/[^\p{L}\p{N} _\-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_KEY_LEN);
  return s;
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

async function saveJson(pathname, data) {
  const { put } = blobSdk;
  return put(pathname, JSON.stringify(data), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60,
  });
}

/* ───────────────────────── 일별 집계 구조 ───────────────────────── */

function emptyDay(date) {
  const hours = {};
  for (let h = 0; h < 24; h++) hours[pad2(h)] = 0;
  return {
    date,
    pv: 0,
    uvIds: [],
    hours,
    views: {},
    clicks: {},
    sources: {},
    devices: { mobile: 0, desktop: 0 },
    regions: {},
    updatedAt: null,
  };
}

function sanitizeMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  const keys = Object.keys(raw).slice(0, MAX_KEYS);
  for (const k of keys) {
    const n = Number(raw[k]);
    if (!isFinite(n) || n <= 0) continue;
    out[String(k).slice(0, MAX_KEY_LEN)] = Math.floor(n);
  }
  return out;
}

function normalizeDay(raw, date) {
  const d = emptyDay(date);
  if (!raw || typeof raw !== "object") return d;
  const pv = Number(raw.pv);
  d.pv = isFinite(pv) && pv > 0 ? Math.floor(pv) : 0;
  if (Array.isArray(raw.uvIds)) {
    d.uvIds = raw.uvIds.filter((x) => typeof x === "string" && x.length > 0).slice(0, MAX_UV);
  }
  if (raw.hours && typeof raw.hours === "object") {
    for (const k of Object.keys(d.hours)) {
      const n = Number(raw.hours[k]);
      if (isFinite(n) && n > 0) d.hours[k] = Math.floor(n);
    }
  }
  d.views = sanitizeMap(raw.views);
  d.clicks = sanitizeMap(raw.clicks);
  d.sources = sanitizeMap(raw.sources);
  d.regions = sanitizeMap(raw.regions);
  if (raw.devices && typeof raw.devices === "object") {
    d.devices.mobile = Math.max(0, Math.floor(Number(raw.devices.mobile) || 0));
    d.devices.desktop = Math.max(0, Math.floor(Number(raw.devices.desktop) || 0));
  }
  d.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : null;
  return d;
}

/* ───────────────────────── 조회 키 검증 ───────────────────────── */

async function verifyWatch(watchRaw) {
  let watch = null;
  try {
    watch = await loadJson(WATCH_PATH);
  } catch (e) {
    watch = null;
  }
  if (!watch || !watch.hash || !watch.salt) {
    return { ok: false, status: 409, code: "WATCH_NOT_CONFIGURED", message: "조회 키가 아직 설정되지 않았어요." };
  }
  const key = String(watchRaw == null ? "" : watchRaw).trim();
  if (!key) return { ok: false, status: 400, code: "BAD_WATCH_KEY", message: "조회 키를 입력해 주세요." };
  if (!sameHash(hashPin(key, watch.salt), watch.hash)) {
    return { ok: false, status: 401, code: "BAD_WATCH_KEY", message: "조회 키가 맞지 않아요." };
  }
  return { ok: true };
}

/* ───────────────────────── action 처리 ───────────────────────── */

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    const t = String(req.body);
    if (t.length > MAX_BODY) return null;
    if (!t) return {};
    try {
      const p = JSON.parse(t);
      return p && typeof p === "object" ? p : {};
    } catch (e) {
      return {};
    }
  }
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const b = typeof c === "string" ? Buffer.from(c) : c;
    total += b.length;
    if (total > MAX_BODY) return null;
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" ? p : {};
  } catch (e) {
    return {};
  }
}

async function handleHit(req, body) {
  const headers = req.headers || {};
  const uaRaw = headers["user-agent"] != null ? headers["user-agent"] : headers["User-Agent"];
  const ua = String(Array.isArray(uaRaw) ? uaRaw[0] : uaRaw || "").trim();
  if (!ua || ua.length > 400) return E(400, "BAD_UA", "요청을 처리할 수 없어요.");
  if (BOT_RE.test(ua)) return E(403, "BOT", "요청을 처리할 수 없어요.");

  const kind = String(body.kind == null ? "" : body.kind).trim().toLowerCase();
  if (kind !== "open" && kind !== "view" && kind !== "click") {
    return E(400, "BAD_KIND", "알 수 없는 요청이에요.");
  }

  const now = kstNow();
  const date = now.date;
  let raw = null;
  try {
    raw = await loadJson(DAY_PREFIX + date + ".json");
  } catch (e) {
    raw = null;
  }
  const day = normalizeDay(raw, date);
  day.updatedAt = now.at;

  if (kind === "open") {
    day.pv += 1;
    if (day.hours[now.hour] == null) day.hours[now.hour] = 0;
    day.hours[now.hour] += 1;

    const dev = body.device === "mobile" || body.device === "desktop" ? body.device : (isMobileUa(ua) ? "mobile" : "desktop");
    day.devices[dev] = (Number(day.devices[dev]) || 0) + 1;

    const src = cleanSrc(body.src) || "direct";
    bump(day.sources, src);

    const region = regionFromHeaders(headers);
    if (region) bump(day.regions, region);

    const sid = normSid(body.sid);
    if (sid) {
      const h = hashSid(sid, date);
      if (day.uvIds.indexOf(h) === -1 && day.uvIds.length < MAX_UV) day.uvIds.push(h);
    }
  } else if (kind === "view") {
    bump(day.views, cleanKey(body.target) || "unknown");
  } else {
    bump(day.clicks, cleanKey(body.target) || "unknown");
  }

  await saveJson(DAY_PREFIX + date + ".json", day);
  return { status: 200, body: { ok: true } };
}

function daysBackKst(now, n) {
  const base = new Date(now.ts + KST_MS);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * DAY_MS);
    out.push(d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()));
  }
  return out;
}

async function handleStats(body) {
  const auth = await verifyWatch(body.watchKey);
  if (!auth.ok) return { status: auth.status, body: { ok: false, code: auth.code, message: auth.message } };

  const now = kstNow();
  const dateParam = String(body.date == null ? "" : body.date).trim();
  let dates;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    dates = [dateParam];
  } else {
    let n = parseInt(body.days, 10);
    if (!isFinite(n) || n < 1) n = 1;
    if (n > MAX_DAYS) n = MAX_DAYS;
    dates = daysBackKst(now, n);
  }

  const days = [];
  for (const date of dates) {
    let raw = null;
    try {
      raw = await loadJson(DAY_PREFIX + date + ".json");
    } catch (e) {
      raw = null;
    }
    const day = normalizeDay(raw, date);
    days.push({
      date,
      uv: day.uvIds.length,
      pv: day.pv,
      hours: day.hours,
      views: day.views,
      clicks: day.clicks,
      sources: day.sources,
      devices: day.devices,
      regions: day.regions,
      updatedAt: day.updatedAt,
    });
  }

  return {
    status: 200,
    body: {
      ok: true,
      now: now.at,
      count: days.length,
      days,
    },
  };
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

    if (method === "GET") {
      /* health — 통계는 노출하지 않는다 */
      return send(res, 200, { ok: true, service: "visit" });
    }
    if (method !== "POST") {
      return send(res, 405, E(405, "METHOD", "POST로 요청해 주세요.").body);
    }

    const body = await readBody(req);
    if (body === null) {
      return send(res, 413, E(413, "TOO_LARGE", "요청이 너무 커요.").body);
    }

    let action = String(q.action || qUrl.get("action") || body.action || "").trim().toLowerCase();
    if (!action) return send(res, 400, E(400, "BAD_ACTION", "action을 지정해 주세요.").body);

    if (!blobReady()) {
      return send(res, 503, E(503, "DB_NOT_READY", "집계 저장소가 아직 연결되지 않았어요.").body);
    }

    let out;
    switch (action) {
      case "health":
        out = { status: 200, body: { ok: true, service: "visit" } };
        break;
      case "hit":
        out = await handleHit(req, body);
        break;
      case "stats":
        out = await handleStats(body);
        break;
      default:
        out = E(404, "BAD_ACTION", "알 수 없는 요청이에요: " + action);
    }
    return send(res, out.status, out.body);
  } catch (err) {
    console.error("[visit] error:", err && (err.stack || err.message || err));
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
