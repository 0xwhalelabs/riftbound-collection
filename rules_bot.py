"""매일 공식 규칙·금지 목록 확인 -> data/rules.json (+ data/deckinfo.json)

읽는 곳 (모두 공식 사이트)
  - 규칙 허브 (영문 / 한국어): 사전 구성 금지 카드·전장, 핵심 규칙·대회 규정 PDF 주소와 갱신일
  - 핵심 규칙 PDF: 덱 구성 숫자 (본 덱 최소, 같은 이름 장수, 시그니처, 룬, 손패, 멀리건 ...)
  - 대회 규정 PDF: 대회 본 덱 장수, 사이드보드 장수, 정규(Standard) 세트 목록
  - 한국어 소식 목록: '<세트> 대한민국 출시 안내' 글의 출시일, '금지' 공지

바뀐 게 있으면 rules.json 의 history 에 날짜와 내용을 남긴다. 읽기에 실패한 항목은
이전 값을 그대로 두고 problems 에 적는다 (사이트가 잘못된 값으로 바뀌지 않게).

사용: python rules_bot.py        (pypdf 필요: pip install pypdf)
"""
import datetime as dt
import html as htmlmod
import io
import json
import os
import re
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "data", "rules.json")
CARDS = os.path.join(ROOT, "data", "cards.json")
SITE = "https://playriftbound.com"
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept": "application/json, text/html"}
SET_KO = {"오리진": "OGN", "증명의 전장": "OGS", "스피릿포지드": "SFD", "언리시드": "UNL", "벤데타": "VEN", "레디언스": "RAD"}

problems = []


def get(url, binary=False):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=90) as r:
        b = r.read()
    return b if binary else b.decode("utf-8")


def next_page(path):
    """Next.js 페이지 JSON (blades)"""
    page = get(SITE + path)
    bid = re.search(r'"buildId":"([^"]+)"', page).group(1)
    return json.loads(get("%s/_next/data/%s%s.json" % (SITE, bid, path.rstrip("/"))))


def rich_text(blades):
    out = []
    for b in blades:
        body = ((b.get("richText") or {}).get("body")) or ""
        if not body:
            continue
        t = re.sub(r'<a [^>]*href="([^"]+)"[^>]*>', r"[[\1]] ", body)
        t = re.sub(r"<(br|/p|/li|/h\d|/div)[^>]*>", "\n", t)
        out.append(htmlmod.unescape(re.sub(r"<[^>]+>", "", t)))
    return "\n".join(out)


def lines_between(text, start, stops):
    lines = [l.strip() for l in text.split("\n")]
    out, on = [], False
    for l in lines:
        if not on:
            if l.startswith(start):
                on = True
            continue
        if any(l.startswith(s) for s in stops):
            break
        if l:
            out.append(l)
    return out


def list_after(lines, head, heads):
    """'Cards' 같은 제목 줄 다음부터 다른 제목 전까지"""
    out, on = [], False
    for l in lines:
        if l == head:
            on = True
            continue
        if on and l in heads:
            break
        if on:
            out.append(l)
    return out


def norm(s):
    return re.sub(r"[^a-z0-9가-힣]", "", (s or "").lower().replace("’", "'"))


def doc_link(text, label_re):
    m = re.search(r"\[\[(https://[^\]]+\.pdf)\]\]\s*" + label_re + r"[^\n]*?\(([^)]*)\)", text)
    if not m:
        return None
    date = re.sub(r"^(last updated|최종 업데이트)\s*:\s*", "", m.group(2).strip(), flags=re.I)
    return {"url": m.group(1), "updated": date}


def parse_hub_en():
    d = next_page("/en-us/rules-hub/")
    text = rich_text(d["pageProps"]["page"]["blades"])
    sec = lines_between(text, "Constructed Format Legality", ["2v2 Constructed Legality"])
    heads = {"Cards", "Battlefields", "Legends"}
    upd = next((l for l in sec if l.startswith("Last updated")), "")
    std = {
        "updated": upd.replace("Last updated:", "").strip(),
        "cards": list_after(sec, "Cards", heads),
        "battlefields": list_after(sec, "Battlefields", heads),
    }
    sec2 = lines_between(text, "2v2 Constructed Legality", ["Core Rules"])
    two = {
        "legends": list_after(sec2, "Legends", heads),
        "cards": list_after(sec2, "Cards", heads),
        "battlefields": list_after(sec2, "Battlefields", heads),
    }
    docs = {"core": doc_link(text, r"Core Rules"), "tournament": doc_link(text, r"Tournament Rules")}
    return std, two, docs


