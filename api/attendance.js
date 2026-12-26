/**
 * 동림주류 사장님 라운지 — 알바 QR 실시간 출퇴근 API (Vercel Serverless Function, Node.js 20+)
 *
 * 파일 위치: 프로젝트 루트 /api/attendance.js  (URL: /api/attendance?action=...)
 * 저장소: Vercel Blob (비공개 store, ICN1 서울) — 환경변수 BLOB_READ_WRITE_TOKEN / BLOB_STORE_ID 자동 주입
 *   매장별로 Blob 1개: attendance/v1/store-{STORE_CODE}.json
 *   PIN은 SHA-256(salt:pin) 해시로만 저장한다.
 *
 * action 목록:
 *   POST create-store        { storeName, pin }                       → { ok, storeCode, storeName, checkUrl, adminUrl }
 *   POST status              { storeCode, staffName? }                → { ok, storeName, working, open, today }
 *   POST punch               { storeCode, staffName, type: in|out, hourlyWage?, memo? }
 *   POST checkin / checkout  (punch 의 type 고정 버전)
 *   POST admin-list          { storeCode, pin, month? }               → 기록·오늘 현황·이번 달 집계
 *   POST admin-update-wage   { storeCode, pin, staffName?, hourlyWage?, defaultWage? }
 *   POST admin-delete        { storeCode, pin, ids: [] }              → 잘못 찍힌 기록 삭제
 *   GET  health                                                       → { ok:true }
 *
 * 모든 시각은 서버(KST = UTC+9) 기준으로 기록한다. 자정을 넘긴 근무(18:00 → 02:00)도 짝지어 계산한다.
 */

const crypto = require("node:crypto");
let blobSdk = null;
try {
  blobSdk = require("@vercel/blob");
} catch (e) {
  blobSdk = null;
}

const STORE_PREFIX = "attendance/v1/store-";
const SITE_BASE = "https://donglim-liquor-guide.vercel.app";
const KST_MS = 9 * 60 * 60 * 1000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 헷갈리는 0·O·1·I 제외
const CODE_LEN = 7;
const PIN_MAX_TRY = 5;
const PIN_LOCK_MIN = 10;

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
  };
}

function normCode(v) {
  const s = String(v == null ? "" : v).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length >= 6 && s.length <= 12 ? s : "";
}

function normName(v) {
  const s = String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 20);
  return s;
}

function normPin(v) {
  const s = String(v == null ? "" : v).trim();
  return /^\d{4}$/.test(s) ? s : "";
}

function parseWage(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(String(v).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 2000000) return -1;
  return Math.round(n);
}

function hashPin(pin, salt) {
  return crypto.createHash("sha256").update(String(salt) + ":" + pin).digest("hex");
}

function verifyPin(pin, data) {
  if (!pin || !data || !data.pinHash || !data.pinSalt) return false;
  const h = Buffer.from(hashPin(pin, data.pinSalt), "hex");
  const h2 = Buffer.from(String(data.pinHash), "hex");
  if (h.length !== h2.length) return false;
  return crypto.timingSafeEqual(h, h2);
}

