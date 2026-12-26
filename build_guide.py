# -*- coding: utf-8 -*-
"""Build static <a href> cards into work/alcohol-sales-guide/index.html and work/gh_pages_deploy/index.html."""
import base64
import datetime
import html
import json
import pathlib
import re

ROOT = pathlib.Path("work/alcohol-sales-guide")
INLINE_ARCHIVE = pathlib.Path("work/alcohol-sales-guide-inline-archive")
# (v=121) 미니앱 전용 WebP 최적화 아카이브 — 최대 720px·q74로 재압축한 만화를 data:image/webp URI로 인라인한다.
# 원본 JPEG 아카이브(INLINE_ARCHIVE)는 백업으로 그대로 두고, 여기 없는 것만 예전 방식(JPEG data URI)으로 떨어진다.
INLINE_ARCHIVE_WEBP = pathlib.Path("work/alcohol-sales-guide-inline-archive-webp")
DEPLOY = pathlib.Path("work/gh_pages_deploy")
RAW_BASE = "https://raw.githubusercontent.com/sang11usang11u-del/-liquor-guide/main/"


def esc(s: str) -> str:
    return html.escape(str(s or ""), quote=True)


def fmt(s: str) -> str:
    return re.sub(r"==([^=]+)==", r'<span class="pt">\1</span>', esc(s))


# 모든 페이지(카드) 테두리·배지 색을 하나로 통일한다: 굵은 레드.
RED = "#EF4444"
RED_SOFT = "rgba(239, 68, 68, 0.24)"


def img_src_for_miniapp(card_img: str) -> str:
    if (ROOT / card_img).exists():
        return esc(card_img)
    # (v=121) WebP 최적화 아카이브 우선(파일명의 확장자와 무관하게 같은 stem의 .webp)
    wb = INLINE_ARCHIVE_WEBP / (pathlib.PurePosixPath(card_img).stem + ".webp")
    if wb.exists():
        b64 = base64.b64encode(wb.read_bytes()).decode("ascii")
        return f"data:image/webp;base64,{b64}"
    arch = INLINE_ARCHIVE / card_img
    if arch.exists():
        b64 = base64.b64encode(arch.read_bytes()).decode("ascii")
        return f"data:image/jpeg;base64,{b64}"
    return esc(card_img)


# 미니앱 전용 추가 만화 모음(comics_extra.js)에 data URI로 들어 있는 키들.
# 폴더 80개 파일·페이지 20,480KB 한도 때문에 파일로 넣지 못한 만화는
# 895×1120 크기의 빈 SVG를 src에 두고 data-comic 키로 comicsImgInit이 실제 data URI로 바꿔 끼운다(404 방지).
EXTRA_PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='895' height='1120'%3E%3C/svg%3E"


EXTRA_FILES = ["comics_extra.js", "comics_extra2.js"]  # 5120KB 파일당 한도 때문에 둘로 나눠 담는다


def extra_comic_keys() -> set:
    keys = set()
    for name in EXTRA_FILES:
        p = ROOT / name
        if p.exists():
            keys |= set(re.findall(r'"([0-9A-Za-z_]+\.jpg)"\s*:', p.read_text(encoding="utf-8", errors="ignore")))
    return keys


