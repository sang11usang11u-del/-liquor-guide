/**
 * 네이버 플레이스 순위 조회 무료 중계 서버 (Vercel Serverless Function 초안, Node.js 18+)
 *
 * 파일 위치: 프로젝트 루트/api/place-rank.js  (+ vercel.json)
 * 호출: https://<프로젝트>.vercel.app/api/place-rank?action=check&query=마산%20주류도매&name=동림주류&top=3
 *   action = check | search | place | health
 *
 * Vercel Hobby(무료) 플랜: 가입은 GitHub 계정(@sang11usang11u-del)으로 로그인 한 번,
 * 함수 호출 100만 회/월, Active CPU 4시간/월, 최대 실행 300초(Fluid compute 기본).
 * 대시보드에서 Add New → Project → GitHub 저장소 연결 → Deploy (또는 vercel CLI).
 */

const UA_MOBILE =
  "Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonObjectEnd(s, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function parseSearchHtml(html) {
  const marker = "__RQ_STREAMING_STATE__.push(";
  let pos = 0;
  let data = null;
  while (pos < html.length) {
    const i = html.indexOf(marker, pos);
    if (i < 0) break;
    let s = i + marker.length;
    while (s < html.length && /\s/.test(html[s])) s++;
    if (html[s] !== "{") {
      pos = i + marker.length;
      continue;
    }
    const e = jsonObjectEnd(html, s);
    if (e < 0) break;
    pos = e;
    let obj;
    try {
      obj = JSON.parse(html.slice(s, e));
    } catch (_) {
      continue;
    }
    for (const q of (obj && obj.queries) || []) {
      const d = q && q.state && q.state.data;
      if (d && Array.isArray(d.items)) data = d;
    }
  }
  return data;
}

function unescapeJsonString(v) {
  try {
    return JSON.parse('"' + v + '"');
  } catch (_) {
    return v;
  }
}

function parsePlaceHtml(html, id) {
  const idx = html.indexOf("PlaceDetailBase:" + id);
  if (idx < 0) return null;
  const chunk = html.slice(idx, idx + 12000);
  const num = (key) => {
    const m = chunk.match(new RegExp('"' + key + '":(null|-?\\d+(?:\\.\\d+)?)'));
    return m && m[1] !== "null" ? Number(m[1]) : null;
  };
  const str = (key) => {
    const m = chunk.match(new RegExp('"' + key + '":"((?:[^"\\\\]|\\\\.)*)"'));
    return m ? unescapeJsonString(m[1]) : null;
  };
  let avgRating = null;
  const statsIdx = html.indexOf("VisitorReviewStatsResult:" + id);
  if (statsIdx >= 0) {
    const sc = html.slice(statsIdx, statsIdx + 1600);
    const m = sc.match(/"avgRating":(null|-?\d+(?:\.\d+)?)/);
    if (m && m[1] !== "null") avgRating = Number(m[1]);
  }
  return {
    id: String(id),
    name: str("name"),
    category: str("category"),
    roadAddress: str("roadAddress"),
    address: str("address"),
    phone: str("phone"),
    visitorReviewsTotal: num("visitorReviewsTotal"),
    visitorReviewsTextReviewTotal: num("visitorReviewsTextReviewTotal"),
    cafeBlogReviewsTotal: num("cafeBlogReviewsTotal"),
    avgRating,
  };
}

async function fetchText(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA_MOBILE, "Accept-Language": "ko-KR,ko;q=0.9" },
      signal: ctrl.signal,
      redirect: "follow",
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, ms: Date.now() - t0 };
  } finally {
    clearTimeout(t);
  }
}

async function naverSearch(query) {
  const url =
    "https://m.map.naver.com/search2/search.naver?query=" + encodeURIComponent(query) + "&sm=hty&style=v5";
  const r = await fetchText(url);
  if (!r.ok) return { ok: false, status: r.status, ms: r.ms };
  const data = parseSearchHtml(r.text);
  if (!data) return { ok: false, status: r.status, ms: r.ms, error: "no_search_data" };
  const items = data.items.map((it, i) => ({
    rank: i + 1,
    id: String(it.id),
    name: it.name,
    category: it.category,
    address: it.address,
    roadAddress: it.roadAddress,
    tel: it.tel || null,
    lat: it.latitude,
    lng: it.longitude,
  }));
  return {
    ok: true, status: r.status, ms: r.ms, totalCount: data.totalCount, returned: items.length,
    hasNextPage: !!(data.pageInfo && data.pageInfo.hasNextPage), items,
  };
}

async function naverPlace(id) {
  const r = await fetchText("https://m.place.naver.com/place/" + encodeURIComponent(id) + "/home");
  if (!r.ok) return { ok: false, id: String(id), status: r.status };
  const p = parsePlaceHtml(r.text, id);
  if (!p) return { ok: false, id: String(id), status: r.status, error: "no_apollo" };
  return { ok: true, ms: r.ms, ...p };
}

const normName = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();