function randomCode(len) {
  const bytes = crypto.randomBytes(len * 2);
  let out = "";
  for (let i = 0; i < len; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

function fmtMin(minutes) {
  const m = Math.max(0, Math.round(minutes || 0));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? (r > 0 ? h + "시간 " + r + "분" : h + "시간") : r + "분";
}

function payOf(minutes, wage) {
  if (!wage || wage <= 0 || !minutes) return 0;
  return Math.round((minutes / 60) * wage);
}

/* ───────────────────────── 저장소 (Vercel Blob) ───────────────────────── */

function storePath(code) {
  return STORE_PREFIX + code + ".json";
}

function blobReady() {
  if (!blobSdk) return false;
  return !!(process.env.BLOB_READ_WRITE_TOKEN || (process.env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN));
}

function isPrecondition(e) {
  if (!e) return false;
  if (e.name === "BlobPreconditionFailedError") return true;
  if (blobSdk && blobSdk.BlobPreconditionFailedError && e instanceof blobSdk.BlobPreconditionFailedError) return true;
  return e.status === 412 || /precondition/i.test(String(e.message || ""));
}

async function loadStore(code) {
  const { get } = blobSdk;
  const pathname = storePath(code);
  const r = await get(pathname, { access: "private", useCache: false });
  if (!r || r.statusCode !== 200 || !r.stream) return null;
  const text = await new Response(r.stream).text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  return { data, etag: r.blob && r.blob.etag, pathname };
}

async function saveStore(st) {
  const { put } = blobSdk;
  st.data.updatedAt = new Date().toISOString();
  const opts = {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60,
  };
  if (st.etag) opts.ifMatch = st.etag;
  const out = await put(st.pathname || storePath(st.data.code), JSON.stringify(st.data), opts);
  st.etag = out && out.etag;
  return out;
}

async function createStoreBlob(data) {
  const { put } = blobSdk;
  const out = await put(storePath(data.code), JSON.stringify(data), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: "application/json; charset=utf-8",
    cacheControlMaxAge: 60,
  });
  return out && out.etag;
}

/* ───────────────────────── 근무 기록 계산 ───────────────────────── */

function wageOf(data, staff) {
  if (data.wages && Object.prototype.hasOwnProperty.call(data.wages, staff)) {
    const w = Number(data.wages[staff]);
    if (Number.isFinite(w) && w >= 0) return w;
  }
  const d = Number(data.defaultWage);
  return Number.isFinite(d) && d >= 0 ? d : 0;
}

function staffRoster(data) {
  const names = new Set(Object.keys(data.wages || {}));
  for (const p of data.punches || []) if (p && p.staff) names.add(p.staff);
  return [...names]
    .sort((a, b) => String(a).localeCompare(String(b), "ko"))
    .map((name) => ({ name, wage: wageOf(data, name) }));
}

/** 출근(in)과 퇴근(out)을 시간순으로 짝지어 근무 기록(pairs)·근무 중(open)·짝 없는 기록(strays)을 만든다. */
function buildView(data) {
  const punches = Array.isArray(data.punches) ? data.punches : [];
  const sorted = punches
    .filter((p) => p && p.staff && (p.type === "in" || p.type === "out"))
    .slice()
    .sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.id || "").localeCompare(String(b.id || "")));
  const per = new Map();
  for (const p of sorted) {
    let s = per.get(p.staff);
    if (!s) {
      s = { open: null, pairs: [], strays: [] };
      per.set(p.staff, s);
    }
    if (p.type === "in") {
      if (s.open) s.strays.push({ ...s.open, note: "no-out" });
      s.open = p;
    } else if (p.type === "out") {
      if (s.open) {
        const minutes = Math.max(0, Math.round(((p.ts || 0) - (s.open.ts || 0)) / 60000));
        s.pairs.push({
          id: s.open.id,
          inId: s.open.id,
          outId: p.id,
          staff: p.staff,
          date: s.open.date,
          outDate: p.date,
          inAt: s.open.at,
          outAt: p.at,
          inTime: s.open.time,
          outTime: p.time,
          minutes,
          cross: p.date !== s.open.date,
          memo: [s.open.memo, p.memo].filter(Boolean).join(" / "),
        });
        s.open = null;
      } else {
        s.strays.push({ ...p, note: "no-in" });
      }
    }
  }
  const pairs = [];
  const open = [];
  const strays = [];
  const nowTs = Date.now();
  for (const [staff, s] of per) {
    for (const r of s.pairs) pairs.push(r);
    if (s.open) {
      open.push({
        id: s.open.id,
        staff,
        date: s.open.date,
        inTime: s.open.time,
        inAt: s.open.at,
        ts: s.open.ts,
        minutesSoFar: Math.max(0, Math.round((nowTs - (s.open.ts || nowTs)) / 60000)),
      });
    }
    for (const x of s.strays) {
      strays.push({
        id: x.id,
        staff,
        type: x.type,
        date: x.date,
        time: x.time,
        at: x.at,
        note: x.note,
        memo: x.memo || "",
      });
    }
  }
  pairs.sort((a, b) => String(b.inAt || "").localeCompare(String(a.inAt || "")));
  open.sort((a, b) => String(a.inAt || "").localeCompare(String(b.inAt || "")));
  return { pairs, open, strays };
}

function staffTodayFromView(view, staffName) {
  const now = kstNow();
  const open = view.open.find((o) => o.staff === staffName) || null;
  const done = view.pairs
    .filter((r) => r.staff === staffName && r.date === now.date)
    .sort((a, b) => String(a.inAt || "").localeCompare(String(b.inAt || "")))
    .map((r) => ({ inTime: r.inTime, outTime: r.outTime, minutes: r.minutes }));
  return {
    date: now.date,
    working: !!open,
    openTime: open ? open.inTime : null,
    openDate: open ? open.date : null,
    openMinutes: open ? open.minutesSoFar : null,
    done,
    doneMinutes: done.reduce((a, b) => a + b.minutes, 0),
  };
}

