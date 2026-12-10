// 민물고래 대결 서버: 사람끼리 1v1 (빠른 대전 / 방 코드 / 관전 / 혼자 연습)
// 외부 패키지 없이 Node 기본 http만 사용. 실시간은 SSE(서버 → 브라우저) + POST(브라우저 → 서버).
// 방은 메모리에서 돌리고, Railway 볼륨(/data/battle)에 방마다 파일로 저장해 서버를 다시 배포해도 대결이 이어진다.
// 상대 손패·덱 순서는 서버 밖으로 나가지 않는다.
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

const rooms = new Map();            // code -> room
const queues = { kr: [], global: [] };   // [{pid, name, deck, res, timer, at}]
const matched = new Map();          // pid -> code (롱폴 사이에 잡힌 매치)
let seq = 0;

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
function dropFile(code) { if (persist && !shuttingDown) { dirty.add(code); if (!flushTimer) flushTimer = setTimeout(flush, 300); } }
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
function newPlayer(pid, name, deck) { return { pid, name, deck, score: 0, hand: [], main: [], runeDeck: [], runes: [], base: [], trash: [], banish: [], champ: [], legend: [], peek: 0, mullDone: false, ready: false, rematch: false, conn: 0, seen: Date.now() }; }

function setupGame(room) {
  room.cid = room.cid || 0;
  room.fields = [];
  room.phase = room.seats[1] || room.solo ? 'mulligan' : 'waiting';
  if (room.phase === 'waiting') return;
  room.winner = null;
  room.first = room.solo ? 0 : rnd(2);
  room.turn = room.first; room.turnN = 0; room.started = Date.now();
  room.seats.forEach((P, s) => {
    if (!P) return;
    const d = P.deck;
    Object.assign(P, { score: 0, hand: [], main: [], runeDeck: [], runes: [], base: [], trash: [], banish: [], champ: [], legend: [], peek: 0, mullDone: false, rematch: false, firstDone: false });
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
  for (const s of order) { const P = room.seats[s]; if (P && P.bfKey) room.fields.push({ bf: mkCard(room, P.bfKey, s), units: [] }); }
  log(room, -1, 'start', { first: room.first });
}
function log(room, s, e, a) {
  room.log.push(Object.assign({ s, e }, a || {}, { i: ++seq, t: Date.now() }));
  if (room.log.length > 220) room.log.splice(0, room.log.length - 200);
}

// 카드 찾기: [배열, 위치, 카드, 구역 이름, 주인]
function findCard(room, id) {
  for (let s = 0; s < 2; s++) {
    const P = room.seats[s]; if (!P) continue;
    for (const z of ['hand', 'main', 'runeDeck', 'runes', 'base', 'trash', 'banish', 'champ', 'legend']) {
      const i = P[z].findIndex(c => c.id === id);
      if (i >= 0) return { arr: P[z], i, c: P[z][i], zone: z, seat: s };
    }
  }
  for (let f = 0; f < room.fields.length; f++) {
    const F = room.fields[f];
    const i = F.units.findIndex(c => c.id === id);
    if (i >= 0) return { arr: F.units, i, c: F.units[i], zone: 'field' + f, seat: F.units[i].o };
    if (F.bf.id === id) return { arr: null, i: -1, c: F.bf, zone: 'bf' + f, seat: F.bf.o };
  }
  return null;
}
const PUBLIC = z => ['runes', 'base', 'trash', 'banish', 'champ', 'legend'].includes(z) || /^field|^bf/.test(z);
const HIDDEN = z => ['hand', 'main', 'runeDeck'].includes(z);

function act(room, seat, a) {
  const me = room.seats[seat];
  const opp = room.seats[1 - seat];
  const T = a.t;
  if (T === 'chat') { const text = String(a.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200); if (text) log(room, seat, 'chat', { text }); return; }
  if (T === 'concede') { if (room.phase === 'play' || room.phase === 'mulligan') { room.winner = room.solo ? null : 1 - seat; room.phase = 'over'; log(room, seat, 'concede'); } return; }
  if (T === 'rematch') {
    if (room.phase !== 'over') return;
    me.rematch = true; log(room, seat, 'rematch');
    if (room.solo || (opp && opp.rematch)) setupGame(room);
    return;
  }
  if (T === 'dice') { const sides = [2, 6, 20].includes(+a.sides) ? +a.sides : 6; log(room, seat, 'dice', { sides, v: rnd(sides) + 1 }); return; }
  if (room.phase === 'mulligan') {
    if (T !== 'mull' || me.mullDone) return;
    const ids = (Array.isArray(a.ids) ? a.ids : []).slice(0, 2);
    const aside = [];
    for (const id of ids) { const i = me.hand.findIndex(c => c.id === id); if (i >= 0) aside.push(me.hand.splice(i, 1)[0]); }
    for (let i = 0; i < aside.length && me.main.length; i++) me.hand.push(me.main.shift());
    me.main.push(...shuffle(aside));    // 바꾼 카드는 덱 맨 아래 (규칙: recycle)
    me.mullDone = true;
    log(room, seat, 'mull', { n: aside.length });
    if (room.seats.every(P => !P || P.mullDone)) { room.phase = 'play'; room.turn = room.first; room.turnN = 1; log(room, -1, 'play', { turn: room.first }); }
    return;
  }
  if (room.phase !== 'play' && room.phase !== 'over') return;

  if (T === 'draw') { const n = Math.max(1, Math.min(5, +a.n || 1)); let got = 0; for (let i = 0; i < n; i++) { if (!me.main.length) { log(room, seat, 'empty'); break; } me.hand.push(me.main.shift()); got++; } if (got) log(room, seat, 'draw', { n: got }); me.peek = Math.max(0, me.peek - got); return; }
  if (T === 'channel') { const n = Math.max(1, Math.min(3, +a.n || 1)); let got = 0; for (let i = 0; i < n && me.runeDeck.length; i++) { me.runes.push(me.runeDeck.shift()); got++; } if (got) log(room, seat, 'channel', { n: got }); return; }
  if (T === 'shuffle') { shuffle(me.main); me.peek = 0; log(room, seat, 'shuffle'); return; }
  if (T === 'peek') { me.peek = Math.max(0, Math.min(5, +a.n || 0)); if (me.peek) log(room, seat, 'peek', { n: me.peek }); return; }
  if (T === 'score') { const d = +a.d === -1 ? -1 : 1; me.score = Math.max(0, Math.min(VICTORY + 4, me.score + d)); log(room, seat, 'score', { d, v: me.score }); if (me.score >= VICTORY && room.phase === 'play' && !room.solo) { room.winner = seat; room.phase = 'over'; log(room, seat, 'win'); } return; }
  if (T === 'readyAll') { readyAll(room, seat); log(room, seat, 'readyAll'); return; }
  if (T === 'startTurn') {
    if (room.turn !== seat || room.phase !== 'play') return;
    readyAll(room, seat);
    const extra = (!room.solo && seat !== room.first && !me.firstDone) ? 1 : 0;
    let ch = 0; for (let i = 0; i < 2 + extra && me.runeDeck.length; i++) { me.runes.push(me.runeDeck.shift()); ch++; }
    let dr = 0; if (me.main.length) { me.hand.push(me.main.shift()); dr = 1; me.peek = Math.max(0, me.peek - 1); } else log(room, seat, 'empty');
    me.firstDone = true;
    log(room, seat, 'startTurn', { ch, dr, extra });
    return;
  }
  if (T === 'endTurn') {
    if (room.turn !== seat || room.phase !== 'play') return;
    // 만료 단계: 모든 유닛 회복 (규칙 317.2.b)
    for (const F of room.fields) F.units.forEach(c => c.dmg = 0);
    room.seats.forEach(P => P && P.base.forEach(c => c.dmg = 0));
    if (!room.solo && opp) { room.turn = 1 - seat; if (room.turn === room.first) room.turnN++; } else room.turnN++;
    log(room, seat, 'endTurn', { next: room.turn, n: room.turnN });
    return;
  }

  // 카드 하나에 대한 동작
  const f = findCard(room, String(a.id || ''));
  if (!f) return;
  const own = f.seat === seat;
  const c = f.c;
  if (T === 'tap') { if (!own || !PUBLIC(f.zone)) return; c.ex = !c.ex; log(room, seat, c.ex ? 'exhaust' : 'ready', { k: c.fd ? null : c.k, z: f.zone }); return; }
  if (T === 'ctr') { if (!PUBLIC(f.zone) || HIDDEN(f.zone)) return; const kind = a.kind === 'buff' ? 'buff' : 'dmg'; const d = +a.d === -1 ? -1 : 1; c[kind] = Math.max(0, Math.min(99, c[kind] + d)); log(room, seat, kind, { k: c.fd ? null : c.k, v: c[kind], o: f.seat }); return; }
  if (T === 'flip') { if (!own || !/^field|^base/.test(f.zone)) return; c.fd = !c.fd; log(room, seat, c.fd ? 'hide' : 'unhide', { k: c.fd ? null : c.k }); return; }
  if (T === 'reveal') { if (!own || f.zone !== 'hand') return; log(room, seat, 'reveal', { k: c.k }); return; }
  if (T === 'move') {
    if (/^bf/.test(f.zone) || f.zone === 'legend') return;
    const to = String(a.to || '');
    const owner = room.seats[f.seat];
    // 상대 카드는 공개 구역에 있을 때 주인의 버림·추방·손·덱 맨 아래로만 보낼 수 있다 (처치·되돌리기)
    if (!own && !(PUBLIC(f.zone) && ['trash', 'banish', 'hand', 'mainBottom'].includes(to))) return;
    if (!own && HIDDEN(f.zone)) return;
    let dest, pos = 'end';
    if (/^field[01]$/.test(to)) { const F = room.fields[+to.slice(5)]; if (!F) return; dest = F.units; }
    else if (to === 'mainTop') { dest = owner.main; pos = 'start'; }
    else if (to === 'mainBottom') dest = owner.main;
    else if (to === 'runeBottom') dest = owner.runeDeck;
    else if (['hand', 'base', 'trash', 'banish', 'runes', 'champ'].includes(to)) dest = owner[to];
    else return;
    if (dest === f.arr) return;
    f.arr.splice(f.i, 1);
    const wasHidden = HIDDEN(f.zone) && !(f.zone === 'hand' && to === 'hand');
    if (HIDDEN(to === 'mainTop' || to === 'mainBottom' ? 'main' : to === 'runeBottom' ? 'runeDeck' : to)) { c.ex = false; c.dmg = 0; c.buff = 0; c.fd = false; }
    if (['trash', 'banish'].includes(to)) { c.ex = false; c.dmg = 0; c.buff = 0; c.fd = false; }
    if (a.fd && own && f.zone === 'hand' && /^field/.test(to)) c.fd = true;   // 숨김(Hidden) 카드 뒷면으로 놓기
    if (pos === 'start') dest.unshift(c); else dest.push(c);
    if (f.zone === 'main' && f.i < owner.peek) owner.peek = Math.max(0, owner.peek - 1);
    const showK = !(c.fd || (HIDDEN(f.zone) && HIDDEN(to === 'mainTop' || to === 'mainBottom' ? 'main' : to === 'runeBottom' ? 'runeDeck' : to)));
    log(room, seat, 'move', { k: showK ? c.k : null, from: f.zone, to, o: f.seat });
    return;
  }
}
function readyAll(room, seat) {
  const P = room.seats[seat];
  [P.base, P.runes, P.champ, P.legend].forEach(z => z.forEach(c => c.ex = false));
  room.fields.forEach(F => F.units.forEach(c => { if (c.o === seat) c.ex = false; }));
}

// 보는 사람마다 다른 화면: 상대 손패·덱 순서·뒷면 카드는 가린다
function view(room, viewerSeat) {
  const pub = c => ({ id: c.id, k: c.k, o: c.o, ex: c.ex, dmg: c.dmg, buff: c.buff, fd: c.fd });
  const hid = c => ({ id: c.id, o: c.o, ex: c.ex, dmg: c.dmg, buff: c.buff, fd: true });
  const seats = room.seats.map((P, s) => {
    if (!P) return null;
    const mine = s === viewerSeat;
    return {
      name: P.name, deckName: P.deck.name, score: P.score, conn: P.conn > 0, mullDone: P.mullDone, rematch: P.rematch, firstDone: !!P.firstDone,
      legend: P.legend.map(pub), champ: P.champ.map(pub), base: P.base.map(c => c.fd && !mine ? hid(c) : pub(c)), runes: P.runes.map(pub),
      trash: P.trash.map(pub), banish: P.banish.map(pub),
      hand: mine ? P.hand.map(pub) : P.hand.length, main: P.main.length, runeDeck: P.runeDeck.length,
      peek: mine ? P.main.slice(0, P.peek).map(pub) : P.peek, bfKey: P.bfKey,
    };
  });
  const fields = room.fields.map(F => ({ bf: pub(F.bf), units: F.units.map(c => c.fd && c.o !== viewerSeat ? hid(c) : pub(c)) }));
  return { code: room.code, env: room.env, solo: !!room.solo, quick: !!room.quick, phase: room.phase, turn: room.turn, turnN: room.turnN, first: room.first, winner: room.winner, me: viewerSeat, seats, fields, log: room.log.slice(-80), spect: room.spect.size };
}

// ---------------- 연결 ----------------
function send(res, ev, data) { try { res.write('event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) {} }
function broadcast(room) {
  room.touched = Date.now();
  for (const sub of room.subs) send(sub.res, 'state', view(room, sub.seat));
  save(room);
}
function seatOf(room, pid) { return room.seats.findIndex(P => P && P.pid === pid); }

function createRoom(opts) {
  if (rooms.size >= MAX_ROOMS) sweep(true);
  if (rooms.size >= MAX_ROOMS) return null;
  const code = newCode(); if (!code) return null;
  const room = { code, env: opts.env, solo: !!opts.solo, quick: !!opts.quick, seats: [null, null], subs: new Set(), spect: new Map(), log: [], cid: 0, fields: [], phase: 'waiting', created: Date.now(), touched: Date.now() };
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
    const other = q.shift();
    if (other) {
      clearTimeout(other.timer);
      const room = createRoom({ env, quick: true });
      if (!room) { q.unshift(other); json(res, 503, { error: 'full' }); return true; }
      room.seats[0] = newPlayer(other.pid, other.name, other.deck);
      room.seats[1] = newPlayer(pid, cleanName(body.name), deck);
      log(room, -1, 'matched');
      setupGame(room);
      save(room);
      if (!other.res.writableEnded) json(other.res, 200, { code: room.code }); else matched.set(other.pid, room.code);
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
    act(room, seat, a);
    broadcast(room);
    json(res, 200, { ok: true });
    return true;
  }
  if (route === 'leave') {
    const room = rooms.get(String(body.code || '').toUpperCase());
    if (room) { const seat = seatOf(room, pid); if (seat >= 0 && room.phase !== 'over' && room.phase !== 'waiting' && !room.solo) { room.winner = 1 - seat; room.phase = 'over'; log(room, seat, 'concede'); broadcast(room); } }
    json(res, 200, { ok: true });
    return true;
  }
  json(res, 404, { error: 'route' });
  return true;
}

loadAll();

module.exports = { handle, _rooms: rooms, _act: act, _view: view, _flush: flush };
