// 민물고래 대결 서버: 사람끼리 1v1 (빠른 대전 / 방 코드 / 관전 / 혼자 연습)
// 외부 패키지 없이 Node 기본 http만 사용. 실시간은 SSE(서버 → 브라우저) + POST(브라우저 → 서버).
// 방은 메모리에서 돌리고, Railway 볼륨(/data/battle)에 방마다 파일로 저장해 서버를 다시 배포해도 대결이 이어진다.
// 상대 손패·덱 순서는 서버 밖으로 나가지 않는다.
//
// 규칙 엔진 (공식 핵심 규칙 2026-10-09 기준, 1:1 결투):
//  - 턴: 각성(준비) → 개시(일시적 처치, 점거 득점) → 전개(룬 2, 후공 첫 턴 3) → 뽑기(1, 소진) → 주요 → 종료(회복·기절 해제·룬 구성 비움)
//  - 비용: 룬 탈진 = 에너지 1, 룬 재활용 = 그 영역의 힘 1. 사용할 때 자동으로 고른다 (가속·숨기기·장착 비용 포함)
//  - 체인: 주문은 체인에 올라가고 상대가 넘기면 해결된다. 응답할 카드가 없으면 잠깐 뒤 자동으로 넘긴다
//  - 이동: 준비된 유닛을 탈진시켜 기지 ↔ 전장 (개입은 전장 ↔ 전장). 내가 통제하지 않은 전장에 들어가면 결전
//  - 결전/전투: 집중을 번갈아 가지며 행동·반응 카드를 쓰거나 넘긴다. 전투 피해는 위력 합(맹공·보호막 포함)으로
//    탱커 먼저·후방 나중, 처치 가능한 유닛부터 배분. 처치 → 회복 → 방어자가 남으면 공격자 귀환 → 통제 → 정복
//  - 득점: 정복·점거는 전장마다 턴당 한 번. 7점에서 정복할 때 이번 턴에 모든 전장을 득점하지 않았으면 대신 1장 뽑기
//  - 카드 효과(능력 문구)는 자동으로 처리하지 않는다: 해결된 주문의 문구에서 피해·뽑기 같은 도우미 버튼을 보여 주고,
//    손으로 고칠 수 있는 수동 도구(이동·피해·버프·점수)는 그대로 둔다
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_ROOMS = 400;
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000;      // 3시간 동안 아무 일 없으면 정리
const EMPTY_ROOM_MS = 15 * 60 * 1000;         // 아무도 접속 안 한 채 15분이면 정리
const QUEUE_WAIT_MS = 25 * 1000;              // 빠른 대전 롱폴 한 번의 길이
const KEY_RE = /^[a-z0-9가-힣一-鿿]{1,80}$/;
const PID_RE = /^[a-z0-9]{12,40}$/;
const ENVS = ['kr', 'global'];
const VICTORY = 8;
const DOMS = ['fury', 'calm', 'mind', 'body', 'chaos', 'order'];
const AUTOPASS_MS = +process.env.BATTLE_AUTOPASS_MS || 0;   // 0이면 0.9~1.7초 사이 무작위 (응답 카드가 없다는 걸 바로 티 내지 않게)

const rooms = new Map();            // code -> room
const queues = { kr: [], global: [] };   // [{pid, name, deck, res, timer, at}]
const matched = new Map();          // pid -> code (롱폴 사이에 잡힌 매치)
const timers = new Map();           // code -> 자동 넘기기 타이머
const hists = new Map();            // code -> 되돌리기용 이전 상태 (메모리만)
let seq = 0;

