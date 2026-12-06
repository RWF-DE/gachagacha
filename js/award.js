// 表彰（DenpaThon の発表会など）：賞名 → 回す → チーム名 → チーム名と賞品、の順に見せるページ（award.html）。
// くじは引かない。どの賞がどのチームかは準備画面で決めておき、演出だけ js/stage.js（来場者向けの抽選と同じもの）を使う。
// 来場者向けの抽選（app.js・db.js の IndexedDB）には触れない。設定と「何件目まで発表したか」は localStorage に置く
// （発表の途中で再読み込みしても、続きの賞から始められる）。
import { sound } from './sound.js';
import { createStage } from './stage.js';
import { jp } from './screens.js';
import { fitHeader, metaHtml, brandMid, esc } from './poster.js';
import { h, longPress, sleep } from './util.js';
import { openDialog, confirmDialog, toast } from './ui.js';
import { THEMES, applyTheme, resolveTheme } from './theme.js';
import { MOTIFS } from './motifs.js';

const params = new URLSearchParams(location.search);
const FAST = params.get('fast') === '1';
const REDUCED = FAST || (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const STORE_KEY = 'denpathon-award.v1';
const LONG_PRESS_MENU_MS = 1500;   // ロゴの長押しで準備画面へ

// 演出の長さ（stage.js の系統）。長いほうは賞名を全面に出すタイトルカードが付く
const TIERS = [
  { id: 'sponsor', label: '長い（賞名を全面に）' },
  { id: 'rare', label: 'ふつう' },
  { id: 'sticker', label: '短い' },
];
// DenpaThon 2026 発表会の発表順（DenpaThon_発表会のご案内.pdf）
const DEFAULT_TEAMS = ['本気出すのは明日から', 'ホンモノ', 'クワトロピザ', 'thk', 'とらえら', 'ジヒドロゲンモノオキシド', '別班', '青春コンパイルエラー', '電波祭執行部'];

// withPrev: 上の行と一緒に、1回の回転でまとめて発表する（同じ賞の何チームかを一気に出す）
const newSlot = (award = '', latin = '', tier = 'rare', withPrev = false) => ({ award, latin, tier, team: '', prize: '', withPrev });
/** 既定：案内の PDF の賞（優勝 1・準優勝 1・特別賞 3・敢闘賞 4）を、軽い賞から順に発表する。敢闘賞の 4 チームはまとめて 1 回で出す。チームと賞品は空 */
function defaults() {
  return {
    v: 1,
    brand: { name: 'デンパソン表彰', nameLatin: '', eventLabel: '', eventLatin: 'DENPATHON 2026' },   // 同じ名前を日英で並べない（ロゴは欧文、ヘッダ中央は和文だけ）
    day: '2026.12.07',
    theme: 'denpathon',
    motif: 'capsule',
    suspenseMs: 1500,
    sound: { enabled: true, volume: 0.8 },
    teams: [...DEFAULT_TEAMS],
    slots: [
      ...Array.from({ length: 4 }, (_, i) => newSlot('敢闘賞', 'FIGHTING SPIRIT AWARD', 'sticker', i > 0)),
      ...Array.from({ length: 3 }, () => newSlot('特別賞', 'SPECIAL AWARD', 'rare')),
      newSlot('準優勝', 'RUNNER-UP', 'rare'),
      newSlot('優勝', 'GRAND PRIZE', 'sponsor'),
    ],
    cursor: 0,   // 次に発表する行（0 始まり。まとめた発表の先頭）。slots.length なら全部発表済み
  };
}

// ---------- 設定の正規化（localStorage と読み込んだ JSON の両方に使う） ----------
const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
// 欧文の欄は半角の英数字と記号だけ（同梱の欧文フォントにある字。README「使える文字」）
const latin = (v, max = 40) => str(v, max).replace(/[^\x20-\x7E]/g, '');
const num = (v, lo, hi, fallback) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Math.min(hi, Math.max(lo, Number(v))) : fallback);