def render_cards(items: list[dict], use_inline: bool = True) -> str:
    extra_keys = extra_comic_keys() if use_inline else set()
    sorted_items = sorted(items, key=lambda x: x["id"], reverse=True)
    parts = []
    for idx, it in enumerate(sorted_items):
        page_no = idx + 1
        page_label = f"{page_no}페이지"
        color, color_soft = RED, RED_SOFT
        steps_html = "".join(f"<li>{fmt(st)}</li>" for st in it.get("steps", []))
        targets_html = "".join(
            f'<span class="target-tag">#{esc(tg)}</span>' for tg in it.get("targets", [])
        )
        card_imgs = it.get("cardImages") or ([it["cardImage"]] if it.get("cardImage") else [])
        visual_html = ""
        if card_imgs:
            # 그림 카드는 토글 없이 카드 안에 처음부터 보이게 한다(누르면 라이트박스로 확대).
            boxes = []
            for img_idx, card_img in enumerate(card_imgs, 1):
                if use_inline and card_img in extra_keys:
                    src_val = EXTRA_PLACEHOLDER
                    extra_attr = f' data-comic="{esc(card_img)}"'
                else:
                    src_val = img_src_for_miniapp(card_img) if use_inline else esc(card_img)
                    extra_attr = ""
                boxes.append(
                    f'<div class="card-visual-box" id="vis-{it["id"]}-{img_idx}">'
                    f'<img src="{src_val}"{extra_attr} alt="{esc(it["title"])}" />'
                    f"</div>"
                )
            visual_html = "\n".join(boxes)
        src_text = esc(it.get("source", ""))
        src_url = it.get("sourceUrl", "")
        src_links = it.get("sourceLinks") or []
        source_html = ""
        if src_links:
            inner = " · ".join(
                f'<a href="{esc(lk.get("url", ""))}">{esc(lk.get("text", ""))}</a>'
                for lk in src_links
            )
            source_html = f'<div class="source-row"><b>출처:</b> {inner}</div>'
        elif src_text or src_url:
            if src_url:
                source_html = (
                    f'<div class="source-row"><b>출처:</b> '
                    f'<a href="{esc(src_url)}">{src_text or esc(src_url)}</a>'
                    f"</div>"
                )
            else:
                source_html = f'<div class="source-row"><b>출처:</b> <span>{src_text}</span></div>'

        search_blob = " ".join([
            it.get("title", ""),
            it.get("summary", ""),
            it.get("why", ""),
            it.get("effect", ""),
            it.get("category", ""),
            " ".join(it.get("steps", [])),
            " ".join(it.get("targets", [])),
            it.get("source", ""),
        ])
        parts.append(
            f'<article class="card" data-page="{page_no}" data-cat="{esc(it.get("category", ""))}" '
            f'data-date="{esc(it.get("date", ""))}" data-search="{esc(search_blob)}" '
            f'style="--pc:{color};--pc-soft:{color_soft};">'
            f'<div class="card-top"><div class="badges">'
            f'<span class="num">{page_label}</span>'
            f'<span class="cat">{esc(it.get("category", ""))}</span>'
            f'</div><span class="date-tag">{esc(it.get("date", ""))}</span></div>'
            f'<h2>{esc(it.get("title", ""))}</h2>'
            f"{visual_html}"
            f'<p class="summary">{fmt(it.get("summary", ""))}</p>'
            f'<div class="box"><div class="box-title">💡 왜 술 소비량이 늘까요?</div>{fmt(it.get("why", ""))}</div>'
            f'<div class="box"><div class="box-title">✅ 매장에서 바로 할 준비</div><ol class="steps">{steps_html}</ol></div>'
            f'<div class="effect"><b>기대 효과:</b> {fmt(it.get("effect", ""))}</div>'
            f'<div class="targets">{targets_html}</div>'
            f"{source_html}"
            f"</article>"
        )
    parts.append('<div class="empty" id="guideEmpty" style="display:none;">조건에 맞는 가이드가 아직 없어요.</div>')
    return "\n".join(parts)


