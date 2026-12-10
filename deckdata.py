"""덱 빌더용 카드 정보 만들기 -> data/deckinfo.json

공식 카드 갤러리(영문)에서 덱 규칙에 필요한 값만 뽑는다.
  s: 상위 유형 (champion / signature / basic / token / '')
  g: 태그 (챔피언 이름·지역)    e: 에너지   p: 힘(룬) 비용   m: 위력
  u: 1 = [고유] 키워드 (덱에 같은 이름 1장만)
  n / nk: 부제까지 붙인 전체 이름 (영문 / 한글) — 챔피언 유닛 '드레이븐, 토벌자' 같은 카드
키는 cards.json 과 같은 카드 코드(UNL-131, OGN-007a ...).

사용: python deckdata.py
"""
import json
import re
import os
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "data", "deckinfo.json")
GALLERY = "https://playriftbound.com/{lang}/card-gallery/"
DATA = "https://playriftbound.com/_next/data/{bid}/{lang}/card-gallery.json"
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept": "application/json, text/html"}


def get(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=90) as r:
        return r.read().decode("utf-8")


def normalize_code(code):
    code = code.split("/")[0].strip().replace("·", "-").replace("・", "-")
    m = re.match(r"^([A-Za-z]+)-?(\d+)([a-z*]*)$", code)
    if not m:
        return code.upper()
    return "%s-%03d%s" % (m.group(1).upper(), int(m.group(2)), m.group(3))


def val(item, key):
    v = item.get(key)
    if not v or not isinstance(v, dict):
        return None
    v = v.get("value") or {}
    return v.get("id")


def fetch_items(lang="en-us"):
    bid = re.search(r'"buildId":"([^"]+)"', get(GALLERY.format(lang=lang))).group(1)
    data = json.loads(get(DATA.format(bid=bid, lang=lang)))
    blade = next(b for b in data["pageProps"]["page"]["blades"] if b["type"] == "riftboundCardGallery")
    return blade["cards"]["items"]


def full_name(it):
    sub = (it.get("subtitle") or "").strip()
    return ("%s, %s" % (it["name"].strip(), sub)) if sub else ""


def build(items, items_kr=()):
    kr = {it["id"]: it for it in items_kr}
    out = {}
    for it in items:
        code = normalize_code(it.get("publicCode") or it["id"])
        sup = (it.get("cardType") or {}).get("superType") or []
        text = json.dumps(it.get("text") or "", ensure_ascii=False)
        info = {}
        if sup:
            info["s"] = sup[0]["id"]
        tags = ((it.get("tags") or {}).get("tags")) or []
        if tags:
            info["g"] = tags
        for k, key in (("e", "energy"), ("p", "power"), ("m", "might")):
            v = val(it, key)
            if v is not None:
                info[k] = v
        if "[Unique]" in text:
            info["u"] = 1
        n = full_name(it)
        if n:
            info["n"] = n
            k = kr.get(it["id"])
            nk = full_name(k) if k else ""
            if nk and re.search(r"[가-힣]", nk):
                info["nk"] = nk
        out[code] = info
    return out


KW_RE = re.compile(r"^\[([A-Z][A-Za-z\-]+(?: [A-Z][a-z]+)?)(?: (\d+))?\]\s*")
GLYPH_RE = re.compile(r":rb_(energy_(\d+)|rune_([a-z]+)|might|exhaust):")


def plain_text(it):
    """카드 능력 문구 (영문) -> 줄바꿈만 남긴 글자"""
    body = (((it.get("text") or {}).get("richText") or {}).get("body")) or ""
    s = re.sub(r"<br\s*/?>", "\n", body)
    s = re.sub(r"</p>\s*<p>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    import html as _html
    return _html.unescape(s).strip()


def glyph_cost(s):
    """':rb_energy_1::rb_rune_chaos:' -> [에너지, 힘] (rainbow 도 힘 1)"""
    e = p = 0
    for m in GLYPH_RE.finditer(s):
        if m.group(2):
            e += int(m.group(2))
        elif m.group(3):
            p += 1
    return [e, p]


def battle_info(it):
    """대결 규칙 엔진용: 카드 자신의 키워드(각 줄 맨 앞) + 장착 비용 + 짧은 능력 문구"""
    text = plain_text(it)
    kw = {}
    eq = None
    for line in text.split("\n"):
        line = line.strip()
        while True:
            m = KW_RE.match(line)
            if not m:
                break
            name = m.group(1).lower().replace(" ", "").replace("-", "")
            rest = line[m.end():]
            if name == "equip":
                cost = re.match(r"((?::rb_[a-z_0-9]+:)+)", rest)
                if cost:
                    eq = glyph_cost(cost.group(1))
                    rest = rest[cost.end():].lstrip()
            kw[name] = int(m.group(2)) if m.group(2) else 1
            rest = re.sub(r"^\([^)]*\)\s*", "", rest)   # 설명 괄호는 뺀다
            if rest.startswith("[>]"):
                break
            line = rest
    short = re.sub(r"\s*\((?:[^()]|\([^)]*\))*\)", "", text)   # 설명 괄호 제거로 크기 줄이기
    short = re.sub(r"[ \t]+", " ", short).strip()
    out = {}
    if kw:
        out["kw"] = kw
    if eq:
        out["eq"] = eq
    if short:
        out["t"] = short[:600]
    return out


BATTLE_OUT = os.path.join(ROOT, "data", "battleinfo.json")


def write_battle(items):
    info = {}
    for it in items:
        code = normalize_code(it.get("publicCode") or it["id"])
        b = battle_info(it)
        if b:
            info[code] = b
    old = None
    if os.path.exists(BATTLE_OUT):
        with open(BATTLE_OUT, encoding="utf-8") as f:
            old = json.load(f)
    if old:
        for k, v in old.get("cards", {}).items():
            info.setdefault(k, v)
    if old and old.get("cards") == info:
        print("battleinfo unchanged (%d)" % len(info))
        return
    with open(BATTLE_OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump({"count": len(info), "cards": info}, f, ensure_ascii=False, separators=(",", ":"))
    print("battleinfo written: %d cards" % len(info))


def main():
    items = fetch_items("en-us")
    try:
        write_battle(items)
    except Exception as e:  # 대결용 정보가 실패해도 덱 정보는 만든다
        print("battleinfo failed:", e)
    try:
        items_kr = fetch_items("ko-kr")
    except Exception as e:  # 한글 갤러리가 안 열려도 영문 정보는 만든다
        print("ko-kr gallery failed:", e)
        items_kr = []
    info = build(items, items_kr)
    if len(info) < 500:
        raise SystemExit("gallery looks broken: %d cards" % len(info))
    old = None
    if os.path.exists(OUT):
        with open(OUT, encoding="utf-8") as f:
            old = json.load(f)
    # 갤러리가 하루 이틀 몇 장을 빼고 줄 때가 있다: 전에 알던 카드는 그대로 둔다
    if old:
        kept = [k for k in old.get("cards", {}) if k not in info]
        for k in kept:
            info[k] = old["cards"][k]
        if kept:
            print("kept %d cards missing from today's gallery: %s" % (len(kept), ", ".join(kept[:8])))
    doc = {"source": GALLERY.format(lang="en-us"), "count": len(info), "cards": info}
    if old and old.get("cards") == info:
        print("deckinfo unchanged (%d)" % len(info))
        return False
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    print("deckinfo written: %d cards" % len(info))
    return True


if __name__ == "__main__":
    main()
