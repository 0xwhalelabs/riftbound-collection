// 뒤로가기 도우미 (덱 빌더·대결 공용)
// - 위쪽 막대 왼쪽에 '‹ 뒤로' 버튼을 넣는다.
// - 창(연습 화면·모달·대결 화면 등)이 열리면 방문 기록을 하나 쌓아서,
//   휴대폰 뒤로 제스처나 브라우저 뒤로 버튼이 페이지를 떠나지 않고 그 창부터 닫게 한다.
// - 열린 창이 없으면 이전 페이지(같은 사이트)로, 없으면 홈으로 간다.
(function () {
  'use strict';
  const LANG = (() => { const p = { en: 'en', kr: 'ko', cn: 'zh' }[localStorage.getItem('rb_print')]; if (p) return p; const n = navigator.language || ''; return /^ko/i.test(n) ? 'ko' : /^zh/i.test(n) ? 'zh' : 'en'; })();
  const T = { back: { ko: '뒤로', en: 'Back', zh: '返回' }, home: { ko: '홈으로', en: 'Home', zh: '首页' } };
  const tr = k => T[k][LANG] || T[k].en;
  const stack = [];          // [{ id, close, label }]
  let skip = 0;              // 우리가 직접 부른 history.back() 에서 오는 popstate 수
  let fallback = null;       // 열린 창이 없을 때 할 일 (페이지가 정할 수 있음)
  let baseLabel = null;
  let btn = null;

  function topLabel() { const top = stack[stack.length - 1]; return (top && top.label) || baseLabel || tr('back'); }
  function render() { if (btn) { const l = topLabel(); btn.querySelector('span').textContent = l; btn.setAttribute('aria-label', l); btn.title = l; } }

  function open(id, close, opt) {
    opt = opt || {};
    const i = stack.findIndex(x => x.id === id);
    if (i >= 0) { stack[i].close = close; stack[i].label = opt.label || stack[i].label; render(); return; }
    stack.push({ id, close, label: opt.label || null });
    try { history.pushState(Object.assign({}, history.state || {}, { rbLayer: id, rbDepth: stack.length }), '', opt.url || location.href); } catch (e) {}
    render();
  }
  // 창이 화면 안의 닫기 버튼 등으로 닫혔을 때: 쌓아 둔 기록을 하나 되돌린다
  function closed(id) {
    const i = stack.findIndex(x => x.id === id);
    if (i < 0) return false;
    const n = stack.length - i;
    stack.splice(i);
    skip += 1;   // 여러 칸을 한 번에 되돌려도 popstate 는 한 번 온다
    try { history.go(-n); } catch (e) { skip -= 1; }
    render();
    return true;
  }
  function has(id) { return stack.some(x => x.id === id); }
  function goBack() {
    if (stack.length) { history.back(); return; }
    if (fallback && fallback() !== false) return;
    let same = false;
    try { same = !!document.referrer && new URL(document.referrer).origin === location.origin && new URL(document.referrer).pathname !== location.pathname; } catch (e) {}
    if (same && history.length > 1) history.back(); else location.href = '/';
  }
  addEventListener('popstate', () => {
    if (skip > 0) { skip--; return; }
    const top = stack.pop();
    if (!top) return;
    let stay = false;
    try { stay = top.close() === false; } catch (e) { console.warn(e); }
    if (stay) {   // 창 안의 작은 것만 닫았으면 창은 그대로 두고 기록을 다시 쌓는다
      stack.push(top);
      try { history.pushState(Object.assign({}, history.state || {}, { rbLayer: top.id, rbDepth: stack.length }), '', location.href); } catch (e) {}
    }
    render();
  });
  // .show 클래스로 열리고 닫히는 창을 지켜본다 (닫기 버튼·Esc·바깥 누르기 모두 처리)
  function watch(el, close, opt) {
    if (!el) return;
    const id = (opt && opt.id) || el.id || ('w' + Math.random().toString(36).slice(2));
    let was = el.classList.contains('show');
    new MutationObserver(() => {
      const now = el.classList.contains('show');
      if (now === was) return; was = now;
      if (now) open(id, () => { was = false; (close || (() => el.classList.remove('show')))(); }, opt);
      else closed(id);
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  }
  function mount() {
    const wrap = document.querySelector('.topbar .wrap'); if (!wrap || btn) return;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'tb-back';
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg><span></span>';
    btn.addEventListener('click', goBack);
    wrap.insertBefore(btn, wrap.firstChild);
    const st = document.createElement('style');
    st.textContent = '.tb-back{flex:none;display:inline-flex;align-items:center;gap:4px;height:36px;padding:0 12px 0 8px;margin-right:-6px;border-radius:10px;border:1px solid var(--line-strong,rgba(255,255,255,.16));background:rgba(255,255,255,.04);color:var(--text,#eef2f8);font:inherit;font-size:13px;font-weight:750;cursor:pointer;white-space:nowrap;transition:background .2s,transform .2s}' +
      '.tb-back:hover{background:rgba(255,255,255,.09)}.tb-back:active{transform:scale(.96)}.tb-back svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}' +
      '.tb-back:focus-visible{outline:2px solid var(--gold,#f0c040);outline-offset:2px}' +
      '@media (max-width:420px){.tb-back{padding:0 9px 0 6px;font-size:12.5px}.topbar .brand-name{display:none}}';
    document.head.appendChild(st);
    render();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
  window.RBBack = { open, closed, has, watch, goBack, setFallback(fn) { fallback = fn; }, setLabel(l) { baseLabel = l || null; render(); }, homeLabel: () => tr('home') };
})();
