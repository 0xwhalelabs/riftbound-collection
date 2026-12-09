# -*- coding: utf-8 -*-
"""Riftbound TCG card scraper.

Fetches English cards from playriftbound.com (Next.js data endpoint)
and Chinese cards from lol-api.playloltcg.com, merges them by card code,
and writes data/cards.json for the collection web app.

Usage: python scrape.py
"""
import json
import re
import sys
import urllib.request

EN_GALLERY_URL = "https://playriftbound.com/en-us/card-gallery/"
EN_DATA_URL = "https://playriftbound.com/_next/data/{build_id}/en-us/card-gallery.json"
KR_GALLERY_URL = "https://playriftbound.com/ko-kr/card-gallery/"
KR_DATA_URL = "https://playriftbound.com/_next/data/{build_id}/ko-kr/card-gallery.json"
CN_API_URL = "https://lol-api.playloltcg.com/xcx/card/searchCardCraftWeb"

# CN rarity code -> standard rarity id
CN_RARITY_MAP = {
    "rune_dust": "common",
    "rune_glimmer": "uncommon",
    "rune_shard": "rare",
    "rune_core": "epic",
    "rune_legend": "showcase",
}

# 공식 갤러리에 세트 이름이 없는 세트(중문판 전용·한정판·프로모)의 표시 이름 (2026-12-09)
EXTRA_SET_NAMES = {
    "W26": "Worlds 2026 Edition",
    "KDA": "K/DA Couture Collection",
    "T1A": "T1 Worlds Champion Player Bundle",
    "T1S": "T1 Worlds Champion Signature Edition",
    "RWB": "Worlds Bundle 2025",
    "SGN": "Secret Garden",
    "PR": "Promotional Cards",
    "OPP": "Organized Play Promos",
    "JDG": "Judge Promos",
    "ARC": "Project K Arcane Collab",
    "FND": "Project K Promo",
    "WAL": "RBWHALE (Fan Card)",
}

# TCGplayer(tcgcsv) 그룹 약자 -> 우리 세트. 공식 갤러리에 없는 영문 한정판·프로모 카드.
# 아직 발매 전인 그룹(발매일이 오늘 이후)은 넣지 않는다.
TCG_EXTRA_GROUPS = {
    "RXK/DA": "KDA",
    "T12025": "T1",     # 번호 앞 T1A/T1S로 세트를 나눈다
    "RWB": "RWB",
    "PR": "PR",
    "OPP": "OPP",
    "JDG": "JDG",
}
# K/DA 영문판 번호 -> 중문판 코드 (같은 그림, 번호 순서만 다름: 카드 이미지로 확인)
KDA_EN_TO_CODE = {"001*": "KDA-K02", "002*": "KDA-K04", "003*": "KDA-K03", "004*": "KDA-K01", "005*": "KDA-K05"}
# 상품 이름 끝 괄호 중 '어느 상품에 들었는지'만 말하는 것 (변형 이름에서 뺀다)
TCG_BUNDLE_TAGS = {"T1 Worlds Champion Player Bundle", "T1 Worlds Champion Signature Edition Bundle"}
TCG_TYPE_MAP = {
    "champion unit": "unit", "signature unit": "unit", "unit": "unit", "token": "unit",
    "legend": "legend", "spell": "spell", "signature spell": "spell", "gear": "gear",
    "battlefield": "battlefield", "rune": "rune",
}
TCG_RARITY_MAP = {"promo": "promo", "showcase": "showcase", "common": "common",
                  "uncommon": "uncommon", "rare": "rare", "epic": "epic"}

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    "Accept": "application/json, text/html",
}


