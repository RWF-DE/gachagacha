// 抽選画面（舵輪）と演出・結果カード（ポスター）。抽選ロジック・DBには一切触れない。
//
// 公開 API（app.js との境界）:
//   const stage = createStage(stageEl, { sound, reducedMotion });
//   stage.wheelScreen({ onBack, heading? }) : HTMLElement   舵輪の画面を作って返す（app.js が #screen-host に入れる。heading は表彰用の見出し）
//   stage.onTurn(cb)                              「回した」と判定したとき1回だけ cb（呼ぶ直前に自身を setInteractive(false)）
//   stage.setInteractive(on)                      舵輪の操作可否
//   stage.startSpin()                             保存待ちの間の空転を開始（入力の直後に呼ぶ）
//   stage.abort()                                 保存失敗：空転を止める
//   stage.playReveal(r): Promise                  保存完了「後」に呼ぶ。スタッフのボタンが出る瞬間に resolve
//                                                 （#stage.playing は外さない。レイヤーを演出の間ずっと保つため。外すのは reset() だけ）
//   stage.showResultStatic(r)                     復旧用：演出なしで結果を表示
//   stage.resultActionsEl                         結果カード内の操作スロット（スタッフOKボタンを入れる）
//   stage.reset(): Promise                        結果を閉じて待機の紙へ
//   stage.setDay(text)                            ヘッダの開催日表示（飾り）
//   stage.setMotif(id)                            回すもの（js/motifs.js）の差し替え。#wheel の中身だけを替える（ロゴ・待機画面・抽選画面・結果の飾りが全部追従）。演出中は呼ばない
//   stage.setBrand(brand)                         ガチャ名・イベント名・「お宝」などの文言（config.brand）。結果カードの固定文言と、抽選画面・タイトルカードの文言に使う。演出中は呼ばない
//   stage.setCaptions(c)                          結果カードの固定文言の差し替え（表彰用。award.js）。渡した項目だけ替える。null で既定に戻す。演出中は呼ばない
//   stage.holdPanel(on)                           結果カード下のパネルを隠しておく（true）／出す（false。演出つき）。reset() で解除
//   r = { tier:'sponsor'|'rare'|'sticker', categoryName, prizeName, label, categoryLatin? }
//       categoryLatin = 結果のヘッダ中央とタイトルカードに出る賞の欧文（無ければ系統ごとの SPONSOR AWARD / RARE STICKER / STICKER）
// ?fast=1 / prefers-reduced-motion では 1 秒未満の単純なフェードにする。
//
// WebKit（iPad Safari）向けの約束（docs/DESIGN.md §10）:
//   - 空転は Web Animations API（コンポジタ）で回す。メインスレッドが詰まっても止まらない。rAF では回さない。
//   - 効果音は sound.play(name, delayMs, group) でオーディオクロックに予約する（setTimeout で鳴らさない）。
//   - 演出の間レイヤーを作り直さない（css/poster.css の will-change 一覧）。.playing は reset() まで残す。
import {
  defsHtml, wheelMark, metaHtml, brandMid, splitChars, esc, fitStage, fitHeader, installGrain, drawHalftone, splitPhrases, fontsReady, headingSize,
} from './poster.js';
import { getMotif, resolveMotifId, DEFAULT_MOTIF_ID } from './motifs.js';
import { createPerf } from './perf.js';

// mid = 賞の欧文ラベルが無いとき（r.categoryLatin が空）の系統ごとの既定
const TIERS = {
  sponsor: { mid: 'SPONSOR AWARD', base: { l: 178, p: 150 }, prize: { l: 112, p: 100 }, sound: 'fanfare-sponsor' },
  rare: { mid: 'RARE STICKER', base: { l: 148, p: 140 }, prize: { l: 112, p: 100 }, sound: 'fanfare-rare' },
  sticker: { mid: 'STICKER', base: { l: 158, p: 150 }, prize: { l: 116, p: 104 }, sound: 'fanfare-sticker' },
};
// setBrand が呼ばれる前の既定（index.html と RESULT_HTML の初回表示と同じ文言。app.js が起動時に config の値で上書きする）
const DEFAULT_BRAND = {
  name: 'よーそろがちゃ', nameLatin: 'YOSORO GACHA', eventLabel: '電波祭 2026', eventLatin: 'DENPASAI 2026', prizeWord: 'お宝',
};
// 保存完了を 0ms とした演出の時刻（css/poster.css のタイムラインと揃える）
const TIMELINE = {
  sponsor: { shutter: [400, 700], cv: 1540, r0: 3540, cardOut: 2970, cat: 50, stamp: 1200, staff: 1400 },
  rare: { shutter: [800, 1050], cv: 1700, r0: 1750, cat: 60, stamp: 1300, staff: 1700 },
  sticker: { shutter: [700], cv: 1110, r0: 1150, cat: 60, stamp: 900, staff: 1300 },
};
const STAFF_DUR = 500;
const THRESHOLD_DEG = 180;     // 舵輪を回して発火する累積角度
const DRAG_TOLERANCE_PX = 12;  // これ以上動いたらタップではなくドラッグ扱い
const CIRC = 2 * Math.PI * 352;