def parse_hub_ko():
    d = next_page("/ko-kr/rules-hub/")
    text = rich_text(d["pageProps"]["page"]["blades"])
    sec = lines_between(text, "사전 구성 형식", ["2v2", "핵심 규칙"])
    heads = {"카드", "전장", "전설"}
    upd = next((l for l in sec if l.startswith("최종 업데이트")), "")
    note = " ".join(re.sub(r"\[\[[^\]]+\]\]\s*", "", l) for l in sec
                    if not l.startswith("최종 업데이트") and l not in heads and len(l) > 30)
    out = {
        "updated": upd.replace("최종 업데이트:", "").strip(),
        "cards": list_after(sec, "카드", heads),
        "battlefields": list_after(sec, "전장", heads),
        "note": note.strip(),
    }
    docs = {"core": doc_link(text, r"핵심 규칙"), "tournament": doc_link(text, r"대회 규정")}
    return out, docs


def pdf_text(url):
    import pypdf
    r = pypdf.PdfReader(io.BytesIO(get(url, binary=True)))
    return "\n".join(p.extract_text() or "" for p in r.pages)


def num(text, pattern, cast=int):
    m = re.search(pattern, text, re.S)
    return cast(m.group(1)) if m else None


WORDS = {"one": 1, "two": 2, "three": 3, "four": 4}


def parse_core(text):
    deck = {
        "mainMin": num(text, r"Main Deck of at least (\d+) cards"),
        "copies": num(text, r"can include up to (\d+) copies of the same named card"),
        "signature": num(text, r"only contain (\d+) total Signature cards"),
        "runes": num(text, r"Rune Deck\s*\n?\s*103\.4\.a\.\s*(\d+) Rune Cards"),
        "hand": num(text, r"Players each draw (\d+)"),
        "mulligan": WORDS.get((num(text, r"choose up to (\w+) cards in their hand", str) or "").lower()),
        "channel": num(text, r"channels (\d+) runes from their Rune Deck"),
        "draw": num(text, r"Each player draws (\d+) during the Draw Phase"),
        "victory": num(text, r"Victory Score is (\d+) points"),
    }
    m = re.search(r"Each player provides (\w+) \((\d+)\) Battlefields", text)
    deck["battlefields"] = int(m.group(2)) if m else None
    deck["secondExtraRune"] = bool(re.search(r"player going second channels an extra Rune", text))
    return deck


def parse_tournament(text):
    t = {
        "mainExact": num(text, r"Main Deck must be exactly (\d+) cards"),
        "sideboard": num(text, r"sideboard can include (\d+) or fewer cards"),
    }
    m = re.search(r"current Standard consists of:(.*?)\n60[2-9]\.", text, re.S)
    if m:
        sets = re.findall(r"\(([A-Za-z0-9]{2,4})\)", m.group(1))
        t["standard"] = [s.upper() for s in sets]
    return t


def kr_launches(old):
    """한국어 소식 목록에서 '<세트> 대한민국 출시 안내' 글을 찾아 출시일을 읽는다"""
    found = dict(old or {})
    d = next_page("/ko-kr/news/")
    raw = json.dumps(d, ensure_ascii=False)
    for m in re.finditer(r'"title":"([^"]*?)\s*대한민국 출시 안내[^"]*".{0,600}?"url":"(/ko-kr/news/[^"]+)"', raw):
        name, url = m.group(1).strip(), m.group(2)
        sid = SET_KO.get(name)
        if not sid or sid in found:
            continue
        try:
            art = next_page(url)
            body = rich_text(art["pageProps"]["page"]["blades"])
            mm = re.search(r"(\d{1,2})월\s*(\d{1,2})일[^\n]{0,20}대한민국에 출시", body)
            if not mm:
                continue
            pub = re.search(r'"(?:publishedAt|date)":"(\d{4})-(\d\d)', json.dumps(art))
            year = int(pub.group(1)) if pub else dt.date.today().year
            mon, day = int(mm.group(1)), int(mm.group(2))
            if pub and mon < int(pub.group(2)):
                year += 1
            found[sid] = {"from": "%04d-%02d-%02d" % (year, mon, day), "source": SITE + url}
        except Exception as e:  # 글 하나 실패는 넘어간다
            problems.append("kr launch %s: %s" % (url, e))
    return found