def http_get(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read().decode("utf-8")


def http_post_json(url, payload):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url, data=data,
        headers={**HEADERS, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def normalize_code(code):
    """UNL-131/219 -> UNL-131 ; VEN·001 -> VEN-001 ; keeps variant suffixes."""
    code = code.split("/")[0].strip()
    code = code.replace("\u00b7", "-").replace("\u30fb", "-")
    m = re.match(r"^([A-Za-z]+)-?(\d+)([a-z*]*)$", code)
    if not m:
        return code.upper()
    return "%s-%03d%s" % (m.group(1).upper(), int(m.group(2)), m.group(3))


def _get_build_id(gallery_url):
    html = http_get(gallery_url)
    m = re.search(r'"buildId":"([^"]+)"', html)
    if not m:
        sys.exit("Could not find Next.js buildId from %s" % gallery_url)
    return m.group(1)


def _fetch_gallery(gallery_url, data_url_tpl):
    print("Fetching gallery page for build id...")
    build_id = _get_build_id(gallery_url)
    print("Build id:", build_id)
    data = json.loads(http_get(data_url_tpl.format(build_id=build_id)))
    blades = data["pageProps"]["page"]["blades"]
    gallery = next(b for b in blades if b["type"] == "riftboundCardGallery")
    sets = {s["id"]: s["name"] for s in gallery["sets"]["items"]}
    items = gallery["cards"]["items"]
    return sets, items


def fetch_en():
    print("Fetching EN cards...")
    sets, items = _fetch_gallery(EN_GALLERY_URL, EN_DATA_URL)
    print("EN cards:", len(items))
    return sets, items


def fetch_kr():
    print("Fetching KR cards...")
    sets, items = _fetch_gallery(KR_GALLERY_URL, KR_DATA_URL)
    print("KR cards:", len(items))
    return sets, items


def fetch_cn():
    print("Fetching CN cards...")
    cards = []
    page = 1
    while True:
        payload = {
            "pageNum": page, "pageSize": 200, "searchContent": "",
            "cardCategoryList": [], "cardColorList": [],
            "rarityList": [], "productCodeList": [],
        }
        resp = http_post_json(CN_API_URL, payload)
        if resp.get("code") != 0:
            sys.exit("CN API error: %s" % resp.get("message"))
        result = resp["result"]
        cards.extend(result["list"])
        total = result["total"]
        print("  page %d, got %d / %d" % (page, len(cards), total))
        if len(cards) >= total or not result["list"]:
            break
        page += 1
    return cards


_TCG_CACHE = {}


def tcg_groups():
    """tcgcsv.com(TCGplayer 미러)의 리프트바운드 그룹과 상품 목록 (한 번만 받는다)."""
    if "groups" not in _TCG_CACHE:
        groups = json.loads(http_get("https://tcgcsv.com/tcgplayer/89/groups"))["results"]
        for g in groups:
            g["_products"] = json.loads(http_get("https://tcgcsv.com/tcgplayer/89/%d/products" % g["groupId"]))["results"]
        _TCG_CACHE["groups"] = groups
    return _TCG_CACHE["groups"]


def tcg_image(pid):
    return "https://tcgplayer-cdn.tcgplayer.com/product/%d_in_1000x1000.jpg" % pid


def fetch_tcg_images():
    """tcgcsv.com(TCGplayer 미러)에서 카드 이미지/이름 맵을 수집 (공식 EN 데이터에 없는 변형 카드 보완용)."""
    print("Fetching TCGplayer product images (tcgcsv)...")
    imgs = {}
    try:
        for g in tcg_groups():
            abbr = (g.get("abbreviation") or "").upper()
            if not abbr or abbr in TCG_EXTRA_GROUPS:
                continue
            for p in g["_products"]:
                ext = {e["name"]: e["value"] for e in p.get("extendedData") or []}
                num = (ext.get("Number") or "").split("/")[0].strip()
                if not num:
                    continue
                code = normalize_code("%s-%s" % (abbr, num))
                name = re.sub(r"\s*\([^)]*\)\s*$", "", p["name"])
                # 사진이 아직 없는 상품(imageCount 0)은 주소가 403이라 이름만 쓴다
                url = tcg_image(p["productId"]) if p.get("imageCount") else ""
                if code not in imgs or (url and not imgs[code][0]):
                    imgs[code] = (url, name)
    except Exception as e:
        print("  tcgcsv fetch failed, skipping backfill:", e)
    print("  TCG image entries:", len(imgs))
    return imgs


def _variant_of(name):
    """'Kai'Sa, Daughter of the Void (Metal) (Best Of)' -> ("Kai'Sa, Daughter of the Void", ["Metal", "Best Of"])"""
    tags = [t.strip() for t in re.findall(r"\(([^)]*)\)", name)]
    tags = [t for t in tags if t not in TCG_BUNDLE_TAGS]
    base = re.sub(r"\s*\([^)]*\)", "", name).strip()
    return base, tags


TAG_KR = {"Metal": "메탈", "Best Of": "베스트 오브", "Prize Wall": "프라이즈 월", "Champion": "우승",
          "Top 8": "톱 8", "Launch Exclusive": "출시 기념", "Full Art": "풀 아트",
          "Alternate Art": "대체 일러스트", "Fist Bump Promo": "주먹 인사 프로모"}


def _has_hangul(text):
    return any("\uAC00" <= ch <= "\uD7A3" for ch in text or "")


def _kr_name(name_en, kr_of):
    """'Ambessa, The Wolf' -> '암베사' / 'Ahri, Nine-Tailed Fox' -> '아리, 구미호' (아는 부분만)."""
    if name_en in kr_of:
        return kr_of[name_en]
    parts = [x.strip() for x in name_en.split(",", 1)]
    return ", ".join(kr_of[x] for x in parts if x in kr_of)


def apply_tcg_extras(merged, order, sets):
    """공식 갤러리에 없는 영문 한정판(K/DA·T1·월즈 번들)과 프로모를 TCGplayer 데이터로 넣는다.

    같은 카드가 이미 있으면(중문판에만 있던 카드 등) 영문 이미지·이름만 채우고,
    일반판이 이미 있는 번호의 프로모는 '-P'(변형이면 머리글자) 코드로 따로 넣는다.
    대형 장식 카드(Oversized)와 일련번호 변형(Serial Numbered)은 넣지 않는다.
    """
    import datetime
    today = datetime.date.today().isoformat()
    # 분모 -> 기본 세트 (예: 298 -> OGN), 공식 데이터의 카드 번호에서 만든다
    den_set = {}
    for c in merged.values():
        m = re.match(r"^([A-Z]+)[-\u00b7](\d+)[a-z*]*/(\d+)$", c.get("publicCode") or "")
        if m and c.get("imgEn") and len(m.group(3)) == 3 and int(m.group(3)) > 100:
            den_set.setdefault(m.group(3), m.group(1))
    den_set.setdefault("024", "OGS")
    # 영문 이름 -> 한글 이름 (공식 한국어 갤러리에 있는 카드에서)
    kr_of = {}
    for c in merged.values():
        if c.get("nameEn") and _has_hangul(c.get("nameKr")):
            kr_of.setdefault(c["nameEn"], c["nameKr"])
    added = filled = 0
    try:
        groups = tcg_groups()
    except Exception as e:
        print("  tcgcsv fetch failed, skipping extras:", e)
        return
    for g in groups:
        abbr = (g.get("abbreviation") or "").upper()
        gset = TCG_EXTRA_GROUPS.get(abbr)
        if not gset or (g.get("publishedOn") or "")[:10] > today:
            continue
        for p in g["_products"]:
            ext = {e["name"]: e["value"] for e in p.get("extendedData") or []}
            number = (ext.get("Number") or "").strip()
            if not number:
                continue  # 봉인 상품(박스·번들)
            base_name, tags = _variant_of(p["name"])
            if "Oversized" in tags or "Serial Numbered" in tags:
                continue
            pid = p["productId"]
            img = tcg_image(pid) if p.get("imageCount") else ""
            types = []
            for t in (ext.get("Card Type") or "").split(";"):
                tid = TCG_TYPE_MAP.get(t.strip().lower())
                if tid and tid not in types:
                    types.append(tid)
            doms = [d.strip().lower() for d in (ext.get("Domain") or "").split(";") if d.strip() and d.strip() != "None"]
            rarity = TCG_RARITY_MAP.get((ext.get("Rarity") or "").strip().lower(), "promo")
            num_part, _, den = number.partition("/")
            num_part, den = num_part.strip(), den.strip()
            target_set = gset
            if abbr == "RXK/DA":
                code = KDA_EN_TO_CODE.get(num_part)
                if not code:
                    continue
                pub_en = "KDA-%s/%s" % (num_part, den)
            elif abbr == "T12025":
                m = re.match(r"^(T1[AS])\s*(\d+)$", num_part)
                if not m:
                    continue
                target_set = m.group(1)
                code = "%s-%03d" % (m.group(1), int(m.group(2)))
                pub_en = "%s-%03d/%s" % (m.group(1), int(m.group(2)), den)
            else:
                m = re.match(r"^(\d+)([a-z]*)$", num_part, re.I)
                base_set = den_set.get(den) if m else None
                if not m or not base_set:
                    code = "%s-%d" % (gset, pid)   # 토큰 등 번호 체계가 다른 카드
                    pub_en = "%s-%s" % (gset, num_part)
                else:
                    code = "%s-%03d%s" % (base_set, int(m.group(1)), m.group(2).lower())
                    pub_en = "%s-%s/%s" % (base_set, num_part, den)
                    exist = merged.get(code)
                    if exist and exist.get("imgEn"):
                        # 일반판이 이미 있는 번호 -> 프로모 변형으로 따로 넣는다
                        suffix = "".join(w[0] for t in tags for w in t.split()).upper() if tags else "P"
                        code = "%s-%s" % (code, suffix)
                        if code in merged:
                            code = "%s-%d" % (code, pid)
            label = " \u00b7 ".join(tags)
            name_en = base_name + (" (%s)" % label if label else "")
            name_kr = _kr_name(base_name, kr_of)
            if name_kr and tags:
                name_kr += " (%s)" % " \u00b7 ".join(TAG_KR.get(t, t) for t in tags)
            card = merged.get(code)
            if card:
                if not card.get("imgEn"):
                    card["imgEn"] = img
                if abbr in ("RXK/DA", "T12025", "RWB") or not card.get("nameEn"):
                    card["nameEn"] = name_en
                if abbr in ("RXK/DA", "T12025"):
                    card["set"] = target_set
                if name_kr and not _has_hangul(card.get("nameKr")):
                    card["nameKr"] = name_kr
                card["priceKey"] = "#%d" % pid
                filled += 1
                continue
            fallback = False
            if not img:
                # 실물 사진이 아직 없는 프로모: 같은 번호 일반판 그림을 대신 보여준다
                base = merged.get(code.rsplit("-", 1)[0]) if code.count("-") > 1 else None
                if base and base.get("imgEn"):
                    img, fallback = base["imgEn"], True
            if not img:
                continue
            card = {
                "code": code, "set": target_set, "num": int(re.sub(r"\D", "", num_part) or 0),
                "nameEn": name_en, "nameKr": name_kr, "nameCn": "",
                "typeIds": types, "rarity": rarity, "rarityEn": ext.get("Rarity") or "", "rarityCn": "",
                "domains": doms, "imgEn": img, "imgKr": "", "imgCn": "",
                "energy": None, "publicCode": pub_en, "priceKey": "#%d" % pid,
            }
            if fallback:
                card["imgEnBase"] = True
            merged[code] = card
            order.append(code)
            added += 1
    print("TCG extras: added %d, filled %d" % (added, filled))


def load_card_overrides(merged):
    """data/card_overrides.json: 이미 있는 카드에 공식 기사 이미지·한글 이름 등을 덧붙인다.

    없는 코드는 건너뛴다(카드 정보 일부만 들어 있어서 새 카드로 만들면 깨진다).
    """
    import os
    path = os.path.join("data", "card_overrides.json")
    if not os.path.exists(path):
        return 0
    with open(path, encoding="utf-8") as f:
        rows = json.load(f)
    n = 0
    for row in rows:
        card = merged.get(row["code"])
        if card:
            for k, v in row.items():
                if k == "code":
                    continue
                if isinstance(v, str) and v.startswith("@"):
                    v = card.get(v[1:], "")  # 예: "@imgCn" = 같은 카드의 중문판 이미지
                card[k] = v
            n += 1
    return n


def load_manual_cards():
    """data/manual_cards.json: 공식 데이터에 없는 카드를 직접 등록한다.

    스크래퍼는 data/cards.json 을 통째로 다시 쓰기 때문에, 이 파일이 없으면
    한국 한정 카드처럼 갤러리에 올라오지 않는 카드가 매번 사라진다.
    """
    import os
    path = os.path.join("data", "manual_cards.json")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def build():
    sets, en_items, = fetch_en()
    cn_items = fetch_cn()

    merged = {}
    order = []

    for it in en_items:
        code = normalize_code(it["publicCode"])
        domains = [v["id"] for v in (it.get("domain") or {}).get("values", [])]
        rarity = ((it.get("rarity") or {}).get("value") or {})
        ctypes = [t["id"] for t in (it.get("cardType") or {}).get("type", [])]
        card = {
            "code": code,
            "set": (it["set"]["value"] or {}).get("id", code.split("-")[0]),
            "num": it.get("collectorNumber"),
            "nameEn": it.get("name", ""),
            "nameKr": "",
            "nameCn": "",
            "typeIds": ctypes,
            "rarity": rarity.get("id", ""),
            "rarityEn": rarity.get("label", ""),
            "rarityCn": "",
            "domains": domains,
            "imgEn": (it.get("cardImage") or {}).get("url", ""),
            "imgKr": "",
            "imgCn": "",
            "energy": it.get("energy"),
            "publicCode": it.get("publicCode", ""),
        }
        merged[code] = card
        order.append(code)

    matched = 0
    for it in cn_items:
        code = normalize_code(it.get("cardNo", ""))
        card = merged.get(code)
        if card is None:
            domains = it.get("cardColorList") or []
            card = {
                "code": code,
                "set": code.split("-")[0],
                "num": int(re.sub(r"\D", "", code.split("-")[-1]) or 0),
                "nameEn": "",
                "nameKr": "",
                "nameCn": it.get("cardName", ""),
                "typeIds": it.get("cardCategoryList") or [],
                "rarity": CN_RARITY_MAP.get(it.get("rarity", ""), it.get("rarity", "")),
                "rarityEn": "",
                "rarityCn": it.get("rarityName", ""),
                "domains": domains,
                "imgEn": "",
                "imgKr": "",
                "imgCn": it.get("frontImage", ""),
                "energy": it.get("energy"),
                "publicCode": it.get("cardNo", ""),
            }
            merged[code] = card
            order.append(code)
        else:
            matched += 1
            if not card["nameCn"]:
                card["nameCn"] = it.get("cardName", "")
            if not card["imgCn"]:
                card["imgCn"] = it.get("frontImage", "")
            if not card["rarityCn"]:
                card["rarityCn"] = it.get("rarityName", "")
            if not card["domains"]:
                card["domains"] = it.get("cardColorList") or []
        # CN 등급이 있으면 표준 등급으로 통일 (showcase 구분이 정확함)
        cn_rarity = CN_RARITY_MAP.get(it.get("rarity", ""))
        if cn_rarity:
            card["rarity"] = cn_rarity

    print("Matched CN->EN: %d ; total cards: %d" % (matched, len(order)))

    # --- KR (한국어) 카드 병합 ---
    kr_sets, kr_items = fetch_kr()
    kr_matched = 0
    def has_hangul(text):
        return any("\uAC00" <= ch <= "\uD7A3" for ch in text)

    # 한국어판이 나온 세트 = 갤러리에서 한글 이름이 달린 카드가 있는 세트.
    # 이런 세트의 시그니처(*) 카드는 갤러리에 영문 이름으로 올라와도 한국어판 구성품이므로
    # 기본 카드의 한글 이름을 빌려 와 한국어판에 넣는다 (예: SFD-227* Ahri → 아리).
    kr_sets_live = set()
    kr_base_names = {}
    for it in kr_items:
        nm = it.get("name", "")
        if has_hangul(nm):
            kr_sets_live.add((it["set"]["value"] or {}).get("id", ""))
            kr_base_names[re.sub(r"[a-z*]+$", "", normalize_code(it["publicCode"]))] = nm

    for it in kr_items:
        code = normalize_code(it["publicCode"])
        name_kr = it.get("name", "")
        set_id = (it["set"]["value"] or {}).get("id", "")
        if not has_hangul(name_kr) and set_id in kr_sets_live:
            name_kr = kr_base_names.get(re.sub(r"[a-z*]+$", "", code), name_kr)
        # 실제 한국어 번역이 있는 카드(또는 한국어판이 나온 세트의 카드)만 imgKr 설정
        img_kr = (it.get("cardImage") or {}).get("url", "") if (has_hangul(name_kr) or set_id in kr_sets_live) else ""

        card = merged.get(code)
        if card is None:
            # KR-only card (e.g. Korea-exclusive Ahri)
            domains = [v["id"] for v in (it.get("domain") or {}).get("values", [])]
            rarity = ((it.get("rarity") or {}).get("value") or {})
            ctypes = [t["id"] for t in (it.get("cardType") or {}).get("type", [])]
            card = {
                "code": code,
                "set": (it["set"]["value"] or {}).get("id", code.split("-")[0]),
                "num": it.get("collectorNumber"),
                "nameEn": "",
                "nameKr": name_kr,
                "nameCn": "",
                "typeIds": ctypes,
                "rarity": rarity.get("id", ""),
                "rarityEn": rarity.get("label", ""),
                "rarityCn": "",
                "domains": domains,
                "imgEn": "",
                "imgKr": img_kr,
                "imgCn": "",
                "energy": it.get("energy"),
                "publicCode": it.get("publicCode", ""),
            }
            merged[code] = card
            order.append(code)
        else:
            kr_matched += 1
            # 한글 이름이 생기면 예전 영문 자리표시 이름을 덮어쓴다
            if not card["nameKr"] or (has_hangul(name_kr) and not has_hangul(card["nameKr"])):
                card["nameKr"] = name_kr
            if not card["imgKr"]:
                card["imgKr"] = img_kr
    # KR sets
    for k, v in kr_sets.items():
        sets.setdefault(k, v)
    print("Matched KR->EN: %d ; total cards: %d" % (kr_matched, len(order)))

    # 공식 EN 데이터에 없는 카드(시그니처/쇼케이스 등) 이미지를 TCGplayer에서 보완
    tcg_imgs = fetch_tcg_images()
    backfilled = 0
    for code in order:
        card = merged[code]
        if card["imgEn"]:
            continue
        hit = tcg_imgs.get(code)
        if not hit:
            continue
        if not card["nameEn"]:
            card["nameEn"] = hit[1]
        if hit[0]:
            card["imgEn"] = hit[0]
        elif card.get("imgCn") or card.get("imgKr"):
            # 영문판으로 나왔지만 영문 사진이 아직 없는 카드: 같은 그림의 중문판(없으면 한국어판) 이미지
            card["imgEnFrom"] = "cn" if card.get("imgCn") else "kr"
            card["imgEn"] = card.get("imgCn") or card.get("imgKr")
        else:
            continue
        backfilled += 1
    print("Backfilled EN images from TCGplayer: %d" % backfilled)

    # 공식 갤러리에 없는 영문 한정판(K/DA·T1·월즈 번들)과 프로모
    apply_tcg_extras(merged, order, sets)

    # 공식 갤러리에 없는 수동 등록 카드(한국 한정 등)를 병합
    manual = load_manual_cards()
    for mc in manual:
        mcode = mc["code"]
        if mcode in merged:
            merged[mcode].update(mc)
        else:
            merged[mcode] = mc
            order.append(mcode)
    print("Merged manual cards: %d" % len(manual))
    print("Applied card overrides: %d" % load_card_overrides(merged))

    # ensure set names include CN-only sets
    for code in order:
        sid = merged[code]["set"]
        sets.setdefault(sid, sid)
    # 중문판 전용 세트는 API에 세트 이름이 없어 코드만 남으므로 사람이 읽는 이름을 붙인다
    for sid, nm in EXTRA_SET_NAMES.items():
        if sets.get(sid) in (sid, None) and sid in {merged[c]["set"] for c in order}:
            sets[sid] = nm

    out = {
        "sets": [{"id": k, "name": v} for k, v in sets.items()],
        "cards": [merged[c] for c in order],
    }
    import os
    os.makedirs("data", exist_ok=True)
    with open("data/cards.json", "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print("Wrote data/cards.json (%d cards, %d sets)" % (len(order), len(sets)))


if __name__ == "__main__":
    build()