function summarizeMonth(records, roster, month) {
  const rows = new Map();
  for (const s of roster) rows.set(s.name, { name: s.name, wage: s.wage, days: 0, minutes: 0 });
  for (const r of records) {
    if (String(r.date || "").slice(0, 7) !== month) continue;
    let row = rows.get(r.staff);
    if (!row) {
      row = { name: r.staff, wage: r.wage, days: 0, minutes: 0 };
      rows.set(r.staff, row);
    }
    row.days += 1;
    row.minutes += r.minutes;
  }
  const byStaff = [...rows.values()]
    .map((x) => ({ name: x.name, wage: x.wage, days: x.days, minutes: x.minutes, pay: payOf(x.minutes, x.wage) }))
    .filter((x) => x.days > 0 || roster.some((s) => s.name === x.name));
  const totalMinutes = byStaff.reduce((a, b) => a + b.minutes, 0);
  const totalPay = byStaff.reduce((a, b) => a + b.pay, 0);
  return { month, byStaff, totalMinutes, totalPay };
}

function buildAdminView(data, monthParam) {
  const now = kstNow();
  const view = buildView(data);
  const roster = staffRoster(data);
  const wageMap = new Map(roster.map((s) => [s.name, s.wage]));
  const records = view.pairs.map((r) => {
    const wage = wageMap.has(r.staff) ? wageMap.get(r.staff) : wageOf(data, r.staff);
    return { ...r, month: String(r.date || "").slice(0, 7), wage, pay: payOf(r.minutes, wage) };
  });

  const open = view.open.map((o) => {
    const wage = wageMap.has(o.staff) ? wageMap.get(o.staff) : wageOf(data, o.staff);
    return { ...o, wage };
  });

  const todayDone = records
    .filter((r) => r.date === now.date || r.outDate === now.date)
    .sort((a, b) => String(a.inAt || "").localeCompare(String(b.inAt || "")));

  const staffToday = roster.map((s) => {
    const o = open.find((x) => x.staff === s.name) || null;
    const dones = records.filter((r) => r.staff === s.name && (r.date === now.date || r.outDate === now.date));
    let state = "none";
    if (o) state = "working";
    else if (dones.length) state = "done";
    return {
      name: s.name,
      wage: s.wage,
      state,
      open: o ? { inTime: o.inTime, date: o.date, minutesSoFar: o.minutesSoFar } : null,
      done: dones.map((r) => ({ inTime: r.inTime, outTime: r.outTime, minutes: r.minutes, date: r.date, outDate: r.outDate, cross: r.cross })),
      todayMinutes: dones.reduce((a, b) => a + b.minutes, 0),
    };
  });
  // 기록은 있으나 명단(wages)에 없는 이름도 오늘 현황에 포함
  for (const o of open) {
    if (!staffToday.some((x) => x.name === o.staff)) {
      staffToday.push({
        name: o.staff,
        wage: o.wage,
        state: "working",
        open: { inTime: o.inTime, date: o.date, minutesSoFar: o.minutesSoFar },
        done: [],
        todayMinutes: 0,
      });
    }
  }

  const monthSet = new Set(records.map((r) => r.month).filter(Boolean));
  monthSet.add(now.month);
  const months = [...monthSet].sort().reverse();
  const month = /^\d{4}-\d{2}$/.test(String(monthParam || "")) ? monthParam : now.month;

  return {
    store: {
      code: data.code,
      name: data.name,
      defaultWage: Number(data.defaultWage) || 0,
      createdAt: data.createdAt || null,
      updatedAt: data.updatedAt || null,
    },
    now,
    staff: roster,
    today: {
      date: now.date,
      working: open,
      done: todayDone,
      staff: staffToday,
      workingCount: open.length,
      doneCount: staffToday.filter((x) => x.state === "done").length,
      doneMinutes: todayDone.reduce((a, b) => a + b.minutes, 0),
    },
    records,
    open,
    strays: view.strays,
    months,
    month: summarizeMonth(records, roster, month),
  };
}

/* ───────────────────────── action 처리 ───────────────────────── */