def main():
    data_raw = (ROOT / "data.js").read_text(encoding="utf-8")
    m = re.search(r"window\.GUIDE_DATA\s*=\s*(\{.*\})\s*;?\s*$", data_raw, re.S)
    assert m, "Could not parse GUIDE_DATA"
    data = json.loads(m.group(1))

    index_html = (ROOT / "index.html").read_text(encoding="utf-8")
    cards_html = render_cards(data.get("items", []))
    # 실전 가이드 목록은 #view-archive 전용 창 안에 있고, 목록 뒤에 <!-- /guideList --> 표시가 있다.
    new_index, n = re.subn(
        r'<div class="list" id="guideList">.*?</div>\s*\n\s*<!-- /guideList -->',
        lambda _m: (
            f'<div class="list" id="guideList">\n{cards_html}\n    </div>\n'
            f'    <!-- /guideList -->'
        ),
        index_html,
        count=1,
        flags=re.S,
    )
    assert n == 1, "Could not find #guideList block"

    nc_path = ROOT / "namecard_joosangdon.jpg"
    if nc_path.exists():
        b64 = base64.b64encode(nc_path.read_bytes()).decode("ascii")
        nc_script = f'<script id="namecardDataScript">window.NAMECARD_DATA_URL = "data:image/jpeg;base64,{b64}";</script>'
        new_index = re.sub(
            r'<script id="namecardDataScript">.*?</script>',
            lambda _m: nc_script,
            new_index,
            count=1,
            flags=re.S,
        )

    # (v=109) 버전 고정 — index.html의 window.__LOUNGE_VER__ 를 읽어 og/twitter 버전과 배포 version.json을 맞춘다.
    # 버전을 올릴 때는 index.html의 window.__LOUNGE_VER__ = NNN 만 바꾸고 빌드하면 된다.
    ver_m = re.search(r"window\.__LOUNGE_VER__\s*=\s*(\d+)", new_index)
    assert ver_m, "window.__LOUNGE_VER__ not found in index.html"
    lounge_ver = int(ver_m.group(1))
    new_index = re.sub(r"(og_lounge_v6\.jpg\?v=)\d+", lambda m: m.group(1) + str(lounge_ver), new_index)

    (ROOT / "index.html").write_text(new_index, encoding="utf-8")

    # Build standalone deploy HTML (uses raw GitHub URLs, no base64 bloat)
    deploy_cards_html = render_cards(data.get("items", []), use_inline=False)
    deploy_index, _ = re.subn(
        r'<div class="list" id="guideList">.*?</div>\s*\n\s*<!-- /guideList -->',
        lambda _m: (
            f'<div class="list" id="guideList">\n{deploy_cards_html}\n    </div>\n'
            f'    <!-- /guideList -->'
        ),
        new_index,
        count=1,
        flags=re.S,
    )
    app_js = (ROOT / "app.js").read_text(encoding="utf-8")
    area_js = (ROOT / "area.js").read_text(encoding="utf-8") if (ROOT / "area.js").exists() else ""
    deploy_html = deploy_index
    deploy_data = data_raw
    deploy_app = app_js
    deploy_area = area_js

    imgs = {"donglim_logo.png", "donglim_logo.jpg", "hero_truck.jpg", "liquor_wok_oneshot.jpg", "namecard_joosangdon.jpg"}
    for it in data.get("items", []):
        if it.get("cardImage"):
            imgs.add(it["cardImage"])
        for ci in it.get("cardImages", []):
            if ci:
                imgs.add(ci)
    for lq in data.get("newLiquors", []):
        if lq.get("image"):
            imgs.add(lq["image"])
    for rc in data.get("recommendedLiquors", []):
        if rc.get("image"):
            imgs.add(rc["image"])

    for img in sorted(imgs):
        deploy_html = deploy_html.replace(f'"{img}"', f'"{RAW_BASE}{img}"')
        deploy_data = deploy_data.replace(f'"{img}"', f'"{RAW_BASE}{img}"')
        deploy_app = deploy_app.replace(f'"{img}"', f'"{RAW_BASE}{img}"')

    lineup_path = ROOT / "lineup_data.js"
    if lineup_path.exists():
        lineup_js = lineup_path.read_text(encoding="utf-8")
        deploy_html = deploy_html.replace('<script src="lineup_data.js"></script>', f"<script>\n{lineup_js}\n</script>")
    # 미니앱(오프라인 웹뷰) 전용 data URI 사진 모음 lineup_imgs.js는 배포본(웹)에서는 쓰지 않는다.
    # 배포본은 lineup_imgs/*.webp 파일을 상대 주소로 불러온다.
    deploy_html = deploy_html.replace('  <script src="lineup_imgs.js"></script>\n', '')
    # 미니앱(오프라인 웹뷰) 전용 만화 data URI 모음 comics_imgs.js 도 배포본(웹)에서는 쓰지 않는다.
    # 배포본은 gm_*/mz_* .jpg 파일을 상대 주소로 직접 불러온다.
    deploy_html = re.sub(r'[ \t]*<script src="comics_imgs\.js"></script>[ \t]*\r?\n?', '', deploy_html, count=1)
    # 미니앱 전용 추가 만화 data URI 모음(comics_extra.js / comics_extra2.js)도 배포본(웹)에서는 뺀다(웹은 raw GitHub의 jpg 파일을 쓴다).
    deploy_html = re.sub(r'[ \t]*<script src="comics_extra\.js"></script>[ \t]*\r?\n?', '', deploy_html, count=1)
    deploy_html = re.sub(r'[ \t]*<script src="comics_extra2\.js"></script>[ \t]*\r?\n?', '', deploy_html, count=1)
    deploy_html = re.sub(r'[ \t]*<script id="comicsImgInit">.*?</script>[ \t]*\r?\n?', '', deploy_html, count=1, flags=re.S)
    # 미니앱 원본의 data-comic="gm_10_1.jpg" 속성은 배포본(웹)에서 실제 상대 주소 src="gm_10_1.jpg" 로 바꿔 직접 불러온다.
    deploy_html = deploy_html.replace('data-comic="', 'src="')
    deploy_html = deploy_html.replace('<script src="data.js"></script>', f"<script>\n{deploy_data}\n</script>")
    deploy_html = deploy_html.replace('<script src="app.js"></script>', f"<script>\n{deploy_app}\n</script>")
    if deploy_area:
        deploy_html = deploy_html.replace('<script src="area.js"></script>', f"<script>\n{deploy_area}\n</script>")
    (DEPLOY / "index.html").write_text(deploy_html, encoding="utf-8")
    # (v=109) version.json — 페이지 가드가 no-store로 읽어 최신 버전(v)이면 location.replace로 갱신한다.
    # 배포 폴더(GitHub Pages)에만 둔다. 미니앱(오프라인)은 fetch 실패 시 조용히 무시한다.
    kst = datetime.timezone(datetime.timedelta(hours=9))
    built = datetime.datetime.now(kst).replace(microsecond=0).isoformat()
    (DEPLOY / "version.json").write_text(
        json.dumps({"v": lounge_ver, "built": built}, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(
        f"Built static index.html ({len(new_index)} bytes) and deploy index.html ({len(deploy_html)} bytes) · v={lounge_ver} · {built}"
    )


if __name__ == "__main__":
    main()