function findTarget(items, { id, name }) {
  if (id) {
    const byId = items.find((it) => it.id === String(id));
    if (byId) return byId;
  }
  if (name) {
    const n = normName(name);
    const exact = items.find((it) => normName(it.name) === n);
    if (exact) return exact;
    return items.find((it) => normName(it.name).includes(n) || n.includes(normName(it.name))) || null;
  }
  return null;
}

module.exports = async function handler(req, res) {
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }
  const q = req.query || {};
  const action = String(q.action || "health");
  const kst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace("Z", "+09:00");
  try {
    if (action === "health") {
      const r = await naverSearch("주류도매");
      res.setHeader("Cache-Control", "no-store");
      res.status(r.ok ? 200 : 502).json({
        ok: !!r.ok, naverStatus: r.status, naverMs: r.ms, parsedCount: r.items ? r.items.length : 0,
        totalCount: r.totalCount ?? null, checkedAt: kst(),
      });
      return;
    }
    if (action === "search") {
      const query = String(q.query || "").trim();
      if (!query || query.length > 60) {
        res.status(400).json({ ok: false, error: "query_required_or_too_long" });
        return;
      }
      const r = await naverSearch(query);
      if (!r.ok) {
        res.status(502).json({ ok: false, error: "naver_failed", status: r.status });
        return;
      }
      res.setHeader("Cache-Control", "public, s-maxage=300");
      res.json({ ok: true, query, searchedAt: kst(), totalCount: r.totalCount, returned: r.returned,
        hasNextPage: r.hasNextPage, maxRankAvailable: 75, ms: r.ms, items: r.items });
      return;
    }
    if (action === "place") {
      const ids = String(q.ids || q.id || "").split(",").map((s) => s.trim())
        .filter((s) => /^\d{3,15}$/.test(s)).slice(0, 5);
      if (!ids.length) {
        res.status(400).json({ ok: false, error: "id_required" });
        return;
      }
      const results = await Promise.all(ids.map((id) => naverPlace(id)));
      res.setHeader("Cache-Control", "public, s-maxage=300");
      res.json({ ok: true, fetchedAt: kst(),
        places: results.map((r) => (r.ok ? r : { id: r.id, error: r.error || "naver_failed", status: r.status })),
        note: "저장수(saveCount)는 네이버 공개 데이터에 없습니다." });
      return;
    }
    if (action === "check") {
      const query = String(q.query || "").trim();
      const name = String(q.name || "").trim();
      const id = String(q.id || "").trim();
      const top = Math.max(0, Math.min(5, parseInt(q.top, 10) || 3));
      if (!query || query.length > 60 || (!name && !id)) {
        res.status(400).json({ ok: false, error: "params_required: query + (name or id)" });
        return;
      }
      const r = await naverSearch(query);
      if (!r.ok) {
        res.status(502).json({ ok: false, error: "naver_failed", status: r.status });
        return;
      }
      const target = findTarget(r.items, { id, name });
      const detailIds = [];
      if (target) detailIds.push(target.id);
      for (const it of r.items) {
        if (detailIds.length >= top + (target ? 1 : 0)) break;
        if (!detailIds.includes(it.id)) detailIds.push(it.id);
      }
      const details = await Promise.all(detailIds.map((pid) => naverPlace(pid)));
      const dmap = {};
      for (const d of details) if (d.ok) dmap[d.id] = d;
      const withDetail = (it) => {
        const d = dmap[it.id] || {};
        return { rank: it.rank, id: it.id, name: it.name, category: it.category, roadAddress: it.roadAddress,
          address: it.address, tel: it.tel, lat: it.lat, lng: it.lng,
          visitorReviewsTotal: d.visitorReviewsTotal ?? null,
          visitorReviewsTextReviewTotal: d.visitorReviewsTextReviewTotal ?? null,
          cafeBlogReviewsTotal: d.cafeBlogReviewsTotal ?? null, avgRating: d.avgRating ?? null };
      };
      res.setHeader("Cache-Control", "public, s-maxage=180");
      res.json({
        ok: true, query, searchedAt: kst(), totalCount: r.totalCount, returned: r.returned,
        maxRankAvailable: 75, found: !!target, rank: target ? target.rank : null,
        rankNote: target ? "네이버 지도 모바일 검색 정확도순(relativity) 기준"
          : "상위 " + r.returned + "위 안에 해당 매장이 없습니다(모바일 웹은 최대 75위까지 제공).",
        target: target ? withDetail(target) : null,
        top: r.items.slice(0, top).map(withDetail),
        ms: r.ms,
        note: "저장수(saveCount)는 네이버 공개 데이터에 없습니다. 블로그 리뷰는 cafeBlogReviewsTotal(블로그+카페 리뷰 합계)입니다.",
      });
      return;
    }
    res.status(400).json({ ok: false, error: "unknown_action" });
  } catch (e) {
    res.status(500).json({ ok: false, error: "internal_error", detail: String(e) });
  }
};