async function handleCreateStore(body) {
  const storeName = normName(body.storeName || body.name);
  if (!storeName) return E(400, "BAD_NAME", "매장 이름을 입력해 주세요.");
  const pin = normPin(body.pin);
  if (!pin) return E(400, "BAD_PIN", "관리자 PIN은 숫자 4자리로 정해 주세요.");
  const w = parseWage(body.defaultWage ?? body.hourlyWage);
  if (w === -1) return E(400, "BAD_WAGE", "시급은 0원 이상의 숫자로 입력해 주세요.");

  for (let attempt = 0; attempt < 6; attempt++) {
    const code = randomCode(CODE_LEN);
    const exists = await loadStore(code);
    if (exists) continue;
    const now = new Date().toISOString();
    const salt = crypto.randomBytes(12).toString("hex");
    const data = {
      v: 1,
      code,
      name: storeName,
      pinSalt: salt,
      pinHash: hashPin(pin, salt),
      defaultWage: w || 0,
      wages: {},
      punches: [],
      createdAt: now,
      updatedAt: now,
    };
    try {
      await createStoreBlob(data);
    } catch (e) {
      if (isPrecondition(e) || /exist|conflict|409/i.test(String(e && e.message))) continue;
      throw e;
    }
    return {
      status: 200,
      body: {
        ok: true,
        storeCode: code,
        storeName,
        checkUrl: SITE_BASE + "/attendance-checkin.html?s=" + code,
        adminUrl: SITE_BASE + "/attendance-admin.html?s=" + code,
      },
    };
  }
  return E(503, "CODE_FULL", "매장 코드를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.");
}

async function handleStoreInfo(body) {
  const code = normCode(body.storeCode || body.code || body.s);
  if (!code) return E(400, "BAD_CODE", "매장 주소가 올바르지 않아요. QR을 다시 찍어 주세요.");
  const st = await loadStore(code);
  if (!st) return E(404, "NO_STORE", "매장을 찾을 수 없어요. QR을 다시 찍어 주세요.");
  return { status: 200, body: { ok: true, storeCode: code, storeName: st.data.name } };
}

async function handleStatus(body) {
  const code = normCode(body.storeCode || body.code || body.s);
  if (!code) return E(400, "BAD_CODE", "매장 주소가 올바르지 않아요. QR을 다시 찍어 주세요.");
  const st = await loadStore(code);
  if (!st) return E(404, "NO_STORE", "매장을 찾을 수 없어요. QR을 다시 찍어 주세요.");
  const data = st.data;
  const staffName = normName(body.staffName);
  const out = { ok: true, storeCode: code, storeName: data.name, now: kstNow() };
  if (staffName) {
    const view = buildView(data);
    const today = staffTodayFromView(view, staffName);
    out.staffName = staffName;
    out.working = today.working;
    out.open = today.working ? { inTime: today.openTime, date: today.openDate, minutesSoFar: today.openMinutes } : null;
    out.today = today;
    out.wage = wageOf(data, staffName);
  }
  return { status: 200, body: out };
}