def kr_notices(old):
    seen = {n["url"] for n in (old or [])}
    out = list(old or [])
    d = next_page("/ko-kr/news/")
    raw = json.dumps(d, ensure_ascii=False)
    for m in re.finditer(r'"title":"([^"]*금지[^"]*)".{0,600}?"url":"(/ko-kr/news/[^"]+)"', raw):
        url = SITE + m.group(2)
        if url in seen:
            continue
        seen.add(url)
        out.append({"title": m.group(1).strip(), "url": url, "found": dt.date.today().isoformat()})
    return out


def resolve(names, cards, kr=False):
    """이름 -> 카드 코드 (영문 이름 또는 한글 이름)"""
    idx = {}
    for c in cards:
        for key in ([c.get("nameKr"), c.get("nk")] if kr else [c.get("nameEn"), c.get("n")]):
            if key:
                idx.setdefault(norm(key), []).append(c["code"])
    out, missing = {}, []
    for nm in names:
        hit = idx.get(norm(nm)) or idx.get(norm("the " + nm)) or idx.get(norm(re.sub(r"^the ", "", nm, flags=re.I)))
        if hit:
            out[nm] = sorted(set(hit))
        else:
            missing.append(nm)
    return out, missing


def diff(a, b):
    return sorted(set(b) - set(a)), sorted(set(a) - set(b))