function normalize(raw) {
  const d = defaults();
  if (!raw || typeof raw !== 'object') return d;
  const b = raw.brand && typeof raw.brand === 'object' ? raw.brand : {};
  const slots = Array.isArray(raw.slots)
    ? raw.slots.slice(0, 40).map((s) => ({
      award: str(s?.award, 40), latin: latin(s?.latin), tier: TIERS.some((t) => t.id === s?.tier) ? s.tier : 'rare',
      team: str(s?.team, 40), prize: str(s?.prize, 160), withPrev: s?.withPrev === true,
    }))
    : d.slots;
  return {
    v: 1,
    brand: {
      name: str(b.name, 40) || d.brand.name,
      nameLatin: typeof b.nameLatin === 'string' ? latin(b.nameLatin) : d.brand.nameLatin,
      eventLabel: typeof b.eventLabel === 'string' ? str(b.eventLabel, 40) : d.brand.eventLabel,
      eventLatin: typeof b.eventLatin === 'string' ? latin(b.eventLatin) : d.brand.eventLatin,
    },
    day: typeof raw.day === 'string' ? str(raw.day, 30) : d.day,
    theme: own(THEMES, raw.theme) ? raw.theme : d.theme,
    motif: own(MOTIFS, raw.motif) ? raw.motif : d.motif,
    suspenseMs: Math.round(num(raw.suspenseMs, 0, 10000, d.suspenseMs)),
    sound: { enabled: raw.sound?.enabled !== false, volume: num(raw.sound?.volume, 0, 1, d.sound.volume) },
    teams: Array.isArray(raw.teams) ? raw.teams.map((t) => str(t, 40).trim()).filter(Boolean).slice(0, 60) : d.teams,
    slots,
    cursor: Math.round(num(raw.cursor, 0, slots.length, 0)),
  };
}

function load() {
  try { return normalize(JSON.parse(localStorage.getItem(STORE_KEY) || 'null')); } catch { return defaults(); }
}
let S = load();
let saveTimer = 0;
function saveNow() {
  clearTimeout(saveTimer);
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch { /* 保存できなくても発表は続ける（再読み込みで続きからにならないだけ） */ }
}
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 250); };

// ---------- 画面 ----------
const $ = (sel) => document.querySelector(sel);
const stageEl = $('#stage');
const host = $('#screen-host');
const adminRoot = $('#admin-root');
let stage = null;
let mode = 'menu';   // menu | wheel | spinning | team（チーム名まで） | prize（賞品まで） | end
let wheelEl = null;
let busy = false;    // 結果を畳んでいる間（reset）は次の操作を受けない
let fullscreen = true;