const RESULT_HTML = `
<section id="shut" class="layer" aria-hidden="true">
  <div class="g a"><i></i><i></i><i></i><i></i><i></i><i></i></div>
  <div class="g b"><i></i><i></i><i></i><i></i><i></i><i></i></div>
  <div class="sweep"></div>
</section>
<section id="card" class="layer" aria-hidden="true">
  <div class="capline"></div>
  <span class="cap a" style="--k:0"></span>
  <span class="cap b" style="--k:1"></span>
  <div class="big" id="bigcat"></div>
  <span class="cap c" style="--k:3"></span>
</section>
<section id="result" class="layer" data-testid="result-card">
  <div class="bgf"></div>
  <div class="wmw">${wheelMark()}</div>
  <div class="inner-shake">
    ${metaHtml('<span id="m-mid"></span>')}
    <h2 class="cat" id="cat"></h2>
    <div class="ht" id="ht"></div>
    <div class="dno" id="num"><small>DRAW</small><b></b></div>
    <div class="rule"></div>
    <div class="plabel"><b>PRIZE</b><span>お宝 / 景品</span></div>
    <div class="pwin" id="prizewin"><div class="prize" id="prize"></div></div>
    <div class="panel"><div class="pin"><small>SHOW THIS SCREEN TO STAFF</small><p><span>この画面のまま</span><span>スタッフにお見せください</span></p></div></div>
    <div class="stamp" id="stamp"><div class="disc"></div><div class="ringl"></div><span class="s1">抽選番号</span><b class="s2" id="lotno"></b><span class="s3">DENPASAI 2026</span></div>
    <div class="staff" id="staffslot"></div>
  </div>
</section>`;