async function handlePunch(type, body) {
  const code = normCode(body.storeCode);
  if (!code) return E(400, "BAD_CODE", "매장 코드가 올바르지 않아요.");
  const staffName = normName(body.staffName);
  if (!staffName) return E(400, "BAD_NAME", "이름을 입력해 주세요.");
  const memo = typeof body.memo === "string" ? body.memo.trim().slice(0, 60) : "";
  const hourlyWage = parseWage(body.hourlyWage === undefined ? body.wage : body.hourlyWage);
  if (hourlyWage === -1) return E(400, "BAD_WAGE", "시급은 0원 이상의 숫자로 입력해 주세요.");

  for (let attempt = 0; attempt < 4; attempt++) {
    const st = await loadStore(code);
    if (!st) return E(404, "NO_STORE", "매장을 찾을 수 없어요. QR을 다시 찍어 주세요.");
    const data = st.data;
    const ts = Date.now();
    const now = kstNow(ts);
    const view = buildView(data);
    const open = view.open.find((o) => o.staff === staffName) || null;

    if (type === "in") {
      if (open) {
        return {
          status: 409,
          body: {
            ok: false,
            code: "ALREADY_IN",
            message: staffName + "님은 " + open.inTime + "에 이미 출근 처리돼 있어요. 🔴 퇴근 확인을 눌러 주세요.",
            staffName,
            storeName: data.name,
            open: { inTime: open.inTime, date: open.date, minutesSoFar: open.minutesSoFar },
            today: staffTodayFromView(view, staffName),
          },
        };
      }
    } else if (!open) {
      return {
        status: 409,
        body: {
          ok: false,
          code: "NO_IN",
          message: "출근 기록이 없어요. 먼저 🟢 출근 확인을 눌러 주세요.",
          staffName,
          storeName: data.name,
          today: staffTodayFromView(view, staffName),
        },
      };
    }

    const event = {
      id: "p_" + crypto.randomBytes(5).toString("hex"),
      staff: staffName,
      type,
      ts,
      at: now.at,
      date: now.date,
      time: now.time,
      memo,
    };
    data.punches = Array.isArray(data.punches) ? data.punches : [];
    data.punches.push(event);
    if (hourlyWage !== undefined) {
      data.wages = data.wages || {};
      data.wages[staffName] = hourlyWage;
    }

    try {
      await saveStore(st);
    } catch (e) {
      if (isPrecondition(e)) continue;
      throw e;
    }

    const after = buildView(data);
    const today = staffTodayFromView(after, staffName);
    const res = {
      ok: true,
      type,
      staffName,
      storeName: data.name,
      storeCode: code,
      date: now.date,
      time: now.time,
      at: now.at,
      working: type === "in",
      today,
    };
    if (type === "in") {
      res.message = staffName + "님 " + now.time + " 출근 완료!";
    } else {
      const minutes = Math.max(0, Math.round((ts - (open.ts || ts)) / 60000));
      const wage = wageOf(data, staffName);
      res.minutes = minutes;
      res.wage = wage;
      res.pay = payOf(minutes, wage);
      res.inTime = open.inTime;
      res.cross = open.date !== now.date;
      res.message = staffName + "님 " + now.time + " 퇴근 완료! (근무 " + fmtMin(minutes) + ")";
    }
    return { status: 200, body: res };
  }
  return E(409, "BUSY", "저장이 겹쳤어요. 한 번 더 눌러 주세요.");
}

async function handleAdmin(action, body) {
  const code = normCode(body.storeCode);
  if (!code) return E(400, "BAD_CODE", "매장 코드가 올바르지 않아요.");
  const pin = normPin(body.pin) || String(body.pin == null ? "" : body.pin).trim();

  for (let attempt = 0; attempt < 4; attempt++) {
    const st = await loadStore(code);
    if (!st) return E(404, "NO_STORE", "매장을 찾을 수 없어요. 매장 코드를 확인해 주세요.");
    const data = st.data;

    const lockUntil = data.lockUntil ? Date.parse(data.lockUntil) : 0;
    if (lockUntil && lockUntil > Date.now()) {
      const mins = Math.max(1, Math.ceil((lockUntil - Date.now()) / 60000));
      return E(429, "LOCKED", "PIN을 " + PIN_MAX_TRY + "번 잘못 입력해 잠시 잠겼어요. " + mins + "분 뒤에 다시 시도해 주세요.");
    }

    if (!verifyPin(pin, data)) {
      data.failCount = (Number(data.failCount) || 0) + 1;
      let msg = "PIN이 맞지 않아요. (" + data.failCount + "/" + PIN_MAX_TRY + ")";
      if (data.failCount >= PIN_MAX_TRY) {
        data.failCount = 0;
        data.lockUntil = new Date(Date.now() + PIN_LOCK_MIN * 60000).toISOString();
        msg = "PIN을 " + PIN_MAX_TRY + "번 잘못 입력해 잠시 잠겼어요. " + PIN_LOCK_MIN + "분 뒤에 다시 시도해 주세요.";
      }
      try {
        await saveStore(st);
      } catch (e) {
        /* 실패 횟수 저장 실패는 무시 */
      }
      return E(401, "BAD_PIN", msg);
    }

    // PIN 통과 → 실패 횟수 초기화
    let dirty = false;
    if (data.failCount) {
      data.failCount = 0;
      dirty = true;
    }
    if (data.lockUntil) {
      delete data.lockUntil;
      dirty = true;
    }

    if (action === "admin-list") {
      if (dirty) {
        try {
          await saveStore(st);
        } catch (e) {
          /* 무시 */
        }
      }
      return { status: 200, body: Object.assign({ ok: true }, buildAdminView(data, body.month)) };
    }

    if (action === "admin-update-wage") {
      const staffName = normName(body.staffName);
      let message = "";
      if (staffName) {
        const w = parseWage(body.hourlyWage === undefined ? body.wage : body.hourlyWage);
        if (w === -1 || w === undefined) return E(400, "BAD_WAGE", "시급은 0원 이상의 숫자로 입력해 주세요.");
        data.wages = data.wages || {};
        data.wages[staffName] = w;
        message = staffName + "님 시급을 " + w.toLocaleString("ko-KR") + "원으로 저장했어요.";
      } else {
        const w = parseWage(body.defaultWage);
        if (w === -1 || w === undefined) return E(400, "BAD_WAGE", "기본 시급은 0원 이상의 숫자로 입력해 주세요.");
        data.defaultWage = w;
        message = "기본 시급을 " + w.toLocaleString("ko-KR") + "원으로 저장했어요.";
      }
      try {
        await saveStore(st);
      } catch (e) {
        if (isPrecondition(e)) continue;
        throw e;
      }
      return { status: 200, body: Object.assign({ ok: true, message }, buildAdminView(data, body.month)) };
    }

    if (action === "admin-delete") {
      const rawIds = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
      const ids = new Set(rawIds.map((x) => String(x || "").trim()).filter(Boolean));
      if (!ids.size) return E(400, "BAD_IDS", "삭제할 기록을 찾지 못했어요.");
      if (ids.size > 100) return E(400, "BAD_IDS", "한 번에 너무 많은 기록이에요.");
      const before = (data.punches || []).length;
      data.punches = (data.punches || []).filter((p) => !ids.has(String(p.id)));
      const deleted = before - data.punches.length;
      if (!deleted) return E(404, "NO_RECORD", "이미 삭제된 기록이에요.");
      try {
        await saveStore(st);
      } catch (e) {
        if (isPrecondition(e)) continue;
        throw e;
      }
      return {
        status: 200,
        body: Object.assign({ ok: true, deleted, message: "기록 " + deleted + "건을 삭제했어요." }, buildAdminView(data, body.month)),
      };
    }

    return E(404, "BAD_ACTION", "알 수 없는 요청이에요.");
  }
  return E(409, "BUSY", "저장이 동시에 일어났어요. 다시 한 번 시도해 주세요.");
}