const safe = (fn) => { try { return fn(); } catch { /* 演出系の失敗で進行を止めない */ } };
const pad2 = (n) => String(n).padStart(2, '0');
const prizeLines = (p) => String(p ?? '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean);

function mount(el) {
  host.replaceChildren(el);
  safe(() => fitHeader(stageEl));
  return el;
}

/** 配色・回すもの・文言・音を反映する。演出中には呼ばない（準備画面を閉じたときと、準備画面で見た目を変えたときだけ） */
function applyLook() {
  safe(() => applyTheme(resolveTheme({ preset: S.theme })));
  safe(() => stage.setMotif(S.motif));
  safe(() => stage.setBrand({ ...S.brand, prizeWord: '受賞チーム' }));
  safe(() => stage.setCaptions({ prizeTag: 'WINNER', prizeLabel: '', numTag: 'AWARD', stampLabel: '表彰', panelTag: 'PRIZE' }));
  safe(() => stage.setDay(S.day));
  safe(() => {
    const logo = $('#logo');
    logo.setAttribute('aria-label', S.brand.name);
    const { eventLabel, eventLatin } = S.brand;
    const text = logo.querySelector('.logo-text');
    if (eventLabel && eventLatin) text.replaceChildren(h('span', { class: 'jp' }, `${eventLabel} / `), eventLatin);
    else text.replaceChildren(eventLabel || eventLatin || '');
    fitHeader(stageEl);
  });
  document.title = `${S.brand.name}｜${S.brand.eventLabel || 'DenpaThon'}`;
  safe(() => { sound.setEnabled(S.sound.enabled); sound.setVolume(S.sound.volume); });
}

// ---------- まとめた発表（withPrev でつないだ行） ----------
/** i 行目から始まる 1 回分の発表（i 行目と、その下の withPrev の行） */
function groupAt(i) {
  let j = i;
  while (j + 1 < S.slots.length && S.slots[j + 1].withPrev) j++;
  return S.slots.slice(i, j + 1);
}
/** 発表の回数と、i 行目からの発表が何回目か（途中から始めたときも数えられるよう、i は先頭として数える） */
function turnNo(i) {
  const starts = S.slots.map((s, k) => (k === 0 || !s.withPrev || k === i ? k : -1)).filter((k) => k >= 0);
  return { no: starts.filter((k) => k < i).length + 1, count: starts.length };
}
const TIER_RANK = { sticker: 0, rare: 1, sponsor: 2 };
/** 1 回分の発表の中身：カードに出す賞の名前・演出の長さ・チームの並び・賞品の行 */
function describe(g) {
  const names = [...new Set(g.map((s) => s.award || '賞'))];
  const mixed = names.length > 1;
  const tier = g.reduce((a, s) => (TIER_RANK[s.tier] > TIER_RANK[a] ? s.tier : a), g[0].tier);
  const teams = g.map((s) => s.team || '（未定）');
  const prizes = [...new Set(g.map((s) => s.prize.trim()).filter(Boolean))];
  // 賞品が全部同じなら1つだけ。違うときは、誰の賞品かを頭に付けて並べる
  const lines = prizes.length <= 1 ? prizeLines(prizes[0] ?? '')
    : g.filter((s) => s.prize.trim()).map((s) => `${mixed ? s.award : s.team || '（未定）'}：${prizeLines(s.prize).join(' ')}`);
  return {
    title: names.join('・'), tier, latin: g[0].latin, teams, lines,
    list: g.length > 1 ? g.map((s, k) => ({ text: teams[k], note: mixed ? s.award : '' })) : null,
  };
}

function showSlot(i) {
  S.cursor = Math.min(i, S.slots.length);
  saveNow();
  if (S.cursor >= S.slots.length) { showEnd(); return; }
  const g = groupAt(S.cursor);
  const d = describe(g);
  const { no, count } = turnNo(S.cursor);
  // 同じ名前の賞が何チームあるか（「4チームのうち 1チームめ」）。名前の違う賞をまとめたときは数だけ
  const name = g[0].award;
  const total = S.slots.filter((s) => s.award === name).length;
  const first = S.slots.slice(0, S.cursor + 1).filter((s) => s.award === name).length;
  const last = first + g.length - 1;
  const sub = d.list && d.title.includes('・') ? `${g.length}チーム`
    : g.length === total && total > 1 ? `${total}チーム`
      : total > 1 ? `${total}チームのうち/${first === last ? first : `${first}〜${last}`}チームめ` : '';
  mode = 'wheel';
  wheelEl = stage.wheelScreen({
    onBack: () => { if (mode === 'wheel') openMenu(); },
    heading: {
      em: d.title || '次の賞',
      sub,
      button: 'まわして発表',
      step: ['AWARD', `${pad2(no)} / ${pad2(count)}`],
      size: [112, 140],
    },
  });
  const back = wheelEl.querySelector('[data-testid="back"] span');
  if (back) back.textContent = '← 準備';
  mount(wheelEl);
  stage.setInteractive(true);
}

async function onTurn() {
  if (mode !== 'wheel') return;
  mode = 'spinning';
  const i = S.cursor;
  const g = groupAt(i);
  const d = describe(g);
  safe(() => stage.startSpin());
  await sleep(REDUCED ? 200 : S.suspenseMs);   // 回っている時間（溜め）
  const r = {
    tier: d.tier, categoryName: d.title, prizeName: d.teams.join('・'), prizeList: d.list,
    label: pad2(turnNo(i).no), categoryLatin: d.latin,
  };
  safe(() => stage.setCaptions({ panelLines: d.lines.length ? d.lines : [''] }));
  safe(() => stage.holdPanel(true));   // 賞品は次の操作で出す
  try {
    await stage.playReveal(r);
  } catch {
    safe(() => stage.showResultStatic(r));
  }
  host.replaceChildren();
  wheelEl = null;
  if (d.lines.length) {
    mode = 'team';
    mountNext('賞品を見せる');
  } else {
    // 賞品が空の賞は、チーム名だけで発表済みにする
    mode = 'prize';
    S.cursor = i + g.length;
    saveNow();
    mountNext(nextLabel());
  }
}

const nextLabel = () => (S.cursor >= S.slots.length ? '受賞の一覧へ' : '次の賞へ');

/** 結果カードの左下（スタッフ用の枠）に、次へ進むボタンを出す。プレゼン用のリモコン（→・PageDown）と Enter でも進む */
function mountNext(label) {
  const btn = h('button', {
    type: 'button', class: 'aw-next', 'data-testid': 'award-next',
    onclick: () => { btn.blur(); advance(); },
  }, h('span', {}, label), h('small', {}, '→ / Enter'));
  stage.resultActionsEl.replaceChildren(btn);
}

async function advance() {
  if (busy) return;
  if (mode === 'team') {
    mode = 'prize';
    S.cursor += groupAt(S.cursor).length;   // 賞品まで見せたら、この発表（まとめた行を含む）は済み
    saveNow();
    safe(() => stage.holdPanel(false));
    safe(() => sound.play('slam', REDUCED ? 0 : 260));
    mountNext(nextLabel());
    return;
  }
  if (mode === 'prize') {
    busy = true;
    try { await stage.reset(); } catch { /* noop */ }
    stage.resultActionsEl.replaceChildren();
    busy = false;
    showSlot(S.cursor);
  }
}

// 最後に、受賞したチームを賞ごとに並べて出す（集合写真や締めの言葉の間）
function showEnd() {
  mode = 'end';
  stage.setInteractive(false);
  const groups = [];
  for (const s of S.slots) {
    const last = groups[groups.length - 1];
    if (last && last.award === s.award) last.teams.push(s.team || '（未定）');
    else groups.push({ award: s.award, teams: [s.team || '（未定）'] });
  }
  const board = h('ol', { class: 'aw-board', style: { '--rows': groups.length } },
    groups.reverse().map((g) => h('li', {},
      h('span', { class: 'aw-k' }, g.award),
      h('span', { class: 'aw-t' }, g.teams.map((t) => h('span', { class: 'ph' }, t))))));
  const el = h('section', { class: 'scr scr-award-end', 'data-testid': 'screen-award-end' },
    h('div', { class: 'aw-end-main' },
      h('h1', {}, jp('受賞の/みなさん、/おめでとう/ございます！')),
      board),
    h('button', { type: 'button', class: 'pbtn aw-end-back', onclick: () => openMenu() }, h('span', {}, '← 準備画面')));
  el.insertAdjacentHTML('afterbegin', metaHtml(esc(brandMid(S.brand))));
  mount(el);
}

// ---------- 準備画面（#admin-root。来場者向けのスタッフ画面と同じ見た目の部品を使う） ----------
async function openMenu() {
  if (mode === 'spinning' || busy || mode === 'menu') return;
  if (mode === 'team' || mode === 'prize') {
    busy = true;
    try { await stage.reset(); } catch { /* noop */ }
    stage.resultActionsEl.replaceChildren();
    busy = false;
  }
  stage.setInteractive(false);
  host.replaceChildren();
  wheelEl = null;
  mode = 'menu';
  renderMenu();
}

/** 始める前に直したほうがよいこと（警告。始めることはできる）。同じ種類は1行にまとめる */
function problems() {
  if (!S.slots.length) return ['賞が1つもありません。'];
  const out = [];
  const list = (pred) => S.slots.map((s, i) => (pred(s) ? pad2(i + 1) : null)).filter(Boolean);
  const noName = list((s) => !s.award.trim());
  const noTeam = list((s) => !s.team);
  const noPrize = list((s) => !prizeLines(s.prize).length);
  if (noName.length) out.push(`賞の名前が空：${noName.join('・')}`);
  if (noTeam.length) out.push(`チームが決まっていない（「（未定）」と出ます）：${noTeam.join('・')}`);
  if (noPrize.length) out.push(`賞品が空（チーム名だけ出して次へ進みます）：${noPrize.join('・')}`);
  S.slots.forEach((s, i) => { if (s.team && !S.teams.includes(s.team)) out.push(`${pad2(i + 1)}：「${s.team}」はチームの一覧にありません。`); });
  const seen = new Map();
  S.slots.forEach((s, i) => { if (s.team) seen.set(s.team, [...(seen.get(s.team) || []), pad2(i + 1)]); });
  for (const [team, at] of seen) if (at.length > 1) out.push(`「${team}」が ${at.join('・')} の ${at.length} つの賞に入っています。`);
  for (let i = 0; i < S.slots.length; i += groupAt(i).length) {
    const d = describe(groupAt(i));
    if (d.title.includes('・') && d.list) out.push(`${pad2(i + 1)}〜：名前の違う賞をまとめています。カードの見出しは「${d.title}」になり、チーム名の前に賞の名前が付きます。`);
  }
  return out;
}

function renderMenu() {
  const warn = h('div', { class: 'aw-warn', 'data-testid': 'award-warn' });
  const status = h('p', { class: 'a-sub' });
  const startBtns = h('div', { class: 'a-row' });
  const refreshTop = () => {
    const ps = problems();
    warn.replaceChildren(...(ps.length
      ? ps.map((p) => h('p', { class: 'msg--warn' }, p))
      : [h('p', { class: 'pill pill--ok' }, 'すべての賞にチームと賞品が入っています')]));
    const done = S.cursor >= S.slots.length;
    status.textContent = S.slots.length === 0 ? '賞がありません。'
      : done ? `全 ${S.slots.length} 件を発表済みです。`
        : (() => {
          const g = groupAt(S.cursor);
          const { no, count } = turnNo(S.cursor);
          return `次は ${no} 回目（全 ${count} 回）：${pad2(S.cursor + 1)} 行目の「${describe(g).title}」${g.length > 1 ? `を ${g.length} チームまとめて` : ''}発表します。`;
        })();
    startBtns.replaceChildren(...[
      h('button', { type: 'button', class: 'btn btn--primary', 'data-testid': 'award-start', disabled: !S.slots.length, onclick: () => start(0) }, '最初から始める'),
      S.cursor > 0 && !done
        ? h('button', { type: 'button', class: 'btn btn--secondary', 'data-testid': 'award-resume', onclick: () => start(S.cursor) }, `続きから（${pad2(S.cursor + 1)} 行目）`)
        : null,
      done && S.slots.length ? h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => start(S.slots.length) }, '受賞の一覧を出す') : null,
      h('label', { class: 'aw-check' },
        h('input', { type: 'checkbox', checked: fullscreen, onchange: (e) => { fullscreen = e.target.checked; } }), '全画面で表示する'),
    ].filter(Boolean));
  };
  const touch = () => { save(); refreshTop(); };

  // 発表の順番と中身
  const teamOptions = (cur) => {
    const opts = [h('option', { value: '' }, '（未定）'), ...S.teams.map((t) => h('option', { value: t, selected: t === cur }, t))];
    if (cur && !S.teams.includes(cur)) opts.push(h('option', { value: cur, selected: true }, `${cur}（一覧にない）`));
    return opts;
  };
  const move = (i, d) => {
    const j = i + d;
    if (j < 0 || j >= S.slots.length) return;
    [S.slots[i], S.slots[j]] = [S.slots[j], S.slots[i]];
    save(); renderMenu();
  };
  const rows = S.slots.map((s, i) => h('tr', { 'data-testid': `slot-${i}`, class: i > 0 && s.withPrev ? 'aw-joined' : '' },
    h('td', { class: 'strong' }, pad2(i + 1)),
    h('td', {}, h('input', {
      type: 'checkbox', class: 'aw-join', 'aria-label': '上の行とまとめて発表する', 'data-testid': `slot-join-${i}`,
      checked: i > 0 && s.withPrev, disabled: i === 0,
      onchange: (e) => { s.withPrev = e.target.checked; save(); renderMenu(); },
    })),
    h('td', { class: 'l' }, h('input', { class: 'txt aw-award', value: s.award, maxLength: 40, 'aria-label': '賞の名前', oninput: (e) => { s.award = e.target.value; touch(); } })),
    h('td', { class: 'l' }, h('input', {
      class: 'txt aw-latin', value: s.latin, maxLength: 40, 'aria-label': '賞の欧文', autocapitalize: 'characters',
      oninput: (e) => { s.latin = latin(e.target.value); touch(); }, onchange: (e) => { e.target.value = s.latin; },
    })),
    h('td', { class: 'l' }, h('select', { class: 'sel', 'aria-label': '演出の長さ', onchange: (e) => { s.tier = e.target.value; touch(); } },
      TIERS.map((t) => h('option', { value: t.id, selected: t.id === s.tier }, t.label)))),
    h('td', { class: 'l' }, h('select', { class: 'sel aw-team', 'aria-label': 'チーム', 'data-testid': `slot-team-${i}`, onchange: (e) => { s.team = e.target.value; touch(); } }, teamOptions(s.team))),
    h('td', { class: 'l' }, h('textarea', {
      class: 'aw-prize', rows: 2, maxLength: 160, 'aria-label': '賞品', 'data-testid': `slot-prize-${i}`,
      placeholder: '例：Amazonギフトカード 5,000円分（1人あたり）', oninput: (e) => { s.prize = e.target.value; touch(); },
    }, s.prize)),
    h('td', { class: 'l aw-ops' },
      h('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'aria-label': '上へ', disabled: i === 0, onclick: () => move(i, -1) }, '↑'),
      h('button', { type: 'button', class: 'btn btn--ghost btn--sm', 'aria-label': '下へ', disabled: i === S.slots.length - 1, onclick: () => move(i, 1) }, '↓'),
      h('button', {
        type: 'button', class: 'btn btn--ghost btn--sm', 'aria-label': '削除',
        onclick: async () => {
          if (!(await confirmDialog({ title: '賞を消します', message: `${pad2(i + 1)}「${s.award}」を消します。`, okLabel: '消す', danger: true }))) return;
          S.slots.splice(i, 1);
          S.cursor = Math.min(S.cursor, S.slots.length);
          save(); renderMenu();
        },
      }, '×'))));
  const slotsCard = h('section', { class: 'a-card' },
    h('h2', { class: 'a-card-title' }, '発表の順番と中身'),
    h('p', { class: 'a-note' }, '上から順に発表します。「まとめる」に印を付けた行は、上の行と一緒に1回で発表します（敢闘賞の4チームを一気に出す、など）。賞品は改行すると2行で出ます。賞品が空の賞は、チーム名だけ出して次へ進みます。'),
    h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl aw-tbl' },
      h('thead', {}, h('tr', {}, ['#', 'まとめる', '賞の名前', '賞の欧文（英字）', '演出', 'チーム', '賞品', ''].map((t) => h('th', { class: t === '#' || t === 'まとめる' ? '' : 'l' }, t)))),
      h('tbody', {}, rows))),
    h('div', { class: 'a-row' },
      h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => { S.slots.push(newSlot('', '', 'rare')); save(); renderMenu(); } }, '賞を足す')));

  // チームの一覧
  const teamsCard = h('section', { class: 'a-card' },
    h('h2', { class: 'a-card-title' }, 'チームの一覧'),
    h('p', { class: 'a-note' }, '1行に1チーム。ここに書いたチームが、上の「チーム」で選べます（書いたとおりに表示されます）。'),
    h('textarea', {
      class: 'aw-teams', rows: Math.max(4, S.teams.length + 1), 'aria-label': 'チームの一覧',
      onchange: (e) => { S.teams = e.target.value.split(/\r?\n/).map((t) => t.trim()).filter(Boolean).slice(0, 60); save(); renderMenu(); },
    }, S.teams.join('\n')));

  // 見た目と音
  const lookCard = h('section', { class: 'a-card' },
    h('h2', { class: 'a-card-title' }, '見た目と音'),
    h('div', { class: 'kv' }, h('span', { class: 'kv-k' }, '回すもの'),
      h('select', { class: 'sel', onchange: (e) => { S.motif = e.target.value; save(); applyLook(); } },
        Object.entries(MOTIFS).map(([id, m]) => h('option', { value: id, selected: id === S.motif }, m.label)))),
    h('div', { class: 'kv' }, h('span', { class: 'kv-k' }, '配色'),
      h('select', { class: 'sel', onchange: (e) => { S.theme = e.target.value; save(); applyLook(); } },
        Object.entries(THEMES).map(([id, t]) => h('option', { value: id, selected: id === S.theme }, t.label)))),
    h('div', { class: 'kv' }, h('span', { class: 'kv-k' }, '回してから出るまで'),
      h('div', { class: 'a-row' }, h('input', {
        class: 'num', type: 'number', min: 0, max: 10000, step: 100, value: S.suspenseMs,
        onchange: (e) => { S.suspenseMs = Math.round(num(e.target.value, 0, 10000, 1500)); e.target.value = S.suspenseMs; save(); },
      }), 'ミリ秒（1000 = 1秒）')),
    h('div', { class: 'kv' }, h('span', { class: 'kv-k' }, '音'),
      h('div', { class: 'a-row' },
        h('label', { class: 'aw-check' }, h('input', { type: 'checkbox', checked: S.sound.enabled, onchange: (e) => { S.sound.enabled = e.target.checked; save(); applyLook(); } }), '鳴らす'),
        h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: S.sound.volume, 'aria-label': '音量', onchange: (e) => { S.sound.volume = num(e.target.value, 0, 1, 0.8); save(); applyLook(); } }),
        h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => safe(() => sound.play('fanfare-rare')) }, '音を試す'))));

  // 設定の書き出し・読み込み（別の PC に移す・審査シートから貼る）
  const dataCard = h('section', { class: 'a-card' },
    h('h2', { class: 'a-card-title' }, '設定の書き出し・読み込み'),
    h('p', { class: 'a-note' }, '設定はこのブラウザにだけ保存されます。別の PC で発表するときは、書き出した文字を向こうで読み込みます。'),
    h('div', { class: 'a-row' },
      h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: exportSettings }, '書き出す'),
      h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: importSettings }, '読み込む'),
      h('button', {
        type: 'button', class: 'btn btn--danger btn--sm',
        onclick: async () => {
          if (!(await confirmDialog({ title: '初期値に戻します', message: '賞・チーム・賞品・見た目を、最初の状態に戻します。', okLabel: '戻す', danger: true }))) return;
          S = defaults(); saveNow(); applyLook(); renderMenu();
        },
      }, '初期値に戻す')));

  const view = h('div', { class: 'admin aw-menu', 'data-testid': 'award-menu' },
    h('header', { class: 'admin-head' }, h('span', { class: 'a-title a-title--s' }, '表彰の準備')),
    h('div', { class: 'admin-scroll' },
      h('section', { class: 'a-card' },
        h('h2', { class: 'a-card-title' }, '発表'),
        status, startBtns, warn,
        h('p', { class: 'a-note' }, '発表中は、→・PageDown・Enter・Space（プレゼン用のリモコンも可）で進みます。Esc か、左上のロゴの長押しでこの画面に戻ります。この画面は結果が見えるので、プロジェクターに映す前に入力してください。')),
      slotsCard, teamsCard, lookCard, dataCard));
  refreshTop();
  adminRoot.replaceChildren(view);
}