// ---------------- 카드 정보 (규칙 엔진용) ----------------
let DB = {};
function norm(s) { return String(s || '').toLowerCase().replace(/[‘’`´]/g, "'").replace(/[^a-z0-9가-힣一-鿿]/g, ''); }
function loadDB() {
  try {
    const rd = f => JSON.parse(fs.readFileSync(path.join(__dirname, 'data', f), 'utf8'));
    const cards = rd('cards.json').cards, info = rd('deckinfo.json').cards;
    let binfo = {}; try { binfo = rd('battleinfo.json').cards || {}; } catch (e) {}
    const db = {};
    const mk = (type, i, c, b, token) => ({ type, e: i.e || 0, p: i.p || 0, m: i.m || 0, dom: (c.domains || []).filter(d => DOMS.includes(d)), kw: b.kw || {}, eq: b.eq || null, t: b.t || '', token: !!token });
    for (const c of cards) {
      const i = info[c.code]; if (!i) continue;
      const type = (c.typeIds || [])[0]; if (!type) continue;
      const b = binfo[c.code] || {};
      if (i.s === 'token') {
        if (type === 'unit' || type === 'gear') db['tok' + c.code.toLowerCase().replace(/[^a-z0-9]/g, '')] = mk(type, i, c, b, true);
        continue;
      }
      if (!['unit', 'spell', 'gear', 'legend', 'battlefield', 'rune'].includes(type)) continue;
      const key = norm(i.n || c.nameEn); if (!key) continue;
      if (!db[key]) db[key] = mk(type, i, c, b, false);
      else if (!Object.keys(db[key].kw).length && b.kw) { db[key].kw = b.kw; db[key].t = b.t || db[key].t; }
    }
    DB = db;
    console.log('[battle] 카드 정보 ' + Object.keys(db).length + '장');
  } catch (e) { console.warn('[battle] 카드 정보를 못 읽었어요:', e.message); }
}
const UNKNOWN = { type: 'unit', e: 0, p: 0, m: 0, dom: [], kw: {}, eq: null, t: '', unknown: true };
// 갤러리에 그림이 없는 토큰(메카·폭탄·모래 병사 등)은 'gtok' + 종류(u 유닛·g 장비) + 위력 + 이름
const GTOK_RE = /^gtok([ug])(\d{1,2})([a-z]{2,16})$/;
const GT = {};
function I(k) {
  const d = DB[k]; if (d) return d;
  const m = GTOK_RE.exec(k || '');
  if (m) return GT[k] || (GT[k] = { type: m[1] === 'u' ? 'unit' : 'gear', e: 0, p: 0, m: +m[2], dom: [], kw: {}, eq: null, t: '', token: true });
  return UNKNOWN;
}
const kw = (c, name) => (I(c.k).kw || {})[name] || 0;
const isUnit = c => I(c.k).type === 'unit';
const isGear = c => I(c.k).type === 'gear';
const runeDom = c => I(c.k).dom[0] || 'any';
// 위력: 인쇄 + 버프 + 이번 턴 증감 + 장착한 장비 (+ 전투 중 맹공/보호막)
function might(c, role) {
  let m = I(c.k).m + (c.buff || 0) + (c.tm || 0);
  for (const g of c.gear || []) m += I(g.k).m;
  if (role === 'att') m += kw(c, 'assault'); else if (role === 'def') m += kw(c, 'shield');
  return m;
}

// ---------------- 저장 (재배포에도 대결 유지) ----------------
const DATA_DIR = process.env.BATTLE_DATA_DIR || (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'battle') : null);
let persist = false, shuttingDown = false;
if (DATA_DIR) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.accessSync(DATA_DIR, fs.constants.W_OK); persist = true; }
  catch (e) { console.warn('[battle] 저장 폴더를 쓸 수 없어 메모리로만 동작:', e.message); }
}
const dirty = new Set();
let flushTimer = null;
const roomFile = code => path.join(DATA_DIR, code + '.json');
function save(room) {
  if (!persist || shuttingDown) return;
  dirty.add(room.code);
  if (!flushTimer) flushTimer = setTimeout(flush, 300);
}
function dropFile(code) { timers.delete(code); hists.delete(code); if (persist && !shuttingDown) { dirty.add(code); if (!flushTimer) flushTimer = setTimeout(flush, 300); } }
function snapshot(room) {
  const { subs, spect, ...rest } = room;
  return Object.assign(rest, { seats: room.seats.map(P => P && Object.assign({}, P, { conn: 0 })) });
}
// 방마다 작은 JSON 파일 (임시 파일에 쓰고 이름 바꾸기 → 쓰다가 꺼져도 파일이 깨지지 않음)
function flush() {
  flushTimer = null;
  const codes = [...dirty]; dirty.clear();
  for (const code of codes) {
    const file = roomFile(code), room = rooms.get(code);
    try {
      if (!room) { fs.rmSync(file, { force: true }); continue; }
      fs.writeFileSync(file + '.tmp', JSON.stringify(snapshot(room)));
      fs.renameSync(file + '.tmp', file);
    } catch (e) { console.warn('[battle] 저장 실패', code, e.message); }
  }
}
function loadAll() {
  if (!persist) return;
  const now = Date.now(); let n = 0;
  for (const f of fs.readdirSync(DATA_DIR)) {
    const file = path.join(DATA_DIR, f);
    if (!/^[A-Z0-9]{6}\.json$/.test(f)) { if (f.endsWith('.tmp')) fs.rmSync(file, { force: true }); continue; }
    try {
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!r || !r.code || now - (r.touched || 0) > ROOM_IDLE_MS) { fs.rmSync(file, { force: true }); continue; }
      r.subs = new Set(); r.spect = new Map(); r.restored = now;
      r.seats = (r.seats || [null, null]).map(P => P ? Object.assign(P, { conn: 0 }) : null);
      for (const l of r.log || []) if (l.i > seq) seq = l.i;
      rooms.set(r.code, r); n++;
      schedule(r);
    } catch (e) { try { fs.rmSync(file, { force: true }); } catch (x) {} }
  }
  if (n) console.log('[battle] 저장된 대결 ' + n + '개를 이어 받았어요');
}
// 배포 때 Railway가 보내는 종료 신호: 남은 변경을 바로 저장하고 끝낸다
function shutdown() {
  if (shuttingDown) return;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  try { if (persist) flush(); } catch (e) {}
  shuttingDown = true;
  for (const t of timers.values()) clearTimeout(t);
  // 접속한 사람들에게 "서버 업데이트 중" 알림 → 브라우저가 대기 화면을 띄우고 새 서버가 뜨면 다시 붙는다
  for (const r of rooms.values()) for (const sub of r.subs) { try { sub.res.write('event: maint\ndata: {}\n\n'); sub.res.end(); } catch (e) {} }
  for (const e of ENVS) for (const q of queues[e].splice(0)) { clearTimeout(q.timer); try { if (!q.res.writableEnded) json(q.res, 503, { error: 'maint' }); } catch (x) {} }
  setTimeout(() => process.exit(0), 400);
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function rnd(n) { return crypto.randomInt(n); }
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let t = 0; t < 50; t++) { let c = ''; for (let i = 0; i < 6; i++) c += A[rnd(A.length)]; if (!rooms.has(c)) return c; }
  return null;
}
function cleanName(s) { s = String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20); return s || 'Player'; }
function cleanDeck(d) {
  if (!d || typeof d !== 'object') return null;
  const key = k => (typeof k === 'string' && KEY_RE.test(k)) ? k : null;
  const list = (a, max) => Array.isArray(a) ? a.map(key).filter(Boolean).slice(0, max) : [];
  const out = { name: cleanName(d.name).slice(0, 40), legend: key(d.legend), champ: key(d.champ), main: list(d.main, 80), runes: list(d.runes, 24), bf: list(d.bf, 3) };
  if (!out.legend || !out.main.length) return null;
  return out;
}

// ---------------- 게임 상태 ----------------
function mkCard(room, k, o) { return { id: 'c' + (++room.cid), k, o, ex: false, dmg: 0, buff: 0, fd: false }; }
function newPlayer(pid, name, deck) { return { pid, name, deck, score: 0, hand: [], main: [], runeDeck: [], runes: [], base: [], trash: [], banish: [], champ: [], legend: [], peek: 0, mullDone: false, ready: false, rematch: false, conn: 0, seen: Date.now(), pool: { e: 0, p: {} }, auto: true }; }
const other = (room, s) => room.solo ? s : 1 - s;
const nSeats = room => room.solo ? 1 : 2;

function setupGame(room) {
  room.cid = room.cid || 0;
  room.fields = [];
  room.chain = []; room.prio = -1; room.sd = null; room.cb = null; room.scored = [[], []]; room.undoReq = null; room.fx = null;
  hists.delete(room.code);
  room.phase = room.seats[1] || room.solo ? 'mulligan' : 'waiting';
  if (room.phase === 'waiting') return;
  room.winner = null;
  room.first = room.solo ? 0 : rnd(2);
  room.turn = room.first; room.turnN = 0; room.started = Date.now();
  room.seats.forEach((P, s) => {
    if (!P) return;
    const d = P.deck;
    Object.assign(P, { score: 0, xp: 0, hand: [], main: [], runeDeck: [], runes: [], base: [], trash: [], banish: [], champ: [], legend: [], peek: 0, mullDone: false, rematch: false, firstDone: false, pool: { e: 0, p: {} } });
    P.legend = [mkCard(room, d.legend, s)];
    if (d.champ) P.champ = [mkCard(room, d.champ, s)];
    P.main = shuffle(d.main.map(k => mkCard(room, k, s)));
    P.runeDeck = shuffle(d.runes.map(k => mkCard(room, k, s)));
    const bfk = d.bf.length ? d.bf[rnd(d.bf.length)] : null;   // 3장 중 1장 무작위 (규칙 487.5)
    P.bfKey = bfk;
    for (let i = 0; i < 4 && P.main.length; i++) P.hand.push(P.main.shift());
  });
  // 전장: 선공 플레이어 것을 왼쪽에
  const order = room.solo ? [0] : [room.first, 1 - room.first];
  for (const s of order) { const P = room.seats[s]; if (P && P.bfKey) room.fields.push({ bf: mkCard(room, P.bfKey, s), units: [], ctl: -1, cont: -1 }); }
  log(room, -1, 'start', { first: room.first });
}
function log(room, s, e, a) {
  room.log.push(Object.assign({ s }, a || {}, { e, i: ++seq, t: Date.now() }));
  if (room.log.length > 260) room.log.splice(0, room.log.length - 230);
}

// 카드 찾기: {arr, i, c, zone, seat}
function findCard(room, id) {
  for (let s = 0; s < 2; s++) {
    const P = room.seats[s]; if (!P) continue;
    for (const z of ['hand', 'main', 'runeDeck', 'runes', 'base', 'trash', 'banish', 'champ', 'legend']) {
      const i = P[z].findIndex(c => c.id === id);
      if (i >= 0) return { arr: P[z], i, c: P[z][i], zone: z, seat: s };
    }
    for (const u of P.base) if (u.gear) { const i = u.gear.findIndex(g => g.id === id); if (i >= 0) return { arr: u.gear, i, c: u.gear[i], zone: 'att', seat: u.gear[i].o, host: u }; }
  }
  for (let f = 0; f < room.fields.length; f++) {
    const F = room.fields[f];
    const i = F.units.findIndex(c => c.id === id);
    if (i >= 0) return { arr: F.units, i, c: F.units[i], zone: 'field' + f, seat: F.units[i].o };
    for (const u of F.units) if (u.gear) { const j = u.gear.findIndex(g => g.id === id); if (j >= 0) return { arr: u.gear, i: j, c: u.gear[j], zone: 'att', seat: u.gear[j].o, host: u }; }
    if (F.bf.id === id) return { arr: null, i: -1, c: F.bf, zone: 'bf' + f, seat: F.bf.o };
  }
  const ci = (room.chain || []).findIndex(it => it.c.id === id);
  if (ci >= 0) return { arr: null, i: ci, c: room.chain[ci].c, zone: 'chain', seat: room.chain[ci].c.o };
  return null;
}
const PUBLIC = z => ['runes', 'base', 'trash', 'banish', 'champ', 'legend'].includes(z) || /^field|^bf/.test(z);
const HIDDEN = z => ['hand', 'main', 'runeDeck'].includes(z);
const fieldIdx = z => /^field\d$/.test(z) ? +z.slice(5) : -1;
// 카드가 판을 떠날 때: 상태 지우기, 장착한 장비는 기지로, 토큰은 사라짐
function strip(c) { c.ex = false; c.dmg = 0; c.buff = 0; c.fd = false; delete c.stun; delete c.tm; delete c.hid; }
function sendTo(room, c, to) {   // to: trash | banish | hand | base | mainBottom | mainTop
  const P = room.seats[c.o];
  if (c.gear && c.gear.length) { for (const g of c.gear) { strip(g); P.base.push(g); } delete c.gear; }
  const wasTok = I(c.k).token;
  if (to !== 'base') strip(c); else { c.fd = false; delete c.hid; }
  if (wasTok && to !== 'base') return;   // 토큰은 게임판 밖으로 나가면 사라진다
  if (to === 'mainTop') P.main.unshift(c); else if (to === 'mainBottom') P.main.push(c); else P[to].push(c);
}
function takeOut(room, f) {
  if (f.arr) f.arr.splice(f.i, 1);
  else if (f.zone === 'chain') room.chain.splice(f.i, 1);
  if (f.zone === 'main' && f.i < room.seats[f.seat].peek) room.seats[f.seat].peek = Math.max(0, room.seats[f.seat].peek - 1);
}

// ---------------- 비용 지불 ----------------
// 룬 하나로 탈진(에너지 1)과 재활용(힘 1)을 둘 다 할 수 있다. 에너지를 먼저 룬 구성·준비된 룬으로,
// 힘은 같은 영역 룬을 재활용 (이미 탈진한 룬부터). anyPow = 아무 영역의 힘 (숨기기 [A])
function payPlan(P, e, p, doms, anyPow) {
  const pool = P.pool || (P.pool = { e: 0, p: {} });
  const okDom = d => anyPow || !doms.length || doms.includes(d);
  let needE = e, needP = p;
  const useE = Math.min(pool.e, needE); needE -= useE;
  const useP = {};
  for (const d of Object.keys(pool.p)) { if (!needP) break; if (d === 'any' || okDom(d)) { const n = Math.min(pool.p[d], needP); if (n) { useP[d] = n; needP -= n; } } }
  const match = P.runes.filter(r => okDom(runeDom(r)));
  const ready = P.runes.filter(r => !r.ex);
  if (ready.length < needE || match.length < needP) return { ok: false, needE: e, needP: p, haveE: pool.e + ready.length, haveP: Object.values(pool.p).reduce((a, b) => a + b, 0) + match.length };
  const isM = r => okDom(runeDom(r));
  const both = Math.min(needE, needP);
  const exOrder = [...ready.filter(isM).slice(0, both), ...ready.filter(r => !isM(r)), ...ready.filter(isM).slice(both)];
  const ex = exOrder.slice(0, needE);
  const exSet = new Set(ex.map(r => r.id));
  const rcOrder = [...match.filter(r => r.ex || exSet.has(r.id)), ...match.filter(r => !r.ex && !exSet.has(r.id))];
  const rc = rcOrder.slice(0, needP);
  return { ok: true, useE, useP, ex, rc };
}
function applyPay(P, plan) {
  P.pool.e -= plan.useE;
  for (const d in plan.useP) { P.pool.p[d] -= plan.useP[d]; if (!P.pool.p[d]) delete P.pool.p[d]; }
  for (const r of plan.ex) r.ex = true;
  const rcDoms = [];
  for (const r of plan.rc) { const i = P.runes.indexOf(r); if (i >= 0) { P.runes.splice(i, 1); strip(r); P.runeDeck.push(r); rcDoms.push(runeDom(r)); } }
  return { ex: plan.ex.length, rc: rcDoms, pe: plan.useE, pp: Object.values(plan.useP).reduce((a, b) => a + b, 0) };
}

// ---------------- 상태 판정 ----------------
const speedOf = (room, c, fromHidden) => {
  if (fromHidden) return 2;
  const k = I(c.k).kw;
  return k.reaction ? 2 : k.action ? 1 : 0;
};
// 지금 이 사람이 무언가 할 수 있는 때인가 (speed: 0 보통, 1 행동, 2 반응)
function canTime(room, s, speed) {
  if (room.phase !== 'play' || room.cb) return false;
  if (room.chain.length) return room.prio === s && speed >= 2;
  if (room.sd) return room.sd.focus === s && speed >= 1;
  return room.turn === s;
}
const neutralOpen = room => room.phase === 'play' && !room.chain.length && !room.sd && !room.cb;
function unitsAt(room, f, s) { return room.fields[f].units.filter(c => c.o === s && isUnit(c) && !c.fd); }
function allUnits(room) {
  const out = [];
  room.seats.forEach(P => P && P.base.forEach(c => { if (isUnit(c)) out.push(c); }));
  room.fields.forEach(F => F.units.forEach(c => { if (isUnit(c) && !c.fd) out.push(c); }));
  return out;
}
function scoreBF(room, s, f, how) {
  const sc = room.scored[s] || (room.scored[s] = []);
  if (sc.includes(f)) return;
  sc.push(f);
  const P = room.seats[s];
  if (how === 'conquer' && P.score >= VICTORY - 1 && !room.fields.every((F, i) => sc.includes(i))) {
    // 마지막 1점은 이번 턴에 모든 전장을 득점해야 정복으로 얻는다 (규칙 473.1.b) → 대신 1장 뽑기
    drawCards(room, s, 1);
    log(room, s, 'finalDraw', { f });
    return;
  }
  P.score += 1;
  log(room, s, how, { f, v: P.score, k: room.fields[f].bf.k });
}
function drawCards(room, s, n) {
  const P = room.seats[s]; let got = 0;
  for (let i = 0; i < n; i++) {
    if (!P.main.length) {
      // 소진: 폐기장을 섞어 주 덱으로, 상대가 1점 (규칙 432)
      P.main = shuffle(P.trash.splice(0)); P.peek = 0;
      const o = other(room, s);
      if (o !== s && room.seats[o]) { room.seats[o].score += 1; }
      log(room, s, 'burnout', { to: o, v: o !== s && room.seats[o] ? room.seats[o].score : null });
      if (!P.main.length) break;
    }
    P.hand.push(P.main.shift()); got++;
  }
  if (got) P.peek = Math.max(0, P.peek - got);
  return got;
}
function checkWin(room) {
  if (room.phase !== 'play' || room.solo) return;
  const [a, b] = room.seats.map(P => P ? P.score : 0);
  const w = a >= VICTORY && a > b ? 0 : b >= VICTORY && b > a ? 1 : -1;
  if (w >= 0) { room.winner = w; room.phase = 'over'; room.chain = []; room.sd = null; room.cb = null; log(room, w, 'win'); }
}
// 정리 (규칙 323): 치명적 피해 처치 → 유닛 없는 전장 통제 잃음 → 남의 전장 숨긴 카드 폐기 → 전장의 장비는 기지로 → 결전 시작
function cleanup(room) {
  if (room.phase !== 'play') return;
  for (let guard = 0; guard < 6; guard++) {
    let changed = false;
    // 치명적 피해
    const dead = [];
    room.seats.forEach(P => P && P.base.forEach(c => { if (isUnit(c) && c.dmg > 0 && c.dmg >= might(c, roleOf(room, c))) dead.push(c); }));
    room.fields.forEach((F, f) => F.units.forEach(c => { if (isUnit(c) && !c.fd && c.dmg > 0 && c.dmg >= might(c, roleOf(room, c, f))) dead.push(c); }));
    for (const c of dead) { kill(room, c); changed = true; }
    room.fields.forEach((F, f) => {
      const showdownHere = room.sd && room.sd.f === f;
      if (F.ctl >= 0 && !unitsAt(room, f, F.ctl).length && !showdownHere) { log(room, F.ctl, 'lose', { f }); F.ctl = -1; changed = true; }
      for (let i = F.units.length - 1; i >= 0; i--) {
        const c = F.units[i];
        if (c.fd && F.ctl !== c.o) { F.units.splice(i, 1); sendTo(room, c, 'trash'); log(room, c.o, 'hiddenLost', { f, k: c.k }); changed = true; }
        else if (!c.fd && isGear(c) && !kw(c, 'deploy')) { F.units.splice(i, 1); c.fd = false; room.seats[c.o].base.push(c); changed = true; }
      }
    });
    if (!changed) break;
  }
  checkWin(room);
  if (room.phase !== 'play') return;
  if (neutralOpen(room)) stageShowdown(room);
}
function roleOf(room, c, f) {
  const sd = room.sd;
  if (!sd || !sd.combat || f !== sd.f) return null;
  return c.o === sd.att ? 'att' : 'def';
}
function kill(room, c) {
  const f = findCard(room, c.id); if (!f) return;
  takeOut(room, f);
  log(room, c.o, 'kill', { k: c.k, o: c.o, z: f.zone, id: c.id });
  sendTo(room, c, 'trash');
}
function stageShowdown(room) {
  for (let f = 0; f < room.fields.length; f++) {
    const F = room.fields[f];
    if (F.skip && F.skip === room.turnN + ':' + room.turn) continue;
    const here = [0, 1].filter(s => room.seats[s] && unitsAt(room, f, s).length);
    if (here.length === 2) {
      const att = F.cont >= 0 && here.includes(F.cont) ? F.cont : (F.ctl >= 0 ? 1 - F.ctl : room.turn);
      startShowdown(room, f, true, att);
      return;
    }
    if (here.length === 1 && F.ctl !== here[0]) { startShowdown(room, f, false, here[0]); return; }
    if (!here.length && F.cont >= 0) F.cont = -1;
  }
}
function startShowdown(room, f, combat, att) {
  room.sd = { f, combat, att, def: combat ? 1 - att : -1, focus: att, passes: 0 };
  room.prio = att;
  room.fields[f].cont = att;
  log(room, att, 'showdown', { f, combat, k: room.fields[f].bf.k });
  // 혼자 연습이거나 상대가 자리에 없으면 바로 끝낸다
  if (room.solo && !combat) endShowdown(room);
}
function endShowdown(room) {
  const sd = room.sd; if (!sd) return;
  room.sd = null;
  const F = room.fields[sd.f];
  if (sd.combat && unitsAt(room, sd.f, sd.att).length && unitsAt(room, sd.f, sd.def).length) {
    // 전투 피해는 제안만 하고, 플레이어가 눌러서 적용한다 (규칙을 프로그램이 강제하지 않게)
    room.cb = { f: sd.f, att: sd.att, def: sd.def };
    room.prio = sd.att;
    log(room, sd.att, 'combatReady', { f: sd.f, k: F.bf.k });
    return;
  }
  else {
    const here = [0, 1].filter(s => room.seats[s] && unitsAt(room, sd.f, s).length);
    if (here.length === 1 && F.ctl !== here[0]) establish(room, sd.f, here[0]);
    F.cont = -1;
  }
  room.prio = room.turn;
  cleanup(room);
}
function establish(room, f, s) {
  const F = room.fields[f];
  F.ctl = s; F.cont = -1;
  log(room, s, 'ctl', { f, k: F.bf.k });
  scoreBF(room, s, f, 'conquer');
}
// 전투 피해 배분 (규칙 467): 탱커 먼저, 후방 나중, 같은 순위 안에서는 처치하기 쉬운 유닛부터
function assign(total, list, role) {
  const grp = c => kw(c, 'tank') ? 0 : kw(c, 'backline') ? 2 : 1;
  const need = c => Math.max(1, might(c, role) - c.dmg);
  const order = list.slice().sort((a, b) => grp(a) - grp(b) || need(a) - need(b));
  const out = new Map();
  for (const c of order) { if (total <= 0) break; const g = Math.min(total, need(c)); out.set(c, g); total -= g; }
  if (total > 0 && order.length) { const last = order[order.length - 1]; out.set(last, (out.get(last) || 0) + total); }
  return out;
}
function combatPlan(room, cb) {
  const A = unitsAt(room, cb.f, cb.att), D = unitsAt(room, cb.f, cb.def);
  const sum = (L, role) => L.reduce((t, c) => t + (c.stun ? 0 : Math.max(0, might(c, role))), 0);
  const ma = sum(A, 'att'), md = sum(D, 'def');
  const toD = assign(ma, D, 'def'), toA = assign(md, A, 'att');
  const hits = [], dies = [];
  for (const [c, n] of toD) { hits.push([c.id, n]); if (c.dmg + n >= Math.max(1, might(c, 'def'))) dies.push(c.id); }
  for (const [c, n] of toA) { hits.push([c.id, n]); if (c.dmg + n >= Math.max(1, might(c, 'att'))) dies.push(c.id); }
  const mt = {}; A.forEach(c => mt[c.id] = might(c, 'att')); D.forEach(c => mt[c.id] = might(c, 'def'));
  return { f: cb.f, att: cb.att, def: cb.def, ma, md, hits, dies, mt };
}
function resolveCombat(room, sd, custom) {
  const F = room.fields[sd.f];
  const A = unitsAt(room, sd.f, sd.att), D = unitsAt(room, sd.f, sd.def);
  const plan = combatPlan(room, sd);
  let hits = plan.hits;
  if (custom) {   // 플레이어가 고친 배분 (전장에 있는 유닛만)
    const ids = new Set([...A, ...D].map(c => c.id));
    hits = custom.filter(h => Array.isArray(h) && ids.has(String(h[0]))).map(h => [String(h[0]), Math.max(0, Math.min(99, +h[1] || 0))]);
  }
  const byId = new Map([...A, ...D].map(c => [c.id, c]));
  for (const [id, n] of hits) { const c = byId.get(id); if (c) c.dmg += n; }
  const ma = plan.ma, md = plan.md;
  log(room, sd.att, 'combat', { f: sd.f, def: sd.def, ma, md, hits, k: F.bf.k });
  // 전투 정리: 치명적 피해 처치 (공격자·방어자 위력 기준)
  const dead = [...A.filter(c => c.dmg >= Math.max(1, might(c, 'att'))), ...D.filter(c => c.dmg >= Math.max(1, might(c, 'def')))];
  for (const c of dead) kill(room, c);
  allUnits(room).forEach(c => c.dmg = 0);   // 모든 유닛 회복
  const aLeft = unitsAt(room, sd.f, sd.att), dLeft = unitsAt(room, sd.f, sd.def);
  if (aLeft.length && dLeft.length) {
    for (const c of aLeft) { F.units.splice(F.units.indexOf(c), 1); room.seats[c.o].base.push(c); }
    log(room, sd.att, 'recall', { n: aLeft.length, f: sd.f });
  }
  const here = [0, 1].filter(s => room.seats[s] && unitsAt(room, sd.f, s).length);
  if (here.length === 1) { if (F.ctl !== here[0]) establish(room, sd.f, here[0]); }
  else if (!here.length && F.ctl >= 0) { log(room, F.ctl, 'lose', { f: sd.f }); F.ctl = -1; }
  F.cont = -1;
  log(room, -1, 'combatEnd', { f: sd.f, win: here.length === 1 ? here[0] : -1 });
}

// ---------------- 턴 ----------------
function beginTurn(room, s) {
  const P = room.seats[s];
  room.turn = s; room.prio = s; room.sd = null; room.cb = null; room.chain = [];
  room.fields.forEach(F => { delete F.skip; });
  room.scored = [[], []]; room.played = [0, 0];
  log(room, s, 'turn', { n: room.turnN });
  // 각성: 내 것 모두 준비
  [P.base, P.runes, P.champ, P.legend].forEach(z => z.forEach(c => { c.ex = false; (c.gear || []).forEach(g => g.ex = false); }));
  room.fields.forEach(F => F.units.forEach(c => { if (c.o === s) { c.ex = false; (c.gear || []).forEach(g => g.ex = false); } }));
  // 개시: 일시적 처치 → 점거
  const temp = allUnits(room).filter(c => c.o === s && kw(c, 'temporary'));
  for (const c of temp) kill(room, c);
  room.fields.forEach((F, f) => { if (F.ctl === s && unitsAt(room, f, s).length) scoreBF(room, s, f, 'hold'); });
  checkWin(room);
  if (room.phase !== 'play') return;
  // 전개: 룬 2장 (후공 첫 턴 +1)
  const extra = (!room.solo && s !== room.first && !P.firstDone) ? 1 : 0;
  let ch = 0; for (let i = 0; i < 2 + extra && P.runeDeck.length; i++) { const r = P.runeDeck.shift(); r.ex = false; P.runes.push(r); ch++; }
  // 뽑기
  const dr = drawCards(room, s, 1);
  P.firstDone = true;
  room.seats.forEach(Q => Q && (Q.pool = { e: 0, p: {} }));   // 주요 단계 시작: 룬 구성 비우기
  log(room, s, 'startTurn', { ch, dr, extra });
  checkWin(room);
}
function endTurn(room, s) {
  log(room, s, 'endTurn', {});
  // 만료: 모든 유닛 회복, 기절 해제, 이번 턴 효과 끝, 룬 구성 비우기
  allUnits(room).forEach(c => { c.dmg = 0; delete c.stun; delete c.tm; });
  room.seats.forEach(Q => Q && (Q.pool = { e: 0, p: {} }));
  const next = other(room, s);
  if (room.solo || next === room.first) room.turnN++;
  beginTurn(room, next);
}

// ---------------- 행동 ----------------
// 규칙 검사는 '도우미'다: 걸리면 이유를 알려 주고, 플레이어가 '그래도 진행'(force)하면 기록만 남기고 통과시킨다
function soft(room, seat, a, err, extra) {
  if (a.force) { log(room, seat, 'forced', { why: err }); return null; }
  return Object.assign({ err, soft: 1 }, extra || {});
}
// 반환: undefined (성공) 또는 { err, ... } (거절 이유를 브라우저에 알려 줌)
function act(room, seat, a) {
  const me = room.seats[seat];
  const opp = room.seats[1 - seat];
  const T = a.t;
  if (T === 'chat') { const text = String(a.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200); if (text) log(room, seat, 'chat', { text }); return; }
  if (T === 'concede') { if (room.phase === 'play' || room.phase === 'mulligan') { room.winner = room.solo ? null : 1 - seat; room.phase = 'over'; room.chain = []; room.sd = null; room.cb = null; log(room, seat, 'concede'); } return; }
  if (T === 'rematch') {
    if (room.phase !== 'over') return;
    me.rematch = true; log(room, seat, 'rematch');
    if (room.solo || (opp && opp.rematch)) setupGame(room);
    return;
  }
  if (T === 'auto') { me.auto = !!a.on; return; }
  if (T === 'dice') { const sides = [2, 6, 20].includes(+a.sides) ? +a.sides : 6; log(room, seat, 'dice', { sides, v: rnd(sides) + 1 }); return; }
  if (room.phase === 'mulligan') {
    if (T !== 'mull' || me.mullDone) return;
    const ids = (Array.isArray(a.ids) ? a.ids : []).slice(0, 2);
    const aside = [];
    for (const id of ids) { const i = me.hand.findIndex(c => c.id === id); if (i >= 0) aside.push(me.hand.splice(i, 1)[0]); }
    for (let i = 0; i < aside.length && me.main.length; i++) me.hand.push(me.main.shift());
    me.main.push(...shuffle(aside));    // 바꾼 카드는 재활용 (덱 맨 아래)
    me.mullDone = true;
    log(room, seat, 'mull', { n: aside.length });
    if (room.seats.every(P => !P || P.mullDone)) { room.phase = 'play'; room.turnN = 1; log(room, -1, 'begin', { turn: room.first }); beginTurn(room, room.first); }
    return;
  }
  if (room.phase !== 'play') return;

  // 되돌리기: 혼자 연습은 바로, 대결은 상대가 받아들여야
  if (T === 'undo') {
    const H = hists.get(room.code) || [];
    const last = H[H.length - 1];
    if (!last) return { err: 'noUndo' };
    if (room.solo) { restore(room, H.pop()); log(room, seat, 'undone', { what: last.what }); return; }
    if (last.by !== seat) return { err: 'undoOther' };
    room.undoReq = { s: seat, what: last.what, n: H.length };
    log(room, seat, 'undoAsk', { what: last.what });
    return;
  }
  if (T === 'undoAns') {
    const R = room.undoReq; if (!R || R.s === seat) return;
    room.undoReq = null;
    const H = hists.get(room.code) || [];
    if (a.ok && H.length === R.n) { restore(room, H.pop()); log(room, seat, 'undone', { what: R.what, by: R.s }); }
    else log(room, seat, 'undoNo', {});
    return;
  }
  // 이 아래 행동은 되돌릴 수 있게 직전 상태를 남긴다
  remember(room, seat, T);
  room.undoReq = null;

  // ---- 규칙대로 하는 행동 ----
  if (T === 'end') {
    if (room.turn !== seat) return { err: 'notTurn' };
    if (!neutralOpen(room)) {
      const r = soft(room, seat, a, 'busy'); if (r) return r;
      // 남은 체인은 해결된 것으로 (폐기장), 결전·전투는 닫는다
      while (room.chain.length) { const it = room.chain.pop(); sendTo(room, it.c, 'trash'); }
      room.sd = null; room.cb = null;
    }
    endTurn(room, seat);
    return;
  }
  if (T === 'combat') {
    const cb = room.cb; if (!cb) return;
    room.cb = null;
    if (a.how === 'manual') {
      room.fields[cb.f].skip = room.turnN + ':' + room.turn;   // 이번 턴엔 이 전장에서 전투를 다시 열지 않는다
      log(room, seat, 'combatManual', { f: cb.f });
      room.prio = room.turn;
      return;
    }
    resolveCombat(room, cb, Array.isArray(a.hits) ? a.hits.slice(0, 40) : null);
    room.prio = room.turn;
    cleanup(room);
    return;
  }
  if (T === 'setCtl') {   // 전장 통제를 손으로 (카드 효과 처리용)
    const F = room.fields[+a.f]; if (!F) return;
    const s2 = +a.s; F.ctl = s2 === 0 || s2 === 1 ? s2 : -1; F.cont = -1;
    log(room, seat, 'setCtl', { f: +a.f, to: F.ctl });
    return;
  }
  if (T === 'pass') return pass(room, seat);
  if (T === 'play') return playCard(room, seat, a);
  if (T === 'hide') return hideCard(room, seat, a);
  if (T === 'go') return standardMove(room, seat, a);
  if (T === 'rune') {   // 룬 하나를 직접: 탈진 → 에너지 1, 재활용 → 힘 1
    const f = findCard(room, String(a.id || '')); if (!f || f.seat !== seat || f.zone !== 'runes') return;
    const c = f.c;
    if (a.how === 'recycle') { const d = runeDom(c); takeOut(room, f); strip(c); me.runeDeck.push(c); me.pool.p[d] = (me.pool.p[d] || 0) + 1; log(room, seat, 'runeP', { k: c.k }); }
    else { if (c.ex) return { err: 'exhausted' }; c.ex = true; me.pool.e += 1; log(room, seat, 'runeE', { k: c.k }); }
    return;
  }
  if (T === 'equip') {
    const f = findCard(room, String(a.id || '')), g = findCard(room, String(a.to || ''));
    if (!f || !g || f.seat !== seat || g.seat !== seat || !isGear(f.c) || !isUnit(g.c) || !/^base$|^field/.test(g.zone)) return;
    if (!a.free) {
      const eq = I(f.c.k).eq || [0, 0];
      const plan = payPlan(me, eq[0], eq[1], I(f.c.k).dom, !I(f.c.k).dom.length);
      if (!plan.ok) { const r = soft(room, seat, a, 'cost', plan); if (r) return r; }
      else { const paid = applyPay(me, plan); if (paid.ex || paid.rc.length) log(room, seat, 'pay', paid); }
    }
    takeOut(room, f); f.c.ex = false; (g.c.gear || (g.c.gear = [])).push(f.c);
    log(room, seat, 'equip', { k: f.c.k, to: g.c.k });
    cleanup(room); return;
  }
  if (T === 'fx') return effect(room, seat, a);
  if (T === 'token') {
    const k = String(a.k || ''); if (!((/^tok[a-z0-9]{3,12}$/.test(k) && DB[k]) || GTOK_RE.test(k))) return;
    const n = Math.max(1, Math.min(5, +a.n || 1));
    const to = String(a.to || 'base'); const fi = fieldIdx(to);
    for (let i = 0; i < n; i++) { const c = mkCard(room, k, seat); c.ex = !a.ready; if (fi >= 0 && room.fields[fi]) room.fields[fi].units.push(c); else me.base.push(c); }
    log(room, seat, 'token', { k, n, to: fi >= 0 ? to : 'base' });
    cleanup(room); return;
  }

  // ---- 손으로 하는 조정 (카드 효과 처리용) ----
  if (T === 'draw') { const n = Math.max(1, Math.min(5, +a.n || 1)); const got = drawCards(room, seat, n); if (got) log(room, seat, 'draw', { n: got }); checkWin(room); return; }
  if (T === 'channel') { const n = Math.max(1, Math.min(3, +a.n || 1)); let got = 0; for (let i = 0; i < n && me.runeDeck.length; i++) { const r = me.runeDeck.shift(); r.ex = !!a.ex; me.runes.push(r); got++; } if (got) log(room, seat, 'channel', { n: got }); return; }
  if (T === 'shuffle') { shuffle(me.main); me.peek = 0; log(room, seat, 'shuffle'); return; }
  if (T === 'peek') { me.peek = Math.max(0, Math.min(5, +a.n || 0)); if (me.peek) log(room, seat, 'peek', { n: me.peek }); return; }
  if (T === 'xp') { const d = +a.d === -1 ? -1 : 1; me.xp = Math.max(0, Math.min(99, (me.xp || 0) + d)); log(room, seat, 'xp', { d, v: me.xp }); return; }
  if (T === 'score') { const d = +a.d === -1 ? -1 : 1; me.score = Math.max(0, Math.min(VICTORY + 4, me.score + d)); log(room, seat, 'score', { d, v: me.score }); checkWin(room); return; }
  if (T === 'pool') { const d = String(a.d || 'e'); const n = +a.n === -1 ? -1 : 1; if (d === 'e') me.pool.e = Math.max(0, me.pool.e + n); else if (DOMS.includes(d) || d === 'any') { me.pool.p[d] = Math.max(0, (me.pool.p[d] || 0) + n); if (!me.pool.p[d]) delete me.pool.p[d]; } return; }

  const f = findCard(room, String(a.id || ''));
  if (!f) return;
  const own = f.seat === seat;
  const c = f.c;
  if (T === 'tap') { if (!own || !(PUBLIC(f.zone) || f.zone === 'att')) return; c.ex = !c.ex; log(room, seat, c.ex ? 'exhaust' : 'ready', { k: c.fd ? null : c.k, z: f.zone }); return; }
  if (T === 'ctr') {
    if (!PUBLIC(f.zone) || HIDDEN(f.zone)) return;
    const kind = a.kind === 'buff' ? 'buff' : a.kind === 'tm' ? 'tm' : 'dmg'; const d = +a.d === -1 ? -1 : 1;
    c[kind] = kind === 'tm' ? Math.max(-20, Math.min(20, (c.tm || 0) + d)) : Math.max(0, Math.min(99, (c[kind] || 0) + d));
    log(room, seat, kind, { k: c.fd ? null : c.k, v: c[kind], o: f.seat });
    cleanup(room); return;
  }
  if (T === 'stun') { if (!isUnit(c) || !PUBLIC(f.zone)) return; if (c.stun) delete c.stun; else c.stun = 1; log(room, seat, c.stun ? 'stun' : 'unstun', { k: c.k, o: f.seat }); return; }
  if (T === 'flip') { if (!own || !/^field|^base/.test(f.zone)) return; c.fd = !c.fd; if (c.fd) c.hid = room.turnN; log(room, seat, c.fd ? 'hide' : 'unhide', { k: c.fd ? null : c.k }); cleanup(room); return; }
  if (T === 'reveal') { if (!own || f.zone !== 'hand') return; log(room, seat, 'reveal', { k: c.k }); return; }
  if (T === 'mv') return manualMove(room, seat, f, a);
}

function stateKey(room) { const { subs, spect, log: L, undoReq, fx, touched, restored, ...rest } = room; return JSON.stringify(rest); }
function remember(room, seat, what) {
  if (['chat', 'dice', 'auto', 'peek', 'reveal'].includes(what)) return;
  const H = hists.get(room.code) || []; hists.set(room.code, H);
  H.push({ by: seat, what, st: stateKey(room) });
  if (H.length > 15) H.shift();
}
function restore(room, h) {
  const st = JSON.parse(h.st);
  for (const k of Object.keys(st)) if (!['code', 'env', 'solo', 'quick', 'created', 'touched', 'restored'].includes(k)) room[k] = st[k];
  room.fx = null;
  // 접속 상태는 지금 것을 유지
  room.seats.forEach((P, s) => { if (P) { const live = [...room.subs].filter(x => x.seat === s).length; P.conn = live; } });
}

function pass(room, seat) {
  if (room.chain.length) {
    if (room.prio !== seat) return { err: 'notPrio' };
    const it = room.chain.pop();
    const c = it.c;
    log(room, seat, 'pass', {});
    log(room, c.o, 'resolve', { k: c.k, o: c.o, id: c.id });
    room.fx = { k: c.k, o: c.o, i: seq, at: it.at };
    sendTo(room, c, 'trash');
    if (room.chain.length) room.prio = other(room, room.chain[room.chain.length - 1].c.o);
    else if (room.sd) { room.sd.focus = other(room, room.sd.focus); room.sd.passes = 0; room.prio = room.sd.focus; }
    else room.prio = room.turn;
    cleanup(room);
    return;
  }
  if (room.sd) {
    if (room.sd.focus !== seat) return { err: 'notFocus' };
    room.sd.passes++;
    log(room, seat, 'pass', { sd: 1 });
    if (room.sd.passes >= nSeats(room)) endShowdown(room);
    else { room.sd.focus = other(room, seat); room.prio = room.sd.focus; }
    return;
  }
  return { err: 'nothing' };
}

function playCard(room, seat, a) {
  const me = room.seats[seat];
  const f = findCard(room, String(a.id || ''));
  if (!f || f.seat !== seat) return;
  const c = f.c, inf = I(c.k);
  const fromHidden = /^field/.test(f.zone) && c.fd;
  if (!(f.zone === 'hand' || f.zone === 'champ' || fromHidden)) return { err: 'zone' };
  if (fromHidden && (c.hid || 0) >= room.turnN && room.turn === seat && !room.solo) { const r = soft(room, seat, a, 'hiddenWait'); if (r) return r; }
  let speed = speedOf(room, c, fromHidden);
  const hf = fromHidden ? fieldIdx(f.zone) : -1;
  // 목적지
  let to = String(a.to || 'base'), fi = fieldIdx(to);
  if (inf.type === 'unit' && kw(c, 'ambush') && fi >= 0 && unitsAt(room, fi, seat).length) speed = Math.max(speed, 2);   // 매복: 내 유닛이 있는 전장에 반응으로
  if (!canTime(room, seat, speed)) { const r = soft(room, seat, a, room.chain.length ? 'needReaction' : room.sd ? 'needAction' : room.cb ? 'busy' : 'notTurn'); if (r) return r; }
  if (inf.type === 'unit') {
    if (fromHidden) { fi = hf; to = 'field' + hf; }
    else if (fi >= 0) { const F = room.fields[fi]; if (!F) return; if (F.ctl !== seat && !(kw(c, 'ambush') && unitsAt(room, fi, seat).length)) { const r = soft(room, seat, a, 'notYourBf'); if (r) return r; } }
    else to = 'base';
  } else if (inf.type === 'gear') { if (fromHidden) to = 'field' + hf; else if (!(kw(c, 'deploy') && fi >= 0 && room.fields[fi])) to = 'base'; fi = fieldIdx(to); }
  else if (inf.type !== 'spell') return { err: 'type' };
  // 비용
  let e = inf.e, p = inf.p;
  if (fromHidden || a.free) { e = 0; p = 0; }
  else if (a.cost && typeof a.cost === 'object') { e = Math.max(0, Math.min(20, +a.cost.e || 0)); p = Math.max(0, Math.min(12, +a.cost.p || 0)); }
  const acc = !!a.acc && inf.type === 'unit' && !!kw(c, 'accelerate');
  if (acc) { e += 1; p += 1; }
  if (e || p) {
    const plan = payPlan(me, e, p, inf.dom, !inf.dom.length);
    if (!plan.ok) { const r = soft(room, seat, a, 'cost', plan); if (r) return r; }
    else log(room, seat, 'pay', applyPay(me, plan));
  }
  takeOut(room, f);
  c.fd = false; delete c.hid;
  room.played = room.played || [0, 0]; room.played[seat]++;
  if (inf.type === 'spell') {
    room.chain.push({ c, at: hf });
    log(room, seat, 'play', { k: c.k, to: 'chain', ce: e, cp: p, hid: fromHidden ? 1 : 0, id: c.id });
    room.prio = other(room, seat);
    if (room.solo) return pass(room, seat);   // 혼자 연습: 바로 해결
  } else {
    c.ex = inf.type === 'unit' ? !(acc || /\bI enter ready\b/i.test(inf.t)) : false;
    if (fi >= 0) { room.fields[fi].units.push(c); if (inf.type === 'unit' && room.fields[fi].ctl !== seat) room.fields[fi].cont = seat; } else me.base.push(c);
    log(room, seat, 'play', { k: c.k, to: fi >= 0 ? 'field' + fi : 'base', ce: e, cp: p, acc: acc ? 1 : 0, hid: fromHidden ? 1 : 0, id: c.id });
    if (room.sd) { room.sd.passes = 0; }   // 결전 중에 무언가 했으면 넘기기를 다시 센다
  }
  cleanup(room);
}

function hideCard(room, seat, a) {
  const me = room.seats[seat];
  const f = findCard(room, String(a.id || ''));
  if (!f || f.seat !== seat || !(f.zone === 'hand' || f.zone === 'champ')) return;
  const fi = fieldIdx(String(a.to || '')); const F = room.fields[fi];
  if (!F) return;
  let r;
  if (!kw(f.c, 'hidden') && (r = soft(room, seat, a, 'notHidden'))) return r;
  if ((room.turn !== seat || !neutralOpen(room)) && (r = soft(room, seat, a, 'notTurn'))) return r;
  if (F.ctl !== seat && (r = soft(room, seat, a, 'notYourBf'))) return r;
  if (F.units.some(u => u.fd && u.o === seat) && (r = soft(room, seat, a, 'alreadyHidden'))) return r;
  if (!a.free) {
    const plan = payPlan(me, 0, 1, [], true);
    if (!plan.ok) { if ((r = soft(room, seat, a, 'cost', plan))) return r; }
    else log(room, seat, 'pay', applyPay(me, plan));
  }
  takeOut(room, f);
  f.c.fd = true; f.c.hid = room.turnN; f.c.ex = false;
  F.units.push(f.c);
  log(room, seat, 'hide', { f: fi });
  cleanup(room);
}

function standardMove(room, seat, a) {
  let r;
  if ((room.turn !== seat || !neutralOpen(room)) && (r = soft(room, seat, a, room.turn !== seat ? 'notTurn' : 'busy'))) return r;
  const ids = (Array.isArray(a.ids) ? a.ids : [a.id]).map(String).slice(0, 20);
  const to = String(a.to || ''); const fi = fieldIdx(to);
  if (to !== 'base' && !(fi >= 0 && room.fields[fi])) return;
  const list = [];
  for (const id of ids) {
    const f = findCard(room, id);
    if (!f || f.seat !== seat || !isUnit(f.c) || f.c.fd) continue;
    if (f.zone !== 'base' && fieldIdx(f.zone) < 0) continue;
    if (f.zone === to) continue;
    if (f.c.ex && !a.force) return { err: 'exhausted', soft: 1, k: f.c.k };
    if (f.c.stun && !a.force) return { err: 'stunned', soft: 1, k: f.c.k };
    if (fieldIdx(f.zone) >= 0 && fi >= 0 && !kw(f.c, 'ganking') && !a.force) return { err: 'needGanking', soft: 1, k: f.c.k };
    list.push(f);
  }
  if (!list.length) return;
  if (a.force) log(room, seat, 'forced', { why: 'move' });
  const ks = [];
  const froms = new Set();
  for (const f of list) {
    const c = f.c; const cur = findCard(room, c.id); takeOut(room, cur);
    c.ex = true;
    if (fi >= 0) room.fields[fi].units.push(c); else room.seats[seat].base.push(c);
    ks.push(c.k); froms.add(f.zone);
  }
  if (fi >= 0 && room.fields[fi].ctl !== seat) room.fields[fi].cont = seat;
  log(room, seat, 'go', { ks, to, from: [...froms][0], n: ks.length });
  cleanup(room);
}

function effect(room, seat, a) {
  const f = findCard(room, String(a.id || '')); if (!f) return;
  const c = f.c; const n = Math.max(1, Math.min(20, +a.n || 1));
  const onBoard = f.zone === 'base' || fieldIdx(f.zone) >= 0;
  switch (a.kind) {
    case 'dmg': if (!onBoard || !isUnit(c)) return; c.dmg += n; break;
    case 'heal': if (!onBoard) return; c.dmg = 0; break;
    case 'buff': if (!onBoard || !isUnit(c)) return; c.buff = Math.max(c.buff || 0, 1); break;
    case 'might': if (!onBoard || !isUnit(c)) return; c.tm = (c.tm || 0) + (+a.n < 0 ? -n : n); break;
    case 'stun': if (!onBoard || !isUnit(c)) return; c.stun = 1; break;
    case 'ready': if (!onBoard && f.zone !== 'runes' && f.zone !== 'legend') return; c.ex = false; break;
    case 'exhaust': if (!onBoard && f.zone !== 'runes' && f.zone !== 'legend') return; c.ex = true; break;
    case 'kill': if (!onBoard) return; takeOut(room, f); sendTo(room, c, 'trash'); break;
    case 'bounce': if (!onBoard) return; takeOut(room, f); sendTo(room, c, 'hand'); break;
    case 'banish': if (!onBoard && f.zone !== 'trash') return; takeOut(room, f); sendTo(room, c, 'banish'); break;
    case 'recall': if (fieldIdx(f.zone) < 0) return; takeOut(room, f); room.seats[c.o].base.push(c); break;
    default: return;
  }
  log(room, seat, 'fx', { kind: a.kind, k: c.fd ? null : c.k, n: +a.n < 0 ? -n : n, o: f.seat, id: c.id });
  cleanup(room);
}

function manualMove(room, seat, f, a) {
  const c = f.c;
  if (/^bf/.test(f.zone) || f.zone === 'legend' || f.zone === 'chain') return;
  const to = String(a.to || '');
  const owner = room.seats[f.seat];
  const own = f.seat === seat;
  // 상대 카드는 공개 구역에 있을 때 주인의 폐기장·추방지·손·덱 맨 아래로만 보낼 수 있다 (처치·되돌리기)
  if (!own && !((PUBLIC(f.zone) || f.zone === 'att') && ['trash', 'banish', 'hand', 'mainBottom', 'base'].includes(to))) return;
  if (!own && HIDDEN(f.zone)) return;
  let dest, pos = 'end';
  const fi = fieldIdx(to);
  if (fi >= 0) { const F = room.fields[fi]; if (!F) return; dest = F.units; }
  else if (to === 'mainTop') { dest = owner.main; pos = 'start'; }
  else if (to === 'mainBottom') dest = owner.main;
  else if (to === 'runeBottom') dest = owner.runeDeck;
  else if (['hand', 'base', 'trash', 'banish', 'runes', 'champ'].includes(to)) dest = owner[to];
  else return;
  if (dest === f.arr) return;
  takeOut(room, f);
  const toHidden = HIDDEN(to === 'mainTop' || to === 'mainBottom' ? 'main' : to === 'runeBottom' ? 'runeDeck' : to);
  if (c.gear && c.gear.length && (toHidden || ['trash', 'banish', 'runes', 'champ'].includes(to))) { for (const g of c.gear) { strip(g); owner.base.push(g); } delete c.gear; }
  if (toHidden || ['trash', 'banish'].includes(to)) strip(c);
  if (I(c.k).token && (toHidden || ['trash', 'banish', 'runes', 'champ'].includes(to))) { log(room, seat, 'mv', { k: c.k, from: f.zone, to, o: f.seat }); cleanup(room); return; }
  if (a.fd && own && f.zone === 'hand' && fi >= 0) { c.fd = true; c.hid = room.turnN; }
  if (pos === 'start') dest.unshift(c); else dest.push(c);
  if (fi >= 0 && !c.fd && isUnit(c) && room.fields[fi].ctl !== c.o) room.fields[fi].cont = c.o;
  const showK = !(c.fd || (HIDDEN(f.zone) && toHidden));
  log(room, seat, 'mv', { k: showK ? c.k : null, from: f.zone, to, o: f.seat });
  cleanup(room);
}

// ---------------- 자동 넘기기 ----------------
// 우선권/집중을 가진 사람이 지금 쓸 수 있는 카드가 하나도 없으면 잠깐 뒤 대신 넘긴다
function hasResponse(room, s, minSpeed) {
  const P = room.seats[s]; if (!P) return false;
  const fast = c => { const k = I(c.k).kw; return k.reaction || (minSpeed <= 1 && k.action) || (k.ambush && room.fields.some((F, f) => unitsAt(room, f, s).length)); };
  if (P.hand.some(fast) || P.champ.some(fast)) return true;
  if (room.fields.some(F => F.units.some(c => c.o === s && c.fd && ((c.hid || 0) < room.turnN || room.turn !== s)))) return true;
  const abil = c => !c.ex && /\[(Reaction|Action)\][^\n]*(\[>\]|—)|(—|::)\s*\[(Reaction|Action)\]/.test(I(c.k).t) && !/\[Add\]/.test(I(c.k).t.split('\n').find(l => /\[(Reaction|Action)\]/.test(l)) || '');
  const board = [...P.legend, ...P.base, ...room.fields.flatMap(F => F.units.filter(c => c.o === s && !c.fd))];
  return board.some(abil);
}
function waitingOn(room) {
  if (room.phase !== 'play') return -1;
  if (room.chain.length) return room.prio;
  if (room.sd) return room.sd.focus;
  return -1;
}
function schedule(room) {
  const old = timers.get(room.code); if (old) { clearTimeout(old); timers.delete(room.code); }
  const s = waitingOn(room); if (s < 0) return;
  const P = room.seats[s]; if (!P || P.auto === false) return;
  const minSpeed = room.chain.length ? 2 : 1;
  if (hasResponse(room, s, minSpeed)) return;
  const stamp = room.log.length ? room.log[room.log.length - 1].i : 0;
  const ms = AUTOPASS_MS || (900 + rnd(800));
  timers.set(room.code, setTimeout(() => {
    timers.delete(room.code);
    if (!rooms.has(room.code) || shuttingDown) return;
    const last = room.log.length ? room.log[room.log.length - 1].i : 0;
    if (last !== stamp || waitingOn(room) !== s) return;
    pass(room, s);   // 자동 넘기기는 되돌리기 목록에 넣지 않는다 (되돌리면 바로 또 넘어가므로)
    const L = room.log.slice().reverse().find(l => l.e === 'pass' && l.s === s); if (L) L.auto = 1;
    broadcast(room);
  }, ms));
}

// 보는 사람마다 다른 화면: 상대 손패·덱 순서·뒷면 카드는 가린다
function view(room, viewerSeat) {
  const pub = c => { const o = { id: c.id, k: c.k, o: c.o, ex: c.ex, dmg: c.dmg, buff: c.buff, fd: c.fd }; if (c.stun) o.st = 1; if (c.tm) o.tm = c.tm; if (c.hid) o.hid = c.hid; if (c.gear && c.gear.length) o.gear = c.gear.map(pub); return o; };
  const hid = c => ({ id: c.id, o: c.o, ex: c.ex, dmg: c.dmg, buff: c.buff, fd: true, hid: c.hid });
  const seats = room.seats.map((P, s) => {
    if (!P) return null;
    const mine = s === viewerSeat;
    return {
      name: P.name, deckName: P.deck.name, score: P.score, xp: P.xp || 0, conn: P.conn > 0, mullDone: P.mullDone, rematch: P.rematch, firstDone: !!P.firstDone, auto: P.auto !== false,
      legend: P.legend.map(pub), champ: P.champ.map(pub), base: P.base.map(c => c.fd && !mine ? hid(c) : pub(c)), runes: P.runes.map(pub),
      trash: P.trash.map(pub), banish: P.banish.map(pub), pool: P.pool || { e: 0, p: {} },
      hand: mine ? P.hand.map(pub) : P.hand.length, main: P.main.length, runeDeck: P.runeDeck.length,
      peek: mine ? P.main.slice(0, P.peek).map(pub) : P.peek, bfKey: P.bfKey,
    };
  });
  const fields = room.fields.map(F => ({ bf: pub(F.bf), ctl: F.ctl == null ? -1 : F.ctl, cont: F.cont == null ? -1 : F.cont, units: F.units.map(c => c.fd && c.o !== viewerSeat ? hid(c) : pub(c)) }));
  const H = hists.get(room.code) || [];
  const lastH = H[H.length - 1];
  return {
    code: room.code, env: room.env, solo: !!room.solo, quick: !!room.quick, phase: room.phase, turn: room.turn, turnN: room.turnN, first: room.first, winner: room.winner, me: viewerSeat,
    seats, fields, chain: (room.chain || []).map(it => Object.assign(pub(it.c), { at: it.at })), prio: room.prio, sd: room.sd, cb: room.cb ? combatPlan(room, room.cb) : null, scored: room.scored || [[], []], fx: room.fx || null,
    played: room.played || [0, 0], undoReq: room.undoReq || null, canUndo: !!lastH && (room.solo || lastH.by === viewerSeat), log: room.log.slice(-90), spect: room.spect.size,
  };
}

// ---------------- 연결 ----------------
function send(res, ev, data) { try { res.write('event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) {} }
function broadcast(room) {
  room.touched = Date.now();
  for (const sub of room.subs) send(sub.res, 'state', view(room, sub.seat));
  save(room);
  schedule(room);
}
function seatOf(room, pid) { return room.seats.findIndex(P => P && P.pid === pid); }

function createRoom(opts) {
  if (rooms.size >= MAX_ROOMS) sweep(true);
  if (rooms.size >= MAX_ROOMS) return null;
  const code = newCode(); if (!code) return null;
  const room = { code, env: opts.env, solo: !!opts.solo, quick: !!opts.quick, seats: [null, null], subs: new Set(), spect: new Map(), log: [], cid: 0, fields: [], chain: [], prio: -1, sd: null, cb: null, scored: [[], []], phase: 'waiting', created: Date.now(), touched: Date.now() };
  rooms.set(code, room);
  save(room);
  return room;
}
function sweep(force) {
  const now = Date.now();
  for (const [code, r] of rooms) {
    const empty = r.subs.size === 0;
    const last = Math.max(r.touched, r.restored || 0);   // 재배포로 다시 올라온 방은 사람들이 돌아올 시간을 준다
    if (now - r.touched > ROOM_IDLE_MS || (empty && now - last > (force ? 60 * 1000 : EMPTY_ROOM_MS))) { rooms.delete(code); dropFile(code); }
  }
}
setInterval(() => sweep(false), 60 * 1000).unref();
// 연결 유지 (프록시가 조용한 연결을 끊지 않게)
setInterval(() => { for (const r of rooms.values()) for (const sub of r.subs) { try { sub.res.write(': ping\n\n'); } catch (e) {} } }, 20 * 1000).unref();

// 간단한 요청 제한: pid별 초당 12회
const hits = new Map();
function limited(key) {
  const now = Date.now(); const h = hits.get(key) || { t: now, n: 0 };
  if (now - h.t > 1000) { h.t = now; h.n = 0; }
  h.n++; hits.set(key, h);
  if (hits.size > 5000) hits.clear();
  return h.n > 12;
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', d => { size += d.length; if (size > 24 * 1024) { req.destroy(); resolve(null); } else chunks.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

function queueStats() { return { kr: queues.kr.length, global: queues.global.length, rooms: [...rooms.values()].filter(r => r.phase === 'play' || r.phase === 'mulligan').length }; }

async function handle(req, res, urlPath) {
  if (!urlPath.startsWith('/api/battle/')) return false;
  if (shuttingDown) { json(res, 503, { error: 'maint' }); return true; }   // 끄는 중에 온 요청은 새 서버로 다시 보내게
  const u = new URL(req.url, 'http://x');
  const route = urlPath.slice('/api/battle/'.length);

  if (req.method === 'GET' && route === 'stats') { json(res, 200, queueStats()); return true; }
  if (req.method === 'GET' && route === 'room') { json(res, 200, { exists: rooms.has(String(u.searchParams.get('code') || '').toUpperCase()) }); return true; }

  if (req.method === 'GET' && route === 'stream') {
    const code = String(u.searchParams.get('room') || '').toUpperCase();
    const pid = String(u.searchParams.get('pid') || '');
    const room = rooms.get(code);
    if (!room || !PID_RE.test(pid)) { json(res, 404, { error: 'room' }); return true; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const seat = seatOf(room, pid);
    const sub = { res, seat: seat >= 0 ? seat : -1, pid };
    room.subs.add(sub);
    if (seat >= 0) { if (!room.seats[seat].conn++) log(room, seat, 'join'); room.seats[seat].seen = Date.now(); }
    else room.spect.set(pid, (room.spect.get(pid) || 0) + 1);
    broadcast(room);
    req.on('close', () => {
      room.subs.delete(sub);
      if (shuttingDown) return;
      if (seat >= 0 && room.seats[seat]) { room.seats[seat].conn = Math.max(0, room.seats[seat].conn - 1); if (!room.seats[seat].conn) log(room, seat, 'leave'); }
      else { const n = (room.spect.get(pid) || 1) - 1; if (n > 0) room.spect.set(pid, n); else room.spect.delete(pid); }
      if (rooms.has(room.code)) broadcast(room);
    });
    return true;
  }

  if (req.method !== 'POST') { json(res, 405, { error: 'method' }); return true; }
  const body = await readBody(req);
  if (!body) { json(res, 400, { error: 'body' }); return true; }
  const pid = String(body.pid || '');
  if (!PID_RE.test(pid)) { json(res, 400, { error: 'pid' }); return true; }
  if (limited(pid)) { json(res, 429, { error: 'slow' }); return true; }
  const env = ENVS.includes(body.env) ? body.env : 'global';

  if (route === 'host' || route === 'solo') {
    const deck = cleanDeck(body.deck); if (!deck) { json(res, 400, { error: 'deck' }); return true; }
    const room = createRoom({ env, solo: route === 'solo' });
    if (!room) { json(res, 503, { error: 'full' }); return true; }
    room.seats[0] = newPlayer(pid, cleanName(body.name), deck);
    log(room, 0, 'host');
    setupGame(room);
    save(room);
    json(res, 200, { code: room.code });
    return true;
  }
  if (route === 'join') {
    const room = rooms.get(String(body.code || '').toUpperCase());
    if (!room) { json(res, 404, { error: 'room' }); return true; }
    if (seatOf(room, pid) >= 0) { json(res, 200, { code: room.code, seat: seatOf(room, pid) }); return true; }
    const deck = cleanDeck(body.deck);
    if (!room.solo && !room.seats[1] && deck && !body.watch) {
      room.seats[1] = newPlayer(pid, cleanName(body.name), deck);
      log(room, 1, 'sit');
      setupGame(room);
      broadcast(room);
      json(res, 200, { code: room.code, seat: 1 });
      return true;
    }
    json(res, 200, { code: room.code, seat: -1, env: room.env });
    return true;
  }
  if (route === 'queue') {
    const deck = cleanDeck(body.deck); if (!deck) { json(res, 400, { error: 'deck' }); return true; }
    if (matched.has(pid)) { const code = matched.get(pid); matched.delete(pid); json(res, 200, { code }); return true; }
    const q = queues[env];
    // 같은 사람의 이전 대기는 지우고
    for (let i = q.length - 1; i >= 0; i--) if (q[i].pid === pid) { clearTimeout(q[i].timer); try { json(q[i].res, 200, { waiting: true }); } catch (e) {} q.splice(i, 1); }
    const oth = q.shift();
    if (oth) {
      clearTimeout(oth.timer);
      const room = createRoom({ env, quick: true });
      if (!room) { q.unshift(oth); json(res, 503, { error: 'full' }); return true; }
      room.seats[0] = newPlayer(oth.pid, oth.name, oth.deck);
      room.seats[1] = newPlayer(pid, cleanName(body.name), deck);
      log(room, -1, 'matched');
      setupGame(room);
      save(room);
      if (!oth.res.writableEnded) json(oth.res, 200, { code: room.code }); else matched.set(oth.pid, room.code);
      json(res, 200, { code: room.code });
      return true;
    }
    const entry = { pid, name: cleanName(body.name), deck, res, at: Date.now() };
    entry.timer = setTimeout(() => { const i = q.indexOf(entry); if (i >= 0) q.splice(i, 1); if (!res.writableEnded) json(res, 200, { waiting: true, stats: queueStats() }); }, QUEUE_WAIT_MS);
    q.push(entry);
    req.on('close', () => { if (!res.writableEnded) { const i = q.indexOf(entry); if (i >= 0) { q.splice(i, 1); clearTimeout(entry.timer); } } });
    return true;
  }
  if (route === 'unqueue') {
    for (const e of ENVS) { const q = queues[e]; for (let i = q.length - 1; i >= 0; i--) if (q[i].pid === pid) { clearTimeout(q[i].timer); try { json(q[i].res, 200, { waiting: false, cancelled: true }); } catch (x) {} q.splice(i, 1); } }
    matched.delete(pid);
    json(res, 200, { ok: true });
    return true;
  }
  if (route === 'act') {
    const room = rooms.get(String(body.code || '').toUpperCase());
    if (!room) { json(res, 404, { error: 'room' }); return true; }
    const seat = seatOf(room, pid);
    if (seat < 0) { json(res, 403, { error: 'seat' }); return true; }
    const a = body.a && typeof body.a === 'object' ? body.a : {};
    let r;
    try { r = act(room, seat, a); } catch (e) { console.warn('[battle] act', a.t, e && e.stack); r = { err: 'bug' }; }
    // 아무것도 안 바뀐 행동(거절 포함)은 되돌리기 목록에서 뺀다
    { const H = hists.get(room.code); if (H && H.length && H[H.length - 1].what === a.t && H[H.length - 1].by === seat && H[H.length - 1].st === stateKey(room)) H.pop(); }
    if (r && r.err) {
      json(res, 200, { ok: false, err: r.err, info: r });
      broadcast(room);
      return true;
    }
    broadcast(room);
    json(res, 200, { ok: true });
    return true;
  }
  if (route === 'leave') {
    const room = rooms.get(String(body.code || '').toUpperCase());
    if (room) { const seat = seatOf(room, pid); if (seat >= 0 && room.phase !== 'over' && room.phase !== 'waiting' && !room.solo) { room.winner = 1 - seat; room.phase = 'over'; room.chain = []; room.sd = null; room.cb = null; log(room, seat, 'concede'); broadcast(room); } }
    json(res, 200, { ok: true });
    return true;
  }
  json(res, 404, { error: 'route' });
  return true;
}

loadDB();
loadAll();

module.exports = { handle, _rooms: rooms, _act: act, _view: view, _flush: flush, _DB: () => DB, _setupGame: setupGame, _newPlayer: newPlayer, _schedule: schedule, _hists: hists, _state: stateKey };