def main():
    today = dt.date.today().isoformat()
    with open(OUT, encoding="utf-8") as f:
        rules = json.load(f)
    before = json.dumps(rules, sort_keys=True, ensure_ascii=False)
    hist = rules.setdefault("history", [])

    # 덱 정보 (카드 태그·부제 이름) 갱신
    try:
        import sys
        sys.path.insert(0, ROOT)
        import deckdata
        deckdata.main()
    except Exception as e:
        problems.append("deckinfo: %s" % e)

    with open(CARDS, encoding="utf-8") as f:
        cards = json.load(f)["cards"]
    try:
        with open(os.path.join(ROOT, "data", "deckinfo.json"), encoding="utf-8") as f:
            info = json.load(f)["cards"]
        for c in cards:
            i = info.get(c["code"])
            if i:
                c["n"], c["nk"] = i.get("n"), i.get("nk")
    except Exception:
        pass

    g = rules["envs"]["global"]
    # 1) 영문 규칙 허브: 글로벌 금지 목록
    try:
        std, two, docs = parse_hub_en()
        if not std["cards"] or not std["battlefields"]:
            raise ValueError("ban list not found on rules hub")
        for key in ("cards", "battlefields"):
            add, rem = diff(g.get(key, []), std[key])
            if add or rem:
                hist.append({"date": today, "env": "global", "kind": key, "added": add, "removed": rem})
            g[key] = std[key]
        g["updated"] = std["updated"]
        rules["twoVtwo"] = two
        for k, v in docs.items():
            if v:
                old = rules["docs"]["en"].get(k) or {}
                if old and (old.get("url") != v["url"] or old.get("updated") != v["updated"]):
                    hist.append({"date": today, "env": "docs", "kind": "en-" + k, "updated": v["updated"], "url": v["url"]})
                rules["docs"]["en"][k] = v
    except Exception as e:
        problems.append("rules hub en: %s" % e)

    # 2) 한국어 규칙 허브: 한국 금지 목록 (목록이 있을 때만 교체)
    k = rules["envs"]["kr"]
    try:
        ko, docs_ko = parse_hub_ko()
        k["updated"] = ko["updated"] or k.get("updated")
        k["note"] = ko["note"] or k.get("note")
        if ko["cards"] or ko["battlefields"]:
            en_cards, miss1 = resolve(ko["cards"], cards, kr=True)
            en_bfs, miss2 = resolve(ko["battlefields"], cards, kr=True)
            if miss1 or miss2:
                problems.append("kr names not matched: %s" % (miss1 + miss2))
            by_code = {c["code"]: c for c in cards}
            new_cards = sorted({(by_code[v[0]].get("n") or by_code[v[0]]["nameEn"]) for v in en_cards.values()})
            new_bfs = sorted({(by_code[v[0]].get("n") or by_code[v[0]]["nameEn"]) for v in en_bfs.values()})
            for key, val in (("cards", new_cards), ("battlefields", new_bfs)):
                add, rem = diff(k.get(key, []), val)
                if add or rem:
                    hist.append({"date": today, "env": "kr", "kind": key, "added": add, "removed": rem})
                k[key] = val
            k.pop("scheduled", None)  # 허브에 목록이 올라오면 예정 목록은 필요 없음
        for kk, v in docs_ko.items():
            if v:
                rules["docs"]["ko"][kk] = v
    except Exception as e:
        problems.append("rules hub ko: %s" % e)

    # 3) 핵심 규칙 PDF: 덱 구성 숫자 (주소나 날짜가 바뀌었을 때, 또는 값이 비어 있을 때)
    core = rules["docs"]["en"].get("core") or {}
    deck = rules.setdefault("deck", {})
    if core.get("url") and (deck.get("coreUrl") != core["url"] or not deck.get("mainMin")):
        try:
            parsed = parse_core(pdf_text(core["url"]))
            bad = [kk for kk, v in parsed.items() if v is None]
            if bad:
                problems.append("core rules values not found: %s" % bad)
            changed = {kk: v for kk, v in parsed.items() if v is not None and deck.get(kk) != v}
            if changed and deck.get("mainMin"):
                hist.append({"date": today, "env": "deck", "kind": "core", "changed": changed})
            deck.update({kk: v for kk, v in parsed.items() if v is not None})
            deck["coreUrl"], deck["coreUpdated"] = core["url"], core.get("updated")
        except Exception as e:
            problems.append("core rules pdf: %s" % e)
    tour = rules["docs"]["en"].get("tournament") or {}
    if tour.get("url") and (deck.get("tournamentUrl") != tour["url"] or not deck.get("mainExact")):
        try:
            parsed = parse_tournament(pdf_text(tour["url"]))
            std_sets = parsed.pop("standard", None)
            for kk, v in parsed.items():
                if v is not None:
                    deck[kk] = v
            if std_sets:
                add, rem = diff(g.get("sets", []), std_sets)
                if add or rem:
                    hist.append({"date": today, "env": "global", "kind": "sets", "added": add, "removed": rem})
                g["sets"] = std_sets
            deck["tournamentUrl"] = tour["url"]
        except Exception as e:
            problems.append("tournament rules pdf: %s" % e)

    # 4) 한국 세트 출시일 / 금지 공지
    try:
        launches = kr_launches({s["id"]: s for s in k["sets"]})
        have = {s["id"] for s in k["sets"]}
        for sid, v in launches.items():
            if sid not in have:
                k["sets"].append({"id": sid, "from": v["from"], "source": v["source"]})
                hist.append({"date": today, "env": "kr", "kind": "sets", "added": [sid], "from": v["from"]})
    except Exception as e:
        problems.append("kr launches: %s" % e)
    try:
        k["notices"] = kr_notices(k.get("notices"))
    except Exception as e:
        problems.append("kr notices: %s" % e)

    # 5) 금지 이름이 카드와 맞는지 확인
    for env in ("global", "kr"):
        e = rules["envs"][env]
        names = list(e.get("cards", [])) + list(e.get("battlefields", []))
        sch = e.get("scheduled") or {}
        names += list(sch.get("cards", [])) + list(sch.get("battlefields", []))
        _, missing = resolve(names, cards)
        if missing:
            problems.append("%s ban names not matched: %s" % (env, missing))

    rules["problems"] = problems
    after = json.dumps({**rules, "checked": None}, sort_keys=True, ensure_ascii=False)
    if after != json.dumps({**json.loads(before), "checked": None}, sort_keys=True, ensure_ascii=False):
        rules["changedAt"] = today
    rules["checked"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump(rules, f, ensure_ascii=False, indent=1)
    print("rules.json written. problems:", problems)


if __name__ == "__main__":
    main()