async function start(from) {
  const ps = problems();
  const items = [];
  for (let i = 0; i < S.slots.length; i += groupAt(i).length) {
    const d = describe(groupAt(i));
    items.push(h('li', { class: i < from ? 'past' : '' },
      h('b', {}, `${pad2(i + 1)} ${d.title}`), ' → ', d.teams.join('、'),
      d.lines.length ? h('small', {}, `　${d.lines.join(' ')}`) : null));
  }
  const summary = h('div', {}, h('ol', { class: 'aw-sum' }, items), ...ps.map((p) => h('p', { class: 'msg--warn' }, p)));
  const title = from >= S.slots.length ? '受賞の一覧を出します' : `${pad2(from + 1)} 行目から発表を始めます`;
  if (!(await confirmDialog({ title, message: summary, okLabel: '始める' }))) return;
  if (fullscreen && !document.fullscreenElement) {
    try { await document.documentElement.requestFullscreen?.(); } catch { /* 全画面にできない端末ではそのまま */ }
  }
  adminRoot.replaceChildren();
  applyLook();
  showSlot(from);
}

function exportSettings() {
  const text = JSON.stringify(S, null, 2);
  const area = h('textarea', { class: 'aw-json', rows: 12, readOnly: true }, text);
  safe(() => navigator.clipboard?.writeText(text).then(() => toast('コピーしました'), () => {}));
  openDialog({
    title: '設定（JSON）',
    body: h('div', {}, h('p', { class: 'dlg-msg' }, 'コピーできていなければ、下の文字を全部選んでコピーしてください。'), area),
    actions: [{ label: '閉じる', kind: 'primary', value: true }],
  });
  setTimeout(() => area.select(), 0);
}