/* ───────────────────────── 엔트리 ───────────────────────── */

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
    const merged = Object.assign({}, q, body, {
      storeCode: body.storeCode || q.storeCode || body.store || q.s || qUrl.get("s") || qUrl.get("storeCode") || "",
    });

    if (action === "health" || (!action && method === "GET")) {
      return send(res, 200, {
        ok: true,
        service: "attendance",
        storage: blobSdk ? (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID ? "vercel-blob" : "vercel-blob (env missing)") : "sdk missing",
        blobSdk: !!blobSdk,
        hasToken: !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL_OIDC_TOKEN),
        hasStoreId: !!process.env.BLOB_STORE_ID,
        now: kstNow(),
      });
    }

    if (!action) return send(res, 400, (E(400, "BAD_ACTION", "action 값을 지정해 주세요.").body));

    if (method === "GET" && !["status", "store-info"].includes(action)) {
      return send(res, 405, E(405, "METHOD", "POST로 요청해 주세요.").body);
    }

    // BLOB_READ_WRITE_TOKEN 없이도 OIDC(BLOB_STORE_ID + VERCEL_OIDC_TOKEN)가 있으면 SDK가 처리한다.
    if (!blobReady()) {
      return send(res, 503, E(503, "DB_NOT_READY", "저장소가 아직 연결되지 않았어요.").body);
    }

    let out;
    switch (action) {
      case "create-store":
        out = await handleCreateStore(merged);
        break;
      case "store-info":
        out = await handleStoreInfo(merged);
        break;
      case "status":
        out = await handleStatus(merged);
        break;
      case "punch": {
        const t = String(body.type || q.type || "").trim().toLowerCase();
        const type = t === "in" || t === "checkin" || t === "출근" ? "in" : t === "out" || t === "checkout" || t === "퇴근" ? "out" : "";
        if (!type) return send(res, 400, E(400, "BAD_TYPE", "type은 in 또는 out 이어야 해요.").body);
        out = await handlePunch(type, merged);
        break;
      }
      case "checkin":
        out = await handlePunch("in", merged);
        break;
      case "checkout":
        out = await handlePunch("out", merged);
        break;
      case "admin-list":
      case "admin-update-wage":
      case "admin-delete":
        out = await handleAdmin(action, merged);
        break;
      default:
        out = E(404, "BAD_ACTION", "알 수 없는 요청이에요: " + action);
    }
    return send(res, out.status, out.body);
  } catch (err) {
    console.error("[attendance] error:", err && (err.stack || err.message || err));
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