export function createStage(stageEl, { sound, reducedMotion = false } = {}) {
  const fast = !!reducedMotion;
  let motifId = DEFAULT_MOTIF_ID;   // 今 #wheel に入っているモチーフ（setMotif で替える）
  let motif = getMotif(motifId);
  let brand = { ...DEFAULT_BRAND };
  stageEl.insertAdjacentHTML('afterbegin', defsHtml(motifId));
  stageEl.insertAdjacentHTML('beforeend', RESULT_HTML);
  installGrain(stageEl);
  if (fast) stageEl.classList.add('fast');

  const $ = (sel) => stageEl.querySelector(sel);
  // 効果音。遅延つきの予約 sound.play(name, delayMs, group) はオーディオクロックに載るので、メインスレッドが詰まってもずれない。
  // group は sound.cancelScheduled(group) でまとめて取り消す（'spin' = 空転の刻み音 / 'reveal' = 演出の音）。
  // cancelScheduled を持たない旧い sound.js では、同じ契約を setTimeout で代用する。
  const hasClock = typeof sound?.cancelScheduled === 'function';
  const soundTimers = new Map();
  const snd = (name, delay = 0, group = 'default') => {
    try {
      if (!delay || hasClock) { sound?.play(name, delay, group); return; }
      let set = soundTimers.get(group);
      if (!set) soundTimers.set(group, (set = new Set()));
      const id = setTimeout(() => { set.delete(id); try { sound?.play(name); } catch { /* 音の失敗で進行を止めない */ } }, delay);
      set.add(id);
    } catch { /* 音の失敗で進行を止めない */ }
  };
  const cancelSnd = (group) => {
    try { sound?.cancelScheduled?.(group); } catch { /* noop */ }
    const set = soundTimers.get(group);
    if (set) { set.forEach(clearTimeout); set.clear(); }
  };
  const perf = createPerf();   // ?perf=1 のときだけ（実機のカクつき確認用）
  const catEl = $('#cat'); const prizeEl = $('#prize'); const prizeWinEl = $('#prizewin'); const ruleEl = $('#result .rule'); const plabelEl = $('#result .plabel');
  const numEl = $('#num'); const htEl = $('#ht'); const staffEl = $('#staffslot'); const bigEl = $('#bigcat'); const cardEl = $('#card'); const resultEl = $('#result');

  let geo = fitStage(stageEl);
  stageEl.addEventListener('scroll', () => { stageEl.scrollLeft = 0; stageEl.scrollTop = 0; });
  let cur = null;          // 表示中の結果（レイアウト再計算用）
  let timers = [];
  let interactive = false;
  let turnCb = null;
  let wheel = null;        // 現在の舵輪画面の状態
  let spin = null;
  let warmTimer = 0;

  // 次の描画が済むまで待つ（rAF の中ではまだ描画前なので、rAF の後にタイマーを1つ挟む。rAF が止まっている環境でも進むよう保険付き）
  const nextFrame = () => new Promise((res) => {
    let d = false; const f = () => { if (!d) { d = true; res(); } };
    requestAnimationFrame(() => setTimeout(f, 0)); setTimeout(f, 100);
  });
  const later = (ms, fn) => { timers.push(setTimeout(fn, ms)); };
  const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };

  // ---------- 拡縮 ----------
  // 画面の大きさが変わっていなければ fitStage は同じ geo を返す（何も書かない）。その場合は測り直しもしない。
  const relayout = () => { const g = fitStage(stageEl); if (g !== geo) { geo = g; if (cur) layoutResult(); } };
  addEventListener('resize', relayout);
  addEventListener('orientationchange', () => setTimeout(relayout, 120));

  // ---------- 舵輪画面 ----------
  function ticksSvg() {
    let s = '';
    for (let i = 0; i < 72; i++) {
      const a = (i * 5 * Math.PI) / 180;
      const major = i % 9 === 0;
      const r1 = 322; const r2 = major ? 350 : 336;
      s += `<line x1="${(Math.sin(a) * r1).toFixed(1)}" y1="${(-Math.cos(a) * r1).toFixed(1)}" x2="${(Math.sin(a) * r2).toFixed(1)}" y2="${(-Math.cos(a) * r2).toFixed(1)}" stroke-width="${major ? 5 : 3}"/>`;
    }
    return s;
  }

  // heading（省略可）は表彰（award.js）用の見出し：{ em, after, line2, sub, button, step: [札, 文字], size: [横, 縦] }。sub は「/」で文節に分ける。
  // 1行目は「em（強調）+ after」、2行目は line2（空なら1行）。省略したときは来場者向けの既定の文言。
  function wheelScreen({ onBack, heading } = {}) {
    const el = document.createElement('section');
    el.className = 'scr scr-wheel';
    el.setAttribute('data-testid', 'screen-wheel');
    // 文言は回すものの呼び名（舵輪・ガチャ・ルーレット…）と景品の呼び方（お宝・景品…）から作る（docs/CUSTOMIZE.md §6）。
    // 色はダイヤルの目盛り・弧・針も含めて CSS（css/poster.css .dial）で決める。
    const noun = esc(motif.noun);
    const hd = heading || null;
    const stepHtml = hd?.step ? `<b>${esc(hd.step[0])}</b> ${esc(hd.step[1])}` : `<b>DRAW</b> ${esc(motif.stepLatin)}`;
    const h2Html = hd   // line2 が空なら1行だけ
      ? `<span class="ph"><em>${esc(hd.em ?? '')}</em>${esc(hd.after ?? '')}</span>${hd.line2 ? `<br><span class="ph">${esc(hd.line2)}</span>` : ''}`
      : `<span class="ph">${noun}を回して、</span><br><span class="ph"><em>${esc(brand.prizeWord)}</em>を引こう！</span>`;
    const subHtml = hd   // heading.sub は「/」で文節に分ける（文節の途中では折り返さない）
      ? String(hd.sub || '').split('/').filter(Boolean).map((p) => `<span class="ph">${esc(p)}</span>`).join('')
      : `<span class="ph">${noun}をぐるっと回すか、</span><q>タップでまわす</q><span class="ph">を押して</span><span class="ph">ください。</span>`;
    const goLabel = esc(hd?.button || 'タップでまわす');
    el.innerHTML = `${metaHtml(esc(brandMid(brand)))}
      <div class="step">${stepHtml}</div>
      <h2>${h2Html}</h2>
      <p class="sub">${subHtml}</p>
      <button type="button" class="go" data-testid="spin-button"><span class="wipe"></span><span>${goLabel}</span><svg aria-hidden="true"><use href="#rot"/></svg></button>
      <div class="readout"><b data-deg>0</b>° / ${THRESHOLD_DEG}°</div>
      <div class="dial">
        <svg viewBox="-360 -360 720 720" aria-hidden="true">
          <g class="ticks">${ticksSvg()}</g>
          <circle class="arc" r="352" fill="none" stroke-width="8" transform="rotate(-90)" stroke-dashoffset="${CIRC.toFixed(1)}"/>
          <path class="ptr" d="M0 -318 l-17 -38 h34z"/>
        </svg>
        <div class="wheelwrap" data-testid="wheel" tabindex="0" role="button" aria-label="${noun}（タップするか、ぐるっと回します）">${wheelMark(`style="transform:rotate(${motif.angle}deg)"`)}</div>
      </div>
      <button type="button" class="pbtn back" data-testid="back"><span>← 戻る</span></button>`;
    // 見出しは左の列（ダイヤルの左）に収める。長い呼び名のときだけ字を小さくする（収まるなら CSS の 60px / 54px のまま）
    // heading.size = [横置き, 縦置き] の字の大きさ（px）。省略時は CSS と同じ 60 / 54
    const hLines = hd ? [`${hd.em ?? ''}${hd.after ?? ''}`, String(hd.line2 ?? '')].filter(Boolean) : [`${motif.noun}を回して、`, `${brand.prizeWord}を引こう！`];
    const hl = headingSize(hLines, { base: hd?.size?.[0] ?? 60, min: 40, maxW: 416, ls: -0.015 });
    const hp = headingSize(hLines, { base: hd?.size?.[1] ?? 54, min: 40, maxW: 740, ls: -0.015 });
    if (hl !== 60) el.style.setProperty('--h2-l', `${hl}px`);
    if (hp !== 54) el.style.setProperty('--h2-p', `${hp}px`);

    const wrap = el.querySelector('.wheelwrap');
    const svg = wrap.querySelector('.wm');
    const arc = el.querySelector('.arc');
    const deg = el.querySelector('[data-deg]');
    const w = { el, angle: motif.angle, net: 0, fired: false, svg, arc, deg };
    wheel = w;

    const render = () => {
      svg.style.transform = `rotate(${w.angle}deg)`;
      const p = Math.min(1, Math.abs(w.net) / THRESHOLD_DEG);
      arc.style.strokeDashoffset = (CIRC * (1 - p)).toFixed(1);
      deg.textContent = String(Math.round(p * THRESHOLD_DEG));
    };
    w.render = render;
    render();

    const centerAngle = (e) => {
      const r = wrap.getBoundingClientRect();
      return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI;
    };
    let drag = null;
    let tickAcc = 0;
    wrap.addEventListener('pointerdown', (e) => {
      if (!interactive || w.fired) return;
      try { wrap.setPointerCapture(e.pointerId); } catch { /* noop */ }
      drag = { a: centerAngle(e), x: e.clientX, y: e.clientY, t: performance.now(), v: 0 };
      w.moved = false;
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!drag || !interactive || w.fired) return;
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > DRAG_TOLERANCE_PX) w.moved = true;
      const a = centerAngle(e);
      let d = a - drag.a;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      drag.a = a;
      const now = performance.now();
      const dt = Math.max(8, now - drag.t) / 1000;
      drag.t = now;
      drag.v = drag.v * 0.6 + (d / dt) * 0.4;
      w.angle += d;
      w.net += d;
      tickAcc += Math.abs(d);
      while (tickAcc >= 30) { tickAcc -= 30; snd('tick'); }
      render();
      if (Math.abs(w.net) >= THRESHOLD_DEG) { w.v = drag.v; drag = null; fire(); }
    });
    const end = () => { drag = null; };
    wrap.addEventListener('pointerup', end);
    wrap.addEventListener('pointercancel', end);
    // タップ（ドラッグしていないときの click。プログラムからの click も受ける）
    wrap.addEventListener('click', () => { if (!w.moved) { snd('tap'); fire(); } });
    wrap.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); snd('tap'); fire(); } });
    el.querySelector('.go').addEventListener('click', () => { snd('tap'); fire(); });
    el.querySelector('.back').addEventListener('click', () => onBack?.());
    // Enter / Space（フォーカスがどこにも無いとき）
    const onKey = (e) => {
      if (!el.isConnected) { document.removeEventListener('keydown', onKey); return; }
      if ((e.key === 'Enter' || e.key === ' ') && (e.target === document.body || e.target === document.documentElement)) {
        e.preventDefault(); snd('tap'); fire();
      }
    };
    document.addEventListener('keydown', onKey);
    applyInteractive();
    scheduleWarm();
    return el;
  }

  // ---------- 先に作っておく（演出の頭で引っかからないように） ----------
  // 舵輪の画面が出ている間（来場者が回すまでの時間）に、結果面の DOM とレイアウトを先に作っておく（見えない：visibility:hidden）。
  // 演出の頭では文字を差し替えるだけで済む。結果の中身（賞の名称など）は保存が終わるまで分からないので仮の文字。
  function scheduleWarm() {
    if (fast || stageEl.classList.contains('warm')) return;
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      if (cur || stageEl.classList.contains('warm') || stageEl.dataset.screen !== 'idle') return;
      catEl.innerHTML = splitChars('賞の名称');
      prizeEl.textContent = '景品の名称';
      bigEl.innerHTML = `<span class="ln">${splitChars('賞の名称')}</span>`;
      stageEl.classList.add('warm');
      void stageEl.offsetWidth;   // レイアウトまで済ませる
      paintHalftone(geo.portrait ? geo.W - 80 : 236, geo.portrait ? 56 : 168);   // 協賛特別賞の飾りも先に描いておく（枠の大きさが同じなら使い回される）
    }, 700);
  }

  function fire() {
    if (!wheel || !interactive || wheel.fired) return;
    wheel.fired = true;
    setInteractive(false);
    turnCb?.();
  }

  function applyInteractive() {
    if (!wheel) return;
    wheel.el.classList.toggle('off', !interactive);
    const go = wheel.el.querySelector('.go');
    if (go) go.disabled = !interactive;
  }
  function setInteractive(on) { interactive = !!on; applyInteractive(); }

  // ---------- 空転（保存待ち〜シャッターが覆うまで） ----------
  // 回転は Web Animations API（コンポジタ駆動）。演出の頭はメインスレッドが重い（結果の組み立て・スタイル再計算・描画）ので、
  // rAF で回していると舵輪がちょうど引き始めに固まって見える。コンポジタに任せればメインスレッドが詰まっても止まらない。
  // 速度は「現在の角速度（上限 500°/s）から 2000°/s² で加速 → 900°/s で一定」。加速区間は等加速度なので
  // 角度が時間の2乗になる＝ cubic-bezier(1/3, a/3, 2/3, (1+a)/3) で厳密に表せる（a = w0·ta / θ1）。巡航区間は線形。
  // 刻み音（45° ごと）は同じ速度の式から交差時刻を逆算し、先にオーディオクロックへ予約する。
  const SPIN_V = 900;              // 巡航速度 °/s
  const SPIN_ACC = 2000;           // 加速 °/s²
  const SPIN_CRUISE_MS = 120000;   // 巡航区間の長さ（保存がこれより長引くことはない。超えたらそこで止まる）
  const SPIN_TICK_DEG = 45;        // 刻み音の間隔（°）
  const SPIN_TICK_AHEAD_MS = 3000; // 刻み音を先に予約しておく長さ（保存が長引いたら継ぎ足す）

  // 空転の速度の式（向きなし）。w0: 初速 °/s, ta: 加速に要する時間 s, th1: 加速区間で回る角度 °
  function spinProfile(w0) {
    const ta = (SPIN_V - w0) / SPIN_ACC;
    return { w0, ta, th1: w0 * ta + (SPIN_ACC * ta * ta) / 2 };
  }
  const spinDeg = (P, t) => (t <= P.ta ? P.w0 * t + (SPIN_ACC * t * t) / 2 : P.th1 + SPIN_V * (t - P.ta));   // 時刻 t(s) までに回った角度
  const spinAt = (P, deg) => (deg <= P.th1 ? (Math.sqrt(P.w0 * P.w0 + 2 * SPIN_ACC * deg) - P.w0) / SPIN_ACC : P.ta + (deg - P.th1) / SPIN_V);   // 角度 deg に達する時刻 (s)

  function startSpin() {
    stopSpin();
    if (!wheel) return;
    perf?.start('draw');
    const w = wheel;
    const dir = (w.v ?? 1) < 0 ? -1 : 1;
    w.net = dir * THRESHOLD_DEG;
    w.render();
    snd('spin');
    const P = spinProfile(Math.min(500, Math.abs(w.v || 0)));
    const s = { w, dir, P, a0: w.angle, t0: performance.now(), dur: P.ta * 1000 + SPIN_CRUISE_MS, anim: null, ticked: 0, topUp: 0 };
    spin = s;
    try {
      const a = P.w0 / (P.w0 + (SPIN_ACC * P.ta) / 2);   // 加速区間の角度 = θ1·(a·u + (1−a)·u²), u = 区間内の進み具合 0..1
      const rot = (deg) => `rotate(${(s.a0 + dir * deg).toFixed(3)}deg)`;
      s.anim = w.svg.animate([
        { offset: 0, transform: rot(0), easing: `cubic-bezier(0.33333, ${(a / 3).toFixed(5)}, 0.66667, ${((1 + a) / 3).toFixed(5)})` },
        { offset: (P.ta * 1000) / s.dur, transform: rot(P.th1), easing: 'linear' },
        { offset: 1, transform: rot(P.th1 + (SPIN_V * SPIN_CRUISE_MS) / 1000) },
      ], { duration: s.dur, fill: 'forwards', easing: 'linear' });
      s.anim.id = 'spin';
    } catch { s.anim = null; /* WAAPI が使えない環境では回らないだけ（演出は進む） */ }
    // 刻み音の予約（60 個ほどの音源づくり）は次のタスクへ回す。app.js はこの直後に db.draw を始めるので、その開始を遅らせない
    s.topUp = setTimeout(() => scheduleSpinTicks(0), 0);
  }
  // 刻み音を [fromMs, fromMs + SPIN_TICK_AHEAD_MS) の範囲で予約する（時刻は空転の開始から）。保存が長引いたときは継ぎ足す。
  function scheduleSpinTicks(fromMs) {
    const s = spin;
    if (!s) return;
    const toMs = fromMs + SPIN_TICK_AHEAD_MS;
    const elapsed = performance.now() - s.t0;
    for (let n = 0; n < 400; n++) {   // 念のための上限（通常は 3 秒で 60 個ほど）
      const at = spinAt(s.P, (s.ticked + 1) * SPIN_TICK_DEG) * 1000;
      if (!(at < toMs)) break;
      snd('tick', Math.max(0, Math.round(at - elapsed)), 'spin');
      s.ticked++;
    }
    s.topUp = setTimeout(() => scheduleSpinTicks(toMs), SPIN_TICK_AHEAD_MS - 500);
  }
  function stopSpin() {
    const s = spin;
    spin = null;
    if (!s) return;
    clearTimeout(s.topUp);
    cancelSnd('spin');
    if (!s.anim) return;
    try {
      // 止めた位置で固定する（cancel() だけだと空転を始めた角度へ戻ってしまう。abort では舵輪が見えている）
      const t = Math.min(Number(s.anim.currentTime) || 0, s.dur) / 1000;
      s.w.angle = (s.a0 + s.dir * spinDeg(s.P, t)) % 360;
      s.w.svg.style.transform = `rotate(${s.w.angle}deg)`;
      s.anim.cancel();
    } catch { /* noop */ }
  }
  function abort() {
    clearTimers();
    stopSpin();
    cancelSnd('reveal');
    perf?.cancel();
    if (wheel) { wheel.fired = false; wheel.net = 0; wheel.render?.(); }
  }

  // ---------- 結果の組み立て ----------
  // r.prizeList（省略可）は表彰で何チームかをまとめて出すときの名前の並び：[{ text, note? }]（文字列でもよい）。2つ以上のときだけ使う
  function norm(r) {
    const tier = TIERS[r.tier] ? r.tier : 'sticker';
    const list = Array.isArray(r.prizeList) && r.prizeList.length > 1
      ? r.prizeList.map((x) => (typeof x === 'string' ? { text: x, note: '' } : { text: String(x?.text ?? ''), note: String(x?.note ?? '') }))
      : null;
    return {
      tier, categoryName: String(r.categoryName ?? ''), prizeName: String(r.prizeName ?? ''), label: String(r.label ?? ''),
      categoryLatin: String(r.categoryLatin ?? '').trim(), prizeList: list,
    };
  }

  function buildResult(r) {
    const T = TIERS[r.tier];
    stageEl.classList.remove('t-sponsor', 't-rare', 't-sticker');
    stageEl.classList.add(`t-${r.tier}`);
    $('#m-mid').textContent = r.categoryLatin || T.mid;
    const chars = [...r.categoryName];
    catEl.innerHTML = splitChars(r.categoryName);
    catEl.style.setProperty('--kd', `${Math.max(14, Math.min(70, Math.floor(420 / Math.max(1, chars.length - 1))))}ms`);
    prizeEl.textContent = r.prizeName;
    $('#lotno').textContent = r.label;
    numEl.querySelector('b').textContent = r.label.includes('-') ? r.label.split('-').pop() : r.label;
    htEl.replaceChildren();
    if (r.tier === 'sponsor') buildCard(r);
  }

  // タイトルカードの行分け：文節の切れ目を優先（1文節が長すぎるときだけ文字で割る）
  function splitLines(name, lines) {
    const n = [...name].length;
    if (lines <= 1) return [name];
    const target = lines === 2 ? Math.floor(n / 2) : Math.ceil(n / 3);
    const pieces = [];
    for (const ph of splitPhrases(name)) {
      if ([...ph].length > target * 1.3) pieces.push(...[...ph]); else pieces.push(ph);
    }
    const out = [];
    let cur = '';
    for (const pc of pieces) {
      if (cur && [...cur].length + [...pc].length > target && out.length < lines - 1) { out.push(cur); cur = ''; }
      cur += pc;
    }
    if (cur) out.push(cur);
    return out;
  }

  function buildCard(r) {
    const chars = [...r.categoryName];
    const n = chars.length;
    const lines = n <= 3 ? 1 : n <= 8 ? 2 : 3;
    const parts = splitLines(r.categoryName, lines);
    let k = 0;
    bigEl.innerHTML = parts.map((p) => { const h = `<span class="ln">${splitChars(p, k)}</span>`; k += [...p].length; return h; }).join('');
    cardEl.style.setProperty('--kd', `${Math.max(14, Math.min(80, Math.floor(400 / Math.max(1, n - 1))))}ms`);
    // 賞の欧文・イベントの小見出し・ガチャ名は設定から（docs/CUSTOMIZE.md §7.2）。.cap は CSS で大文字表示
    const latin = r.categoryLatin || TIERS.sponsor.mid;
    cardEl.querySelector('.cap.a').textContent = latin;
    cardEl.querySelector('.cap.b').textContent = brand.eventLabel ? `${brand.eventLabel} / ${r.label}` : r.label;
    cardEl.querySelector('.cap.c').textContent = `${brand.nameLatin || brand.name} — ${latin}`;
    cardEl.dataset.lines = String(parts.length);
  }

  function fitWidth(el, base, maxW, min = 24) {
    el.style.fontSize = `${base}px`;
    const w = el.offsetWidth;
    if (w > maxW && w > 0) el.style.fontSize = `${Math.max(min, Math.floor((base * maxW) / w))}px`;
    return parseFloat(el.style.fontSize);
  }

  function fitPrize(text, base, maxW, maxH, minOne) {
    prizeEl.classList.remove('multi', 'anywhere', 'list');
    prizeEl.style.removeProperty('--cols');
    prizeEl.style.width = '';
    prizeEl.textContent = text;
    prizeEl.style.fontSize = `${base}px`;
    const w = prizeEl.offsetWidth;
    const one = w > maxW ? Math.floor((base * maxW) / w) : base;
    if (one >= minOne || text.length < 2) { prizeEl.style.fontSize = `${Math.max(24, one)}px`; return; }
    // 1行では小さくなりすぎる → 文節の切れ目でだけ折り返す（最後の手段）
    prizeEl.classList.add('multi');
    prizeEl.style.width = `${maxW}px`;
    prizeEl.innerHTML = splitPhrases(text).map((p) => `<span class="pp">${esc(p)}</span>`).join('');
    const fits = () => prizeEl.scrollWidth <= maxW + 1 && prizeEl.offsetHeight <= maxH;
    let s = Math.min(base, 96);
    for (; s >= 36; s -= 2) { prizeEl.style.fontSize = `${s}px`; if (fits()) break; }
    if (!fits()) {
      // 1文節が長すぎる場合だけ文字単位で折り返す
      prizeEl.classList.add('anywhere');
      for (s = Math.min(base, 72); s >= 28; s -= 2) { prizeEl.style.fontSize = `${s}px`; if (fits()) break; }
    }
  }

  // 名前を何行かに並べる（表彰のまとめた発表）。1列と2列のうち、字が大きくなるほうにする。1つの名前は折り返さない
  const LIST_GAP = 36;   // 列の間（css/poster.css の .prize.list と同じ）
  const LIST_LH = 1.12;  // 行の高さ（同上）
  function fitPrizeList(items, base, maxW, maxH) {
    prizeEl.classList.remove('multi', 'anywhere');
    prizeEl.classList.add('list');
    prizeEl.style.width = `${maxW}px`;
    prizeEl.replaceChildren(...items.map(({ text, note }) => {
      const li = document.createElement('span');
      li.className = 'li';
      if (note) { const n = document.createElement('small'); n.textContent = note; li.append(n); }
      li.append(document.createTextNode(text));
      return li;
    }));
    prizeEl.style.fontSize = `${base}px`;
    const widest = Math.max(1, ...[...prizeEl.children].map((c) => c.offsetWidth));   // .li は文字の幅（width: max-content）
    let best = { cols: 1, fs: 0 };
    for (const cols of [1, 2]) {
      if (cols > items.length) break;
      const rows = Math.ceil(items.length / cols);
      const colW = (maxW - (cols - 1) * LIST_GAP) / cols;
      const fs = Math.floor(base * Math.min(1, colW / widest, maxH / (rows * base * LIST_LH)));
      if (fs > best.fs) best = { cols, fs };
    }
    prizeEl.style.setProperty('--cols', String(best.cols));
    prizeEl.style.fontSize = `${Math.max(20, best.fs)}px`;
  }

  // タイトルカードの文字：幅と高さに収まる最大サイズ（賞の名称はスタッフが編集できるので固定値にしない）
  function fitCard() {
    const { W, H } = geo;
    const lines = Number(cardEl.dataset.lines) || 1;
    const base = lines === 1 ? 400 : 338;
    bigEl.style.fontSize = `${base}px`;
    const w = bigEl.offsetWidth;
    if (!w) return;
    const byW = (W - 24 - 36) / w;
    const byH = (H - 54 - 76) / (lines * 0.88 * base);
    bigEl.style.fontSize = `${Math.max(24, Math.floor(base * Math.min(1, byW, byH)))}px`;
  }

  function layoutResult() {
    if (!cur) return;
    fitHeader(stageEl, resultEl);   // 長い名前のときだけ、ロゴ・賞の欧文・開催日が重ならないよう調整する（収まるなら何もしない）
    const { W, H, portrait: P } = geo;
    if (cur.tier === 'sponsor') fitCard();
    const T = TIERS[cur.tier];
    const k = P ? 'p' : 'l';
    // 賞の名称
    const catMax = P ? W - 80 : cur.tier === 'sponsor' ? W - 80 - 236 - 24 : cur.tier === 'sticker' ? W - 80 - 280 : W - 80;
    const cs = fitWidth(catEl, T.base[k], catMax, 16);   // 賞の名前は最長 40 字：1行のまま縦置き（幅 740px）に収めるには 18px まで縮める（下限 24px だと右にはみ出す）
    const catTop = P ? 150 : 76;
    const ruleTop = Math.round(catTop + cs + 18);
    const prizeTop = ruleTop + 58;
    const panelTop = H - (P ? 150 + 200 : 130 + 210);
    // 景品名（1行に収める。収まらなければ縮め、それでも小さすぎれば文節で折り返す）
    prizeWinEl.style.top = `${prizeTop}px`;
    if (cur.prizeList) fitPrizeList(cur.prizeList, T.prize[k], W - 80, Math.max(90, panelTop - prizeTop - 24));
    else fitPrize(cur.prizeName, T.prize[k], W - 80, Math.max(90, panelTop - prizeTop - 24), P ? 58 : 66);
    // 縦置きは余白が大きいので、見出し〜景品名のかたまりを上下の余白の中ほどに寄せる
    let dy = 0;
    if (P) {
      const blockH = prizeTop + prizeEl.offsetHeight - 74;
      dy = Math.max(0, Math.round((panelTop - 74 - 24 - blockH) * 0.42));
    }
    catEl.style.top = `${catTop + dy}px`;
    ruleEl.style.top = `${ruleTop + dy}px`;
    plabelEl.style.top = `${ruleTop + 28 + dy}px`;
    prizeWinEl.style.top = `${prizeTop + dy}px`;
    if (!P) {
      numEl.style.top = `${ruleTop - 122}px`;
      htEl.style.height = `${Math.max(60, Math.min(168, ruleTop - 12 - 78))}px`;
    } else {
      numEl.style.top = `${74 + dy}px`;
      htEl.style.top = `${74 + dy}px`;
      htEl.style.height = '';
    }
    if (cur.tier === 'sponsor') paintHalftone(P ? W - 80 : 236, P ? 56 : Math.max(60, Math.min(168, ruleTop - 12 - 78)));
    if (panelCustom) fitPanel();
  }

  // ハーフトーンは枠の大きさ・インクの色ごとに1回だけ canvas に描いて使い回す（描き直さない・演出中に再ラスタライズしない）。
  // 点の色は --htink（表彰ページが差し色にする）、なければ配色の --ink（描くときに読む。配色が変わっても色がキーに入っているので古い絵を使わない）
  const htCache = new Map();
  function paintHalftone(bw, bh) {
    const scale = Math.min(3, (window.devicePixelRatio || 1) * (geo.s || 1));
    const cs = getComputedStyle(stageEl);
    const ink = cs.getPropertyValue('--htink').trim() || cs.getPropertyValue('--ink').trim() || '#0A0E33';
    const key = `${Math.round(bw)}x${Math.round(bh)}@${scale.toFixed(2)}|${ink}`;
    let c = htCache.get(key);
    if (!c) {
      c = document.createElement('canvas');
      drawHalftone(c, bw, bh, scale, ink);
      if (htCache.size > 6) htCache.clear();
      htCache.set(key, c);
    }
    if (htEl.firstChild !== c) htEl.replaceChildren(c);
  }

  // ---------- 演出 ----------
  async function playReveal(raw) {
    clearTimers();
    cancelSnd('reveal');
    const r = norm(raw);
    const TL = TIMELINE[r.tier];
    stageEl.classList.remove('playing', 'leaving');
    cur = r;
    // 保存完了の瞬間に重い仕事（DOM の組み立て→スタイル→レイアウト→測定）を1フレームに固めると、空転中の舵輪が止まって見える。
    // 1) 結果面を作る（まだ見せない）→ 1フレーム挟んでスタイル/レイアウトを済ませる → 2) 測定して見せる＋演出開始、の2段にする。
    // （空転はコンポジタで回っているので、ここでメインスレッドが重くても止まらない）
    if (fast) stageEl.dataset.screen = 'seq'; else stageEl.classList.add('warm');
    buildResult(r);
    await Promise.all([fontsReady(1000), fast ? null : nextFrame()]);
    geo = fitStage(stageEl);   // 画面の大きさが同じなら何も書かない
    layoutResult();
    stageEl.dataset.screen = 'seq';
    void stageEl.offsetWidth;
    stageEl.classList.add('playing');

    let finish;
    const done = new Promise((res) => { finish = res; });
    if (fast) {
      later(40, stopSpin);
      later(480, finish);
    } else {
      // 効果音は .playing を付けたこの瞬間に、全部まとめてオーディオクロックへ予約する（時刻は演出の 0ms から）。
      // setTimeout で鳴らすとメインスレッドの遅れ（スタイル再計算・描画）の分だけ画とずれる。
      TL.shutter.forEach((t) => snd('wipe', t, 'reveal'));
      if (r.tier === 'sponsor') {
        snd('slam', TL.cv + 120, 'reveal');
        snd('slam', TL.cv + 120 + 3 * 80, 'reveal');
        snd('wipe', TL.cardOut, 'reveal');
      }
      snd(TIERS[r.tier].sound, TL.r0 + TL.cat, 'reveal');
      snd('slam', TL.r0 + TL.stamp + 150, 'reveal');
      later(TL.cv + 30, stopSpin);
      const onEnd = (e) => { if (e.target === staffEl && e.animationName === 'tick') finish(); };
      staffEl.addEventListener('animationend', onEnd);
      later(TL.r0 + TL.staff + STAFF_DUR + 500, finish);
      done.then(() => staffEl.removeEventListener('animationend', onEnd));
    }
    await done;
    clearTimers();
    stopSpin();
    perf?.stop(r.tier);
    // スタッフのボタンが出る。ここで #stage.playing を外さない：外すと動かしていたレイヤー（will-change）が一斉に消えて、
    // 巨大な文字ごと再描画になる。.playing の最終状態（アニメーションの終端値）は静止表示と同じ見た目なので、reset() まで残す。
    stageEl.dataset.screen = 'result';
  }

  function showResultStatic(raw) {
    clearTimers();
    stopSpin();
    cancelSnd('reveal');
    const r = norm(raw);
    cur = r;
    stageEl.classList.remove('playing', 'leaving');
    stageEl.dataset.screen = 'result';
    buildResult(r);
    layoutResult();
    fontsReady(1500).then(() => { if (cur === r) { geo = fitStage(stageEl); layoutResult(); } });
  }

  async function reset() {
    clearTimers();
    stopSpin();
    cancelSnd('reveal');
    if (cur && !fast) {
      stageEl.classList.add('leaving');
      await new Promise((res) => setTimeout(res, 330));
    }
    stageEl.classList.remove('playing', 'leaving', 't-sponsor', 't-rare', 't-sticker', 'panel-held', 'panel-in');
    stageEl.dataset.screen = 'idle';
    cur = null;
    staffEl.replaceChildren();
  }

  // ---------- 回すもの・文言（演出中は呼ばない。app.js の applyLook が refresh() からだけ呼ぶ） ----------
  const prizeLabelEl = $('#result .plabel span');
  const stampFootEl = $('#result .stamp .s3');
  const BRAND_KEYS = ['name', 'nameLatin', 'eventLabel', 'eventLatin', 'prizeWord'];

  /**
   * 回すものを替える。<symbol id="wheel"> の中身だけを入れ替える：ロゴ・待機画面の大きなマーク・抽選画面の回すもの・結果画面の飾りは
   * すべて <use href="#wheel"> なので 1か所で全部変わる。抽選画面の文言と最初の向き（angle）は次に作る wheelScreen から変わる。
   */
  function setMotif(id) {
    const next = resolveMotifId(id);
    if (next === motifId) return;
    const sym = stageEl.querySelector('symbol#wheel');
    if (!sym) return;
    motifId = next;
    motif = getMotif(next);
    sym.innerHTML = motif.svg;
    // 参照している <use> に取り直させる（参照先の中身の変更が <use> に反映されない実装への念のため。同じ値の再設定は変更と見なされないことがあるので、いったん外す）
    for (const u of stageEl.querySelectorAll('use[href="#wheel"]')) { u.removeAttribute('href'); u.setAttribute('href', '#wheel'); }
  }

  /** 文言を替える。結果カードの固定文言（PRIZE ラベル・スタンプの下）はすぐ、抽選画面・タイトルカードの文言は次に作るときから変わる */
  function setBrand(b) {
    const next = { ...DEFAULT_BRAND };
    for (const k of BRAND_KEYS) if (typeof b?.[k] === 'string') next[k] = b[k];
    brand = next;
    prizeLabelEl.textContent = captions.prizeLabel ?? (brand.prizeWord && brand.prizeWord !== '景品' ? `${brand.prizeWord} / 景品` : '景品');
    stampFootEl.textContent = brand.eventLatin;
    stampFootEl.hidden = !brand.eventLatin;
    // 長い欧文は円の中に収まるよう小さくする（13px の等幅＋字間 .14em で 1字およそ 9.6px）。使える幅は、いちばん小さい円（通常の系統：直径 230px）の
    // この位置で 140px まで（250px の円でも収まる。160px だと、通常の系統では 15字以上の欧文の両端がリングに掛かる）。今の DENPASAI 2026（13字）は 13px のまま
    const fs = Math.max(8, Math.min(13, Math.floor(140 / ([...brand.eventLatin].length * 0.74))));
    stampFootEl.style.fontSize = fs < 13 ? `${fs}px` : '';
  }

  // ---------- 結果カードの固定文言とパネル（表彰用。award.js から。来場者向けの app.js は呼ばない） ----------
  // prizeLabel が null のときは setBrand の文言（「お宝 / 景品」）を使う。panelLines は1行ずつ（折り返さない。長ければ字を小さくする）
  const CAPTIONS = {
    prizeTag: 'PRIZE', prizeLabel: null, numTag: 'DRAW', stampLabel: '抽選番号',
    panelTag: 'SHOW THIS SCREEN TO STAFF', panelLines: ['この画面のまま', 'スタッフにお見せください'],
  };
  let captions = { ...CAPTIONS };
  let panelCustom = false;   // パネルの文字を替えたときだけ、収まりを測る（来場者向けの演出の頭で余計な測定をしない）
  const prizeTagEl = $('#result .plabel b');
  const numTagEl = $('#num small');
  const stampLabelEl = $('#result .stamp .s1');
  const panelTagEl = $('#result .panel small');
  const panelTextEl = $('#result .panel p');

  /** 渡した項目だけ替える（null を渡すと全部を既定に戻す）。演出中は呼ばない */
  function setCaptions(c) {
    captions = c === null ? { ...CAPTIONS } : { ...captions };
    for (const k of Object.keys(CAPTIONS)) if (c && c[k] !== undefined) captions[k] = c[k];
    prizeTagEl.textContent = captions.prizeTag;
    if (captions.prizeLabel != null) prizeLabelEl.textContent = captions.prizeLabel; else setBrand(brand);
    numTagEl.textContent = captions.numTag;
    stampLabelEl.textContent = captions.stampLabel;
    panelTagEl.textContent = captions.panelTag;
    const lines = (Array.isArray(captions.panelLines) ? captions.panelLines : [captions.panelLines]).map((t) => String(t ?? ''));
    panelTextEl.replaceChildren(...lines.map((t) => { const s = document.createElement('span'); s.textContent = t; return s; }));
    panelTextEl.style.fontSize = '';
    panelCustom = c !== null;
    if (cur && panelCustom) fitPanel();
  }

  // パネルの文字を枠に収める：いちばん長い行と行数から、字の大きさを決める（既定の 42px / 縦置き 37px より大きくはしない）
  function fitPanel() {
    panelTextEl.style.fontSize = '';
    const pin = panelTextEl.parentElement;
    const cs = getComputedStyle(pin);
    const base = parseFloat(getComputedStyle(panelTextEl).fontSize) || 42;
    const availW = pin.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = pin.clientHeight - parseFloat(cs.paddingBottom) - panelTextEl.offsetTop;
    if (!(availW > 0) || !(availH > 0)) return;
    let widest = 0;
    for (const s of panelTextEl.children) widest = Math.max(widest, s.scrollWidth);
    const n = Math.max(1, panelTextEl.children.length);
    const k = Math.min(1, widest > 0 ? availW / widest : 1, availH / (n * base * 1.25));
    if (k < 1) panelTextEl.style.fontSize = `${Math.max(16, Math.floor(base * k))}px`;
  }

  /** パネルを隠しておく（演出の間も）／出す。表彰で「チーム名 → 賞品」と2段で見せるため */
  function holdPanel(on) {
    if (on) { stageEl.classList.add('panel-held'); stageEl.classList.remove('panel-in'); return; }
    if (!stageEl.classList.contains('panel-held')) return;
    stageEl.classList.remove('panel-held', 'panel-in');
    if (!cur) return;
    if (panelCustom) fitPanel();
    void stageEl.offsetWidth;   // 同じ演出をもう一度かけ直すため
    stageEl.classList.add('panel-in');
  }

  return {
    wheelScreen,
    setMotif,
    setBrand,
    setCaptions,
    holdPanel,
    onTurn(cb) { turnCb = cb; },
    setInteractive,
    startSpin,
    abort,
    playReveal,
    showResultStatic,
    reset,
    resultActionsEl: staffEl,
    setDay(text) { stageEl.style.setProperty('--day', JSON.stringify(text || '')); },
  };
}