async function importSettings() {
  const area = h('textarea', { class: 'aw-json', rows: 12, placeholder: '書き出した JSON を貼り付けます' });
  let parsed = null;
  const ok = await openDialog({
    title: '設定を読み込む',
    body: h('div', {}, h('p', { class: 'dlg-msg' }, '今の設定は、貼り付けた内容に置き換わります。'), area),
    actions: [
      { label: 'キャンセル', kind: 'ghost', value: false },
      {
        label: '読み込む', kind: 'primary', value: true,
        check: () => {
          try { parsed = JSON.parse(area.value); } catch { return 'JSON として読めません'; }
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.slots)) return '賞の一覧（slots）がありません';
          return true;
        },
      },
    ],
  });
  if (ok !== true) return;
  S = normalize(parsed);
  saveNow();
  applyLook();
  renderMenu();
  toast('読み込みました');
}

// ---------- 操作 ----------
const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown', 'PageDown', 'Enter', ' ']);
function onKey(e) {
  if (mode === 'menu' || document.querySelector('.dlg-backdrop')) return;
  if (e.key === 'Escape') { e.preventDefault(); openMenu(); return; }
  if (!NEXT_KEYS.has(e.key) || e.repeat) return;
  const t = e.target;
  if (t instanceof Element && t.closest('input, textarea, select')) return;
  const enterLike = e.key === 'Enter' || e.key === ' ';
  if (enterLike && t instanceof Element && t.closest('button, [role=button]')) return;   // ボタン自体の Enter・Space で押される（二重に進めない）
  if (mode === 'wheel') {
    if (enterLike) return;   // Enter・Space は stage.js の舵輪の画面が受ける
    e.preventDefault();
    wheelEl?.querySelector('[data-testid="spin-button"]')?.click();
    return;
  }
  if (mode === 'team' || mode === 'prize') { e.preventDefault(); advance(); }
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* 非HTTPS等。オフラインで使えないだけ */ });
  });
}

function main() {
  // ピンチ・ダブルタップ拡大の抑止（iPad で使うとき）
  for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, (e) => e.preventDefault());
  registerSW();
  stage = createStage(stageEl, { sound, reducedMotion: REDUCED });
  stage.onTurn(onTurn);
  stage.setInteractive(false);
  addEventListener('resize', () => { if (mode !== 'spinning') safe(() => fitHeader(stageEl)); });
  longPress($('#logo'), {
    ms: LONG_PRESS_MENU_MS,
    onProgress: (p) => $('#logo').style.setProperty('--p', p),
    onComplete: openMenu,
  });
  document.addEventListener('keydown', onKey);
  applyLook();
  renderMenu();
}

main();
