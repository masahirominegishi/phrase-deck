'use strict';

/* ============================================================
   フレーズデッキ  —  iPhone 単体アプリ (登録も学習も端末内)
   - 初期データ: data/phrases.json (28件のシード)
   - 追加データ: localStorage (端末内のみ・公開されない)
   - 登録時のエンリッチ: iPhone から直接 Claude API を叩く
     (APIキーは端末内 localStorage だけに保存)
   - 学習進捗: localStorage に Leitner ベースの SRS で保存
   ============================================================ */

const SEED_URL = 'data/phrases.json';
const DECK_KEY = 'phrasedeck.deck.v1';     // ユーザーが追加した items
const STORE_KEY = 'phrasedeck.srs.v1';     // SRS 進捗
const APIKEY_KEY = 'phrasedeck.apikey';
const STAR_KEY = 'phrasedeck.stars.v1';    // 特に覚えたい(★)の id 集合
const DAILY_KEY = 'phrasedeck.daily.v1';   // 日別の学習ログ {ISO: {reviews, ms}}

// 「やさしい英語先生」カスタム GPT。?q= で英語フレーズを入力欄にプリフィル。
const TEACHER_GPT_URL = 'https://chatgpt.com/g/g-68114d4beb74819189947148dab70783-yasasiiying-yu-xian-sheng';
function teacherUrl(en) {
  return `${TEACHER_GPT_URL}?q=${encodeURIComponent(en)}`;
}

// 1枚あたりの学習時間の上限(置きっぱなし対策)。これ以上は加算しない。
const CARD_TIME_CAP = 120000;

// エンリッチに使うモデル。コスト重視で Sonnet。品質優先なら 'claude-opus-4-8'。
const MODEL = 'claude-sonnet-4-6';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

const DAY = 86400000;
const BOX_INTERVALS = [0, 1, 3, 7, 14, 30];
const NEW_PER_DAY = 8;
const MAX_BOX = BOX_INTERVALS.length - 1;

/* ---------- 徹底モード（会話の骨組み） ----------
   通常の SRS とは別勘定。30文で1パック。「3日ぶん連続で言えたら卒業」。
   同じ日に何度正解しても連続日数は 1 しか進まない（詰め込みで卒業できない）。
   1回でも言えなければ連続日数は 0 に戻り、そのセッション中に必ず再登場する。
   パックの30文がすべて卒業すると、次のパックが開く。
   卒業した文はパックをまたいで「復習」に貯まり、いつでも全部まとめて回せる。 */
const CORE_THEME = '会話の骨組み';
const DRILL_KEY = 'phrasedeck.drill.v1';
const DRILL_GOAL = 3;                  // 卒業に必要な「連続で言えた日数」
const DRILL_REQUEUE_GAP = 3;           // 言えなかったカードが再登場するまでの枚数

/* ---------- 選んで覚える（集中して覚えたい単語） ----------
   GABA のレッスン後に、習ったフレーズから覚えたいものだけを選ぶ。
   選ぶのは Mac の Claude と一緒に行い、カードは data/phrases.json に入る。
   選んだカードには picked（選んだ日）が付き、徹底モードと同じ
   「3日続けて言えたら卒業」で回す。骨組みパックはホームから外した（データは残す）。 */
// 選んだ日（picked）は Claude がレッスン記録から作って data/phrases.json に書く。
function pickedDay(it) { return (it && it.picked) || ''; }
function isPicked(it) { return !!pickedDay(it); }
// 徹底モードの専任カード。ふだんの復習（SRS）には出さない。
function isDrillItem(it) { return it.theme === CORE_THEME || isPicked(it); }

/* ---------- 教科書モード（GABA の Snapshots） ----------
   1 レッスン = ダイアログを読む → 4 問 → ポイントのおさらい。毎日 2 レッスン。
   教科書の文は公開リポジトリに置かず、iCloud Drive のファイルから端末に読み込む。 */
const TB_KEY = 'phrasedeck.textbook.v1';      // 読み込んだ教科書 { lessons: [] }
const TB_STAT_KEY = 'phrasedeck.tbdaily.v1';  // レッスンごとの記録と今日やった分
const TB_DAILY = 2;                            // 1 日のレッスン数
const TB_JA_KEY = 'phrasedeck.tb.showja';      // '1' ならダイアログの日本語を出す。初期は出さない
function tbShowJa() { try { return localStorage.getItem(TB_JA_KEY) === '1'; } catch { return false; } }
function pickedItems() { return ITEMS.filter(isPicked); }

/* ---------- レッスンから選ぶ（iPhone で選ぶ画面・2026-12-23〜） ----------
   GABA のレッスンで出た単語・フレーズは、カードの形で data/lessons.json に入っている
   （Mac の Claude がレッスンのたびに足す）。ここから押して選んだものだけが
   「集中して覚えたい単語」に入る。選んだ印は端末内（id → 選んだ日）。 */
const LESSONS_URL = 'data/lessons.json';
const PICKS_KEY = 'phrasedeck.picks.v1';
let LESSONS = [];     // [{ no, date, items: [カード] }]
let PICKS = {};       // { id: 'YYYY-MM-DD' }
function loadPicks() {
  try { PICKS = JSON.parse(localStorage.getItem(PICKS_KEY)) || {}; }
  catch { PICKS = {}; }
}
function savePicks() { localStorage.setItem(PICKS_KEY, JSON.stringify(PICKS)); }

const THEMES = [
  '裁判員の話', '魚市場・仕事', 'お店・レストラン', '高松の暮らし・食',
  '一人の時間・性格', '果物・地方', 'あいさつ・近況', '一般表現',
];

let SEED = [];        // phrases.json
let DECK = [];        // localStorage 追加分
let ITEMS = [];       // SEED + DECK
let BY_ID = {};
let srs = {};
let mode = 'recall';
let queue = [];
let current = null;
let revealed = false;
let sessionTheme = null;   // 直近セッションのテーマ
let drill = {};            // 徹底モードの進捗 { id: {streak, lastDay, done, doneAt} }
let drillMode = false;     // false | 'mine'（集中して覚えたい単語） | 'pack'（骨組みパック） | 'review'（卒業ぶんの復習）
let drillPackNo = 0;       // 今やっているパック番号（'pack' セッション用）

/* ---------- 永続化 ---------- */
function loadSrs() {
  try { srs = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; }
  catch { srs = {}; }
}
function saveSrs() { localStorage.setItem(STORE_KEY, JSON.stringify(srs)); }

function loadDeck() {
  try { DECK = JSON.parse(localStorage.getItem(DECK_KEY)) || []; }
  catch { DECK = []; }
}
function saveDeck() { localStorage.setItem(DECK_KEY, JSON.stringify(DECK)); }

function getApiKey() { return localStorage.getItem(APIKEY_KEY) || ''; }
function setApiKey(v) { localStorage.setItem(APIKEY_KEY, v); }

/* ---------- 日別の学習ログ ---------- */
let daily = {};
let cardShownTs = 0;   // 現在のカードを表示した時刻(分の計測用)
function loadDaily() {
  try { daily = JSON.parse(localStorage.getItem(DAILY_KEY)) || {}; }
  catch { daily = {}; }
}
function saveDaily() { localStorage.setItem(DAILY_KEY, JSON.stringify(daily)); }
function recordStudy(ms) {
  const key = todayISO();
  const d = daily[key] || { reviews: 0, ms: 0 };
  d.reviews += 1;
  d.ms += Math.max(0, ms);
  daily[key] = d;
  saveDaily();
}

/* ---------- 星マーク（特に覚えたい） ---------- */
let STARS = new Set();
function loadStars() {
  try { STARS = new Set(JSON.parse(localStorage.getItem(STAR_KEY)) || []); }
  catch { STARS = new Set(); }
}
function saveStars() { localStorage.setItem(STAR_KEY, JSON.stringify([...STARS])); }
function isStarred(id) { return STARS.has(id); }
function toggleStar(id) {
  if (STARS.has(id)) STARS.delete(id); else STARS.add(id);
  saveStars();
  return STARS.has(id);
}
function starBtnHtml(id, extraClass) {
  const on = isStarred(id);
  return `<button class="star-btn${extraClass ? ' ' + extraClass : ''}${on ? ' on' : ''}" `
    + `data-id="${esc(id)}" aria-label="特に覚えたい">${on ? '★' : '☆'}</button>`;
}
function wireStarBtn(btn, after) {
  btn.onclick = (e) => {
    e.stopPropagation();
    const on = toggleStar(btn.dataset.id);
    btn.classList.toggle('on', on);
    btn.textContent = on ? '★' : '☆';
    if (after) after(on);
  };
}

function todayStart() {
  const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime();
}

/* ---------- データ構築 ---------- */
async function loadData() {
  let seedJson = { items: [] };
  try {
    const res = await fetch(SEED_URL + '?_=' + Date.now());
    seedJson = await res.json();
  } catch { /* オフラインでも DECK だけで動く */ }
  SEED = seedJson.items || [];
  try {
    const res = await fetch(LESSONS_URL + '?_=' + Date.now());
    LESSONS = (await res.json()).lessons || [];
  } catch { LESSONS = []; }
  loadDeck();
  migrateSeedToDeck();
  rebuildItems();
  document.getElementById('verLine').textContent =
    `収録 ${ITEMS.length} 件（うち追加 ${DECK.length} 件）`;
}

// 公開シードの28件を端末内(DECK)へ一度だけ退避。
// これにより公開 phrases.json を空にしても、端末では28件と進捗が残る。
function migrateSeedToDeck() {
  if (localStorage.getItem('phrasedeck.migrated.v1')) return;
  if (!SEED.length) return;   // オフライン等で空なら次回に持ち越し(フラグ立てない)
  const deckIds = new Set(DECK.map(it => it.id));
  let added = 0;
  for (const it of SEED) {
    if (!deckIds.has(it.id)) { DECK.push(JSON.parse(JSON.stringify(it))); added++; }
  }
  if (added) saveDeck();
  localStorage.setItem('phrasedeck.migrated.v1', '1');
}

function rebuildItems() {
  const seen = new Set();
  ITEMS = [];
  for (const it of SEED.concat(DECK)) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    ITEMS.push(it);
  }
  // レッスンから選んだもの。選んでいない候補は ITEMS に入れない（一覧や復習に混ざらない）。
  for (const l of LESSONS) {
    for (const it of l.items || []) {
      if (!PICKS[it.id] || seen.has(it.id)) continue;
      seen.add(it.id);
      ITEMS.push(Object.assign({}, it, { picked: PICKS[it.id] }));
    }
  }
  BY_ID = {};
  ITEMS.forEach(it => BY_ID[it.id] = it);
}

/* ---------- 出題キュー ---------- */
function buildQueue(theme) {
  const now = Date.now();
  const dueIds = [];
  const newIds = [];
  for (const it of ITEMS) {
    if (theme && it.theme !== theme) continue;
    // 骨組み・選んだフレーズは徹底モードの専任。ふだんの復習では二重に出さない。
    if (isDrillItem(it)) continue;
    const s = srs[it.id];
    if (!s) { newIds.push(it.id); continue; }
    if (s.due <= now) dueIds.push(it.id);
  }
  dueIds.sort((a, b) => (srs[a].due) - (srs[b].due));
  const newToday = countNewToday();
  const room = theme ? newIds.length : Math.max(0, NEW_PER_DAY - newToday);
  const picked = dueIds.concat(newIds.slice(0, room));
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor((i + 1) * pseudoRandom(picked[i]));
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  return picked;
}

// 今日学習したカードのID（おかわりの対象）
function todayStudiedIds() {
  const t0 = todayStart();
  return ITEMS.filter(it => srs[it.id] && srs[it.id].last >= t0).map(it => it.id);
}

// おかわり: 今日やった単語をシャッフルしてもう一周。
// まだ今日やっていなければ、デッキ全体から練習。採点は通常どおりSRSに反映。
function buildExtraQueue() {
  let ids = todayStudiedIds();
  if (!ids.length) ids = ITEMS.filter(it => !isDrillItem(it)).map(it => it.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids;
}

function pseudoRandom(seed) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return (h % 1000) / 1000;
}

function countNewToday() {
  const t0 = todayStart();
  return Object.values(srs).filter(s => s.firstSeen && s.firstSeen >= t0).length;
}

function dueCountAll() {
  const now = Date.now();
  const pool = ITEMS.filter(it => !isDrillItem(it));
  let due = 0;
  for (const it of pool) {
    const s = srs[it.id];
    if (s && s.due <= now) due++;
  }
  const newRoom = Math.max(0, NEW_PER_DAY - countNewToday());
  const newAvail = pool.filter(it => !srs[it.id]).length;
  return due + Math.min(newRoom, newAvail);
}

/* ---------- 採点 ---------- */
function grade(item, g) {
  const s = srs[item.id] || { box: 0, seen: 0 };
  if (!s.firstSeen) s.firstSeen = Date.now();
  if (g === 'again') s.box = Math.max(0, s.box - 1);
  else if (g === 'hard') s.box = Math.max(0, s.box);
  else s.box = Math.min(MAX_BOX, s.box + 1);
  const interval = g === 'again' ? 0 : BOX_INTERVALS[s.box];
  s.due = g === 'again' ? Date.now() : (todayStart() + interval * DAY);
  s.seen = (s.seen || 0) + 1;
  const now = Date.now();
  s.last = now;
  srs[item.id] = s;
  saveSrs();
  // 学習ログ(日別の回数・時間)。カード表示〜採点までを上限付きで加算。
  recordStudy(cardShownTs ? Math.min(now - cardShownTs, CARD_TIME_CAP) : 0);
  cardShownTs = now;
  if (g === 'again') queue.push(item.id);
}

// 採点の入口。徹底モードとふつうの復習で採点の意味が違うので、ここで振り分ける。
function gradeCurrent(g) {
  if (drillMode) return gradeDrill(current, g === 'ok');
  grade(current, g);
}

/* ---------- 徹底モード ---------- */
function loadDrill() {
  try { drill = JSON.parse(localStorage.getItem(DRILL_KEY)) || {}; }
  catch { drill = {}; }
}
function saveDrill() { localStorage.setItem(DRILL_KEY, JSON.stringify(drill)); }

function coreItems() { return ITEMS.filter(it => it.theme === CORE_THEME); }

// pack が無い古いデータはパック1 とみなす。
function packOf(it) { return Number(it.pack) || 1; }
function packItems(no) { return coreItems().filter(it => packOf(it) === no); }
function packNumbers() {
  return [...new Set(coreItems().map(packOf))].sort((a, b) => a - b);
}
function packTitle(no) {
  const it = packItems(no)[0];
  return (it && it.pack_title) || `パック${no}`;
}

// いま開いているパック＝まだ全部は卒業していない、いちばん若いパック。
// すべて卒業ずみなら 0（新しいパック待ち）。
function currentPackNo() {
  for (const no of packNumbers()) {
    const items = packItems(no);
    if (items.some(it => !drillState(it.id).done)) return no;
  }
  return 0;
}

function drillState(id) {
  return drill[id] || { streak: 0, lastDay: '', done: false, doneAt: 0 };
}

// 今日クリアすべき文＝このパックのうち、まだ卒業しておらず今日まだ言えていないもの。
function buildDrillQueue(no) {
  const today = todayISO();
  const todo = [];
  for (const it of packItems(no)) {
    const st = drillState(it.id);
    if (st.done) continue;
    if (st.lastDay === today) continue;
    todo.push(it.id);
  }
  // 連続日数が少ない（＝苦手な）ものから
  todo.sort((a, b) => drillState(a).streak - drillState(b).streak);
  return todo;
}

function shuffled(ids) {
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 今日やる分をすべてクリアした後の「おかわり」。連続日数は動かさない。
function buildDrillExtraQueue(no) {
  return shuffled(packItems(no).map(it => it.id));
}

// 復習＝卒業した文ぜんぶ（選んだものも骨組みも）。シャッフルし、上限なしで1周する。
function graduatedIds() {
  return ITEMS.filter(it => isDrillItem(it) && drillState(it.id).done).map(it => it.id);
}

// 集中して覚えたい単語: 今日クリアすべき文＝まだ卒業しておらず、今日まだ言えていないもの。
function buildMineQueue() {
  const today = todayISO();
  const todo = pickedItems()
    .filter(it => { const st = drillState(it.id); return !st.done && st.lastDay !== today; })
    .map(it => it.id);
  todo.sort((a, b) => drillState(a).streak - drillState(b).streak);
  return todo;
}
function buildMineExtraQueue() {
  return shuffled(pickedItems().filter(it => !drillState(it.id).done).map(it => it.id));
}
function mineSummary() {
  const items = pickedItems();
  const today = todayISO();
  let done = 0, clearedToday = 0;
  for (const it of items) {
    const st = drillState(it.id);
    if (st.done) done++;
    else if (st.lastDay === today) clearedToday++;
  }
  return { total: items.length, done, active: items.length - done, clearedToday,
    remaining: buildMineQueue().length };
}
// 選んだ日ごとのまとまり（新しい日が上）。
function mineGroups() {
  const g = {};
  for (const it of pickedItems()) {
    const k = pickedDay(it);
    g[k] = g[k] || { day: k, total: 0, done: 0 };
    g[k].total++;
    if (drillState(it.id).done) g[k].done++;
  }
  return Object.values(g).sort((a, b) => (a.day < b.day ? 1 : -1));
}
function shortDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${Number(m[2])}/${Number(m[3])}` : iso;
}
function buildReviewQueue() { return shuffled(graduatedIds()); }

function gradeDrill(item, ok) {
  const st = drillState(item.id);
  const today = todayISO();
  const now = Date.now();
  if (drillMode === 'review') {
    // 復習では卒業を取り消さない。取り消すとパックの完了判定が揺れてしまう。
    // 言えなければ、そのセッション中にもう一度出すだけ。
    if (ok) { st.reviewOk = (st.reviewOk || 0) + 1; }
    else {
      st.reviewNg = (st.reviewNg || 0) + 1;
      queue.splice(Math.min(DRILL_REQUEUE_GAP, queue.length), 0, item.id);
    }
    st.lastReview = now;
  } else if (ok) {
    if (st.lastDay !== today) {
      st.streak = (st.streak || 0) + 1;
      st.lastDay = today;
      if (st.streak >= DRILL_GOAL) { st.done = true; st.doneAt = now; }
    }
  } else {
    // 言えなければ振り出しに戻す。
    st.streak = 0;
    st.lastDay = '';
    // 同じセッション中に必ずもう一度出す
    queue.splice(Math.min(DRILL_REQUEUE_GAP, queue.length), 0, item.id);
  }
  st.seen = (st.seen || 0) + 1;
  drill[item.id] = st;
  saveDrill();
  recordStudy(cardShownTs ? Math.min(now - cardShownTs, CARD_TIME_CAP) : 0);
  cardShownTs = now;
}

function drillSummary() {
  const no = currentPackNo();
  const nums = packNumbers();
  const items = no ? packItems(no) : [];
  const today = todayISO();
  let done = 0, clearedToday = 0;
  for (const it of items) {
    const st = drillState(it.id);
    if (st.done) { done++; clearedToday++; continue; }
    if (st.lastDay === today) clearedToday++;
  }
  return {
    pack: no,
    title: no ? packTitle(no) : '',
    packIndex: no ? nums.indexOf(no) + 1 : nums.length,
    packCount: nums.length,
    total: items.length,
    done, clearedToday,
    remaining: no ? buildDrillQueue(no).length : 0,
    graduated: graduatedIds().length,
    coreTotal: coreItems().length,
  };
}

// レッスン前に「今日これを使う」と決めるための3文。選んだものの中から苦手な順に。
function pickThreeForToday() {
  const rest = pickedItems()
    .filter(it => !drillState(it.id).done)
    .sort((a, b) => drillState(a).streak - drillState(b).streak);
  // 卒業が進んで残りが3未満になったら、卒業ずみからも補って必ず3文出す。
  const grad = shuffled(graduatedIds()).map(id => BY_ID[id]).filter(Boolean);
  return rest.concat(grad).slice(0, 3);
}

/* ---------- 音声(TTS) ---------- */
const VOICE_KEY = 'phrasedeck.voice';
const RATE_KEY = 'phrasedeck.rate';
const MUTE_KEY = 'phrasedeck.muted';
const NOVELTY = [
  'albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'wobble',
  'good news', 'jester', 'organ', 'pipe organ', 'superstar', 'trinoids', 'whisper',
  'zarvox', 'junior', 'ralph', 'fred', 'kathy', 'deranged', 'hysterical', 'princess',
  'eddy', 'flo', 'grandma', 'grandpa', 'reed', 'rocko', 'sandy', 'shelley',
];
const PREFERRED = [
  'samantha', 'ava', 'allison', 'susan', 'siri', 'serena', 'karen',
  'daniel', 'kate', 'moira', 'tessa', 'nicky', 'aaron', 'alex', 'tom',
];

let VOICES = [];
let speechRate = parseFloat(localStorage.getItem(RATE_KEY)) || 0.95;
let muted = localStorage.getItem(MUTE_KEY) === '1';

function isNovelty(v) {
  const n = v.name.toLowerCase();
  return NOVELTY.some(bad => n.includes(bad));
}
function englishVoices() {
  return VOICES.filter(v => /^en(-|_|$)/i.test(v.lang) && !isNovelty(v));
}
function refreshVoices() {
  VOICES = ('speechSynthesis' in window) ? window.speechSynthesis.getVoices() : [];
}
function autoVoiceName() {
  const en = englishVoices();
  if (!en.length) return '';
  const score = v => {
    const n = v.name.toLowerCase();
    let s = 0;
    const idx = PREFERRED.findIndex(p => n.includes(p));
    if (idx >= 0) s += (PREFERRED.length - idx) * 10;
    if (/enhanced|premium/i.test(v.name)) s += 8;
    if (/en[-_]US/i.test(v.lang)) s += 4;
    if (v.localService) s += 2;
    if (v.default) s += 1;
    return s;
  };
  return en.slice().sort((a, b) => score(b) - score(a))[0].name;
}
function currentVoiceName() {
  const saved = localStorage.getItem(VOICE_KEY);
  if (saved && VOICES.some(v => v.name === saved)) return saved;
  return autoVoiceName();
}
function speak(text, rate) {
  if (muted) return;
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance(text, rate));
}
// 何文かを続けて読み上げる（会話を通しで聞く）。
function speakList(texts, rate) {
  if (muted) return;
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  for (const t of texts) window.speechSynthesis.speak(utterance(t, rate));
}
function utterance(text, rate) {
  if (!VOICES.length) refreshVoices();
  const u = new SpeechSynthesisUtterance(text);
  const name = currentVoiceName();
  const v = VOICES.find(x => x.name === name);
  if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = 'en-US'; }
  u.rate = rate != null ? rate : speechRate;
  u.pitch = 1.0;
  u.volume = 1.0;
  return u;
}

function renderMuteBtn() {
  const b = document.getElementById('muteBtn');
  if (!b) return;
  b.textContent = muted ? '🔇' : '🔊';
  b.classList.toggle('muted', muted);
  b.title = muted ? '音: オフ（タップでオン）' : '音: オン（タップでオフ）';
}

/* ---------- 画面遷移 ---------- */
function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.body.classList.toggle('in-modal', id === 'modalView' || id === 'modalMapView' || id === 'tbView' || id === 'verbView' || id === 'startView' || id === 'replyView');
}
function refreshTop() {
  // 徹底モード中は「このセッションの残り枚数」を出す（言えなければ増える）。
  const n = drillMode ? queue.length + (current ? 1 : 0) : dueCountAll();
  document.getElementById('dueCount').textContent = n;
}

/* ---------- カード描画 ---------- */
function nextCard() {
  revealed = false;
  while (queue.length) {
    const id = queue.shift();
    const it = BY_ID[id];
    if (!it) continue;
    current = it;
    renderCard();
    return;
  }
  renderDone();
}

// 徹底モードのカード上部：あと何日連続で言えれば卒業かを見せる。
function drillMeterHtml(id) {
  const st = drillState(id);
  if (drillMode === 'review') return `<div class="drill-meter done">復習 ─ 卒業した文</div>`;
  const dots = Array.from({ length: DRILL_GOAL }, (_, i) =>
    `<span class="dot${i < st.streak ? ' on' : ''}"></span>`).join('');
  return `<div class="drill-meter">${dots}<span class="drill-meter-label">連続 ${st.streak}/${DRILL_GOAL} 日</span></div>`;
}

function renderCard() {
  const it = current;
  cardShownTs = Date.now();
  const area = document.getElementById('cardArea');
  const diffStars = '★'.repeat(it.difficulty || 1) + '☆'.repeat(3 - (it.difficulty || 1));
  // 徹底モードのときは、テーマ名よりパック名のほうが今やっていることが分かる。
  const tag = drillMode && isPicked(it) ? `${shortDay(pickedDay(it))} に選んだ`
    : drillMode && it.theme === CORE_THEME ? (it.pack_title || it.theme) : it.theme;
  area.innerHTML = `
    <div class="card">
      <div class="card-top">
        <span class="theme-tag">${esc(tag)}<span class="type-tag">${it.type === 'word' ? '単語' : 'フレーズ'}</span></span>
        ${starBtnHtml(it.id, 'card-star')}
      </div>
      ${drillMode ? drillMeterHtml(it.id) : `<div class="difficulty">難易度 ${diffStars}</div>`}
      <div class="situation">${esc(it.situation_ja)}</div>
      <div class="prompt-ja">${esc(it.ja)}</div>
      <div id="answerZone"></div>
    </div>`;
  const star = area.querySelector('.card-star');
  if (star) wireStarBtn(star);
  renderAnswerZone();
}

function renderAnswerZone() {
  const zone = document.getElementById('answerZone');
  if (mode === 'type') return renderTypeMode(zone);
  if (mode === 'shadow') return renderShadowMode(zone);
  return renderRecallMode(zone);
}

function renderRecallMode(zone) {
  if (!revealed) {
    zone.innerHTML = `<div class="tap-hint">英語で言ってみる → タップで答え合わせ</div>`;
    zone.parentElement.onclick = () => { revealed = true; renderRecallMode(zone); };
    return;
  }
  zone.parentElement.onclick = null;
  zone.innerHTML = revealHtml(current) + gradeRowHtml();
  wireReveal(zone);
  zone.querySelectorAll('.grade-row button').forEach(b => {
    b.onclick = () => { gradeCurrent(b.dataset.g); refreshTop(); nextCard(); };
  });
  speak(current.en[0]);
}

function renderTypeMode(zone) {
  if (!revealed) {
    zone.innerHTML = `
      <div class="type-box">
        <input id="answerInput" type="text" autocapitalize="off" autocorrect="off"
               spellcheck="false" placeholder="英語で入力" />
        <button class="check-btn" id="checkBtn">答え合わせ</button>
        <div class="judge" id="judge"></div>
      </div>`;
    const input = zone.querySelector('#answerInput');
    input.focus();
    const check = () => {
      const ok = isCorrect(input.value, current.en);
      const j = zone.querySelector('#judge');
      j.textContent = ok ? '◎ 正解！' : '✕ おしい / 確認しよう';
      j.className = 'judge ' + (ok ? 'ok' : 'ng');
      revealed = true;
      setTimeout(() => {
        zone.innerHTML = revealHtml(current) + gradeRowHtml(ok);
        wireReveal(zone);
        zone.querySelectorAll('.grade-row button').forEach(b => {
          b.onclick = () => { gradeCurrent(b.dataset.g); refreshTop(); nextCard(); };
        });
        speak(current.en[0]);
      }, 700);
    };
    zone.querySelector('#checkBtn').onclick = check;
    input.onkeydown = e => { if (e.key === 'Enter') check(); };
  }
}

function renderShadowMode(zone) {
  zone.innerHTML = `
    ${revealHtml(current)}
    <div class="shadow-box">
      <button class="play" id="playBtn">▶ 手本を聞く</button>
      <button class="slow" id="slowBtn">🐢 ゆっくり</button>
    </div>
    ${gradeRowHtml()}`;
  wireReveal(zone);
  zone.querySelector('#playBtn').onclick = () => speak(current.en[0], 1.0);
  zone.querySelector('#slowBtn').onclick = () => speak(current.en[0], 0.6);
  zone.querySelectorAll('.grade-row button').forEach(b => {
    b.onclick = () => { gradeCurrent(b.dataset.g); refreshTop(); nextCard(); };
  });
  speak(current.en[0]);
}

/* ---------- 共通パーツ ---------- */
function revealHtml(it) {
  const main = it.en[0];
  const alts = it.en.slice(1);
  const related = (it.related || []).map(rid => {
    const r = BY_ID[rid];
    return r ? `<span class="chip">${esc(r.en[0])}</span>` : '';
  }).join('');
  return `
    <div class="reveal">
      <div class="en-line"><button class="spk" data-en="${esc(main)}">🔊</button><span>${esc(main)}</span></div>
      ${alts.map(a => `<div class="alt">= ${esc(a)}</div>`).join('')}
      ${it.advice_ja ? `<div class="advice">💡 ${esc(it.advice_ja)}</div>` : ''}
      ${related ? `<div class="related"><h4>関連表現</h4>${related}</div>` : ''}
      <a class="teacher-btn" href="${esc(teacherUrl(main))}" target="_blank" rel="noopener" data-en="${esc(main)}">👨‍🏫 先生に質問する</a>
    </div>`;
}
function wireReveal(zone) {
  const spk = zone.querySelector('.spk');
  if (spk) spk.onclick = (e) => { e.stopPropagation(); speak(spk.dataset.en); };
  const teacher = zone.querySelector('.teacher-btn');
  if (teacher) teacher.onclick = (e) => {
    e.stopPropagation();
    // iPhone はリンクの ?q= がアプリ側で無視されるため、確実にコピーしてから開く。
    // navigator.clipboard は非同期で、リンク遷移→フォーカス喪失でキャンセルされるため
    // iOS では同期完結する execCommand('copy') 方式を使う。preventDefault はしない。
    const en = teacher.dataset.en || '';
    const ok = copyTextSync(en);
    toast(ok ? 'フレーズをコピーしました。先生に貼り付けて送ってね' : 'コピーできませんでした。手入力してね');
  };
}

// iOS Safari/PWA でユーザー操作中に同期コピーするためのフォールバック実装。
function copyTextSync(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.contentEditable = 'true';
    ta.readOnly = false;
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    const range = document.createRange();
    range.selectNodeContents(ta);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
    // 念のため非同期 API も試す(対応ブラウザでより確実に)
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    return ok;
  } catch (_) {
    if (navigator.clipboard) { navigator.clipboard.writeText(text).catch(() => {}); return true; }
    return false;
  }
}

let toastTimer = null;
function toast(msg) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function gradeRowHtml() {
  // 徹底モードは「言えたか、言えなかったか」の2択だけ。
  // あやふや＝言えなかった、として扱わないと連続日数が意味を持たなくなる。
  if (drillMode) {
    return `
      <div class="grade-row drill">
        <button class="again" data-g="ng">言えなかった<small>今すぐまた出る</small></button>
        <button class="good" data-g="ok">言えた<small>${drillMode === 'review' ? '次へ' : '連続日数 +1'}</small></button>
      </div>`;
  }
  return `
    <div class="grade-row">
      <button class="again" data-g="again">もう一度<small>今日また</small></button>
      <button class="hard" data-g="hard">あやふや<small>翌日</small></button>
      <button class="good" data-g="good">覚えた<small>間隔をあける</small></button>
    </div>`;
}
function isCorrect(input, candidates) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  const a = norm(input);
  if (!a) return false;
  return candidates.some(c => norm(c) === a);
}
function renderDone() {
  current = null;
  const area = document.getElementById('cardArea');
  if (drillMode) { renderDrillDone(area); return; }
  if (!ITEMS.length) {
    area.innerHTML = `
      <div class="empty">
        <div class="big">📭</div>
        <div>カードがまだありません</div>
        <p style="color:var(--muted);font-size:14px;margin-top:8px;">「登録」からフレーズを追加してください。</p>
        <button class="big-btn" style="margin-top:24px" onclick="goRegister()">フレーズを登録する</button>
        <button class="big-btn secondary" style="margin-top:10px" onclick="goHome()">ホームへ</button>
      </div>`;
    refreshTop();
    return;
  }
  const studied = todayStudiedIds().length;
  const label = studied ? '今日の単語をもう一周（おかわり）' : '自由に練習する';
  area.innerHTML = `
    <div class="empty">
      <div class="big">🎉</div>
      <div>今のセットは完了！</div>
      <p style="color:var(--muted);font-size:14px;margin-top:8px;">
        またあとで開くと、忘れかけた頃のカードが出てきます。</p>
      <button class="big-btn" style="margin-top:24px" onclick="goExtra()">${label}</button>
      <button class="big-btn secondary" style="margin-top:10px" onclick="goHome()">ホームへ</button>
    </div>`;
  refreshTop();
}

function renderDrillDone(area) {
  if (drillMode === 'review') { renderReviewDone(area); return; }
  if (drillMode === 'mine') { renderMineDone(area); return; }
  const s = drillSummary();
  // このセッションでパックを終わらせたか（終わらせると currentPackNo が次へ動く）
  const cleared = drillPackNo && s.pack !== drillPackNo;
  const total = cleared ? packItems(drillPackNo).length : s.total;
  const done = cleared ? total : s.done;
  const pct = total ? Math.round(done / total * 100) : 0;
  let msg;
  if (cleared && s.pack) {
    msg = `次は「${esc(packTitle(s.pack))}」が開きました。ホームから始められます。`;
  } else if (cleared) {
    msg = '用意してあるパックはこれで全部です。新しいパックは準備中。復習で回し続けてください。';
  } else {
    msg = '明日また開くと、連続日数の続きが積み上がります。';
  }
  area.innerHTML = `
    <div class="empty">
      <div class="big">${cleared ? '🏆' : '✅'}</div>
      <div>${cleared ? `「${esc(packTitle(drillPackNo))}」${total}文すべて卒業！` : '今日の分は終わり'}</div>
      <p style="color:var(--muted);font-size:14px;margin-top:8px;">
        卒業 ${done}/${total} 文。${msg}</p>
      <div class="bar" style="margin:16px auto;max-width:280px"><span style="width:${pct}%"></span></div>
      ${cleared ? '' : `<button class="big-btn" style="margin-top:16px" onclick="goDrillExtra()">もう一周する（おかわり）</button>`}
      <button class="big-btn${cleared ? '' : ' secondary'}" style="margin-top:${cleared ? 16 : 10}px" onclick="goHome()">ホームへ</button>
    </div>`;
  refreshTop();
}

function renderMineDone(area) {
  const s = mineSummary();
  const allDone = !s.active;
  const pct = s.total ? Math.round(s.done / s.total * 100) : 0;
  area.innerHTML = `
    <div class="empty">
      <div class="big">${allDone ? '🏆' : '✅'}</div>
      <div>${allDone ? '選んだフレーズをすべて卒業！' : '今日の分は終わり'}</div>
      <p style="color:var(--muted);font-size:14px;margin-top:8px;">
        卒業 ${s.done}/${s.total} 文。${allDone
          ? '次のレッスンのあとで、また Claude と選んでください。'
          : '明日また開くと、連続日数の続きが積み上がります。'}</p>
      <div class="bar" style="margin:16px auto;max-width:280px"><span style="width:${pct}%"></span></div>
      ${allDone ? '' : `<button class="big-btn" style="margin-top:16px" onclick="goMineExtra()">もう一周する（おかわり）</button>`}
      <button class="big-btn${allDone ? '' : ' secondary'}" style="margin-top:${allDone ? 16 : 10}px" onclick="goHome()">ホームへ</button>
    </div>`;
  refreshTop();
}

function renderReviewDone(area) {
  const n = graduatedIds().length;
  area.innerHTML = `
    <div class="empty">
      <div class="big">🎉</div>
      <div>復習を一周しました</div>
      <p style="color:var(--muted);font-size:14px;margin-top:8px;">
        卒業ずみ ${n} 文。何度でも回せます。</p>
      <button class="big-btn" style="margin-top:24px" onclick="startReview()">もう一周する</button>
      <button class="big-btn secondary" style="margin-top:10px" onclick="goHome()">ホームへ</button>
    </div>`;
  refreshTop();
}

/* ---------- ホーム ---------- */
function renderVoiceUI() {
  refreshVoices();
  const sel = document.getElementById('voiceSelect');
  if (!sel) return;
  const en = englishVoices();
  if (!en.length) {
    sel.innerHTML = '<option>（この端末で英語音声が見つかりません）</option>';
    return;
  }
  const cur = currentVoiceName();
  sel.innerHTML = en.map(v =>
    `<option value="${esc(v.name)}"${v.name === cur ? ' selected' : ''}>${esc(v.name + ' (' + v.lang + ')')}</option>`
  ).join('');
  const rate = document.getElementById('rateRange');
  const rateVal = document.getElementById('rateVal');
  rate.value = String(speechRate);
  rateVal.textContent = Number(speechRate).toFixed(2);
  sel.onchange = () => {
    localStorage.setItem(VOICE_KEY, sel.value);
    speak('This is the voice for your phrase cards.');
  };
  rate.oninput = () => {
    speechRate = parseFloat(rate.value);
    rateVal.textContent = speechRate.toFixed(2);
    localStorage.setItem(RATE_KEY, String(speechRate));
  };
  document.getElementById('voiceTestBtn').onclick =
    () => speak('It’s been a while. Have you tried peaches from Yamanashi?');
}

// ホーム一番上「集中して覚えたい単語」。骨組みパックの枠（drillBox）は出さない。
function renderMineHome() {
  const s = mineSummary();
  const bar = document.getElementById('mineBar');
  const start = document.getElementById('startMineBtn');
  const pickBtn = document.getElementById('drillPickBtn');
  const hint = document.getElementById('mineHint');
  document.getElementById('drillPick').innerHTML = '';
  const lpBtn = document.getElementById('minePickBtn');
  const candN = LESSONS.reduce((n, l) => n + (l.items || []).length, 0);
  lpBtn.hidden = !candN;
  if (candN) {
    const newest = LESSONS.reduce((a, l) => (!a || l.date > a.date ? l : a), null);
    lpBtn.textContent = `＋ レッスンから選ぶ（最新 ${shortDay(newest.date)}）`;
  }
  if (!s.total) {
    document.getElementById('mineCount').textContent = '';
    bar.parentElement.hidden = true;
    hint.textContent = 'GABA のレッスンのたびに、覚えたい単語・フレーズを 5 つほど選んでここに入れます。下の「レッスンから選ぶ」を押してください。';
    start.hidden = true; pickBtn.hidden = true;
  } else {
    bar.parentElement.hidden = false;
    document.getElementById('mineCount').textContent = `卒業 ${s.done}/${s.total}`;
    bar.style.width = Math.round(s.done / s.total * 100) + '%';
    if (!s.active) {
      hint.textContent = '選んだものは全部卒業しました。「レッスンから選ぶ」で、次に覚えたいものを足してください。';
      start.hidden = true;
    } else {
      hint.textContent = s.remaining
        ? `今日やる分が ${s.remaining} 文あります。3日続けて言えたら卒業です。`
        : `今日の分は終わりました。明日また続きをやりましょう。`;
      start.hidden = false;
      start.textContent = s.remaining ? `集中して覚える（今日 ${s.remaining} 文）` : `もう一周する（${s.active} 文）`;
    }
    pickBtn.hidden = !s.active;
  }
  document.getElementById('mineGroups').innerHTML = mineGroups().map(g => `
    <div class="mine-group"><span>${esc(shortDay(g.day))} に選んだ ${g.total} 文</span>
      <span class="meta">卒業 ${g.done}</span></div>`).join('');
}

// レッスンから選ぶ画面。行を押すと選ぶ／もう一度押すと外す。
function lessonPickedCount(l) { return (l.items || []).filter(it => PICKS[it.id]).length; }
function openLessonPick() {
  showView('pickView');
  renderLessonPick();
  window.scrollTo(0, 0);
}
function renderLessonPick() {
  const area = document.getElementById('pickArea');
  const lessons = LESSONS.slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!lessons.length) {
    area.innerHTML = '<p class="hint">レッスンの記録が読み込めていません。通信のある場所で開き直してください。</p>';
    return;
  }
  area.innerHTML = lessons.map(l => `
    <div class="lp-lesson">
      <div class="lp-head"><span>${esc(shortDay(l.date))} のレッスン（#${esc(String(l.no))}）</span>
        <span class="meta" data-lp-count="${esc(String(l.no))}"></span></div>
      ${(l.items || []).map(it => `
        <button class="lp-row${PICKS[it.id] ? ' on' : ''}" data-id="${esc(it.id)}" data-no="${esc(String(l.no))}">
          <span class="lp-mark"></span>
          <span class="lp-text">
            <span class="lp-en">${it.type === 'word' ? '<span class="lp-word">単語</span>' : ''}${esc(it.en[0])}</span>
            <span class="lp-ja">${esc(it.ja)}</span>
          </span>
        </button>`).join('')}
    </div>`).join('') + `
    <div class="lp-foot"><button class="big-btn" id="lpDoneBtn"></button></div>`;
  area.querySelectorAll('.lp-row').forEach(b => {
    b.onclick = () => {
      const id = b.dataset.id;
      if (PICKS[id]) delete PICKS[id]; else PICKS[id] = todayISO();
      savePicks();
      rebuildItems();
      b.classList.toggle('on', !!PICKS[id]);
      updateLessonPickCounts();
    };
  });
  document.getElementById('lpDoneBtn').onclick = goHome;
  updateLessonPickCounts();
}
function updateLessonPickCounts() {
  let all = 0;
  for (const l of LESSONS) {
    const n = lessonPickedCount(l);
    all += n;
    const el = document.querySelector(`[data-lp-count="${l.no}"]`);
    if (el) el.textContent = n ? `${n} 個 選んだ` : '';
  }
  const done = document.getElementById('lpDoneBtn');
  if (done) done.textContent = all ? `選び終わった（${all} 個）` : 'ホームへ戻る';
}

// 卒業した文を貯めておく箱。パックをまたいで、いつでも全部やれる。
function renderReviewHome(s) {
  const box = document.getElementById('reviewBox');
  if (!box) return;
  const n = s.graduated;
  if (!n) { box.hidden = true; return; }
  box.hidden = false;
  document.getElementById('reviewCount').textContent = `${n} 文`;
  document.getElementById('reviewHint').textContent =
    `これまでに卒業した ${n} 文を、ランダムに全部出します。`;
  document.getElementById('startReviewBtn').textContent = `復習する（${n}文）`;
}

// レッスン直前に「今日はこれを使う」と決めるための3文。
function renderDrillPick() {
  const zone = document.getElementById('drillPick');
  const three = pickThreeForToday();
  if (!three.length) { zone.innerHTML = ''; return; }
  zone.innerHTML = `
    <div class="pick-card">
      <h4>次のレッスンで、この3文を必ず使う</h4>
      ${three.map(it => `
        <div class="pick-row">
          <div class="pick-en">${esc(it.en[0])}</div>
          <div class="pick-ja">${esc(it.ja)}</div>
        </div>`).join('')}
      <button class="link-btn" id="pickCopyBtn">3文をコピーする</button>
      <p class="hint">レッスンが終わったら、先生のメモにこの3文が出てきたか見てください。
        また書かれていたら、まだ身についていないということです。</p>
    </div>`;
  document.getElementById('pickCopyBtn').onclick = () => {
    const ok = copyTextSync(three.map(it => `${it.en[0]}  （${it.ja}）`).join('\n'));
    toast(ok ? '3文をコピーしました' : 'コピーできませんでした');
  };
}

function renderHome() {
  refreshTop();
  renderVoiceUI();
  renderTbHome();
  renderMineHome();
  renderReviewHome({ graduated: graduatedIds().length });
  renderModalHome();
  renderVerbHome();
  renderStartHome();
  renderReplyHome();

  const themes = {};
  for (const it of ITEMS) {
    if (isDrillItem(it)) continue;   // 専用の枠が上にあるので重複させない
    const t = it.theme || 'その他';
    themes[t] = themes[t] || { total: 0, learned: 0 };
    themes[t].total++;
    const s = srs[it.id];
    if (s && s.box >= 3) themes[t].learned++;
  }
  const tl = document.getElementById('themeList');
  tl.innerHTML = Object.entries(themes).map(([t, v]) => `
    <button class="theme-card" data-theme="${esc(t)}">
      <span>${esc(t)}</span>
      <span class="meta">${v.learned}/${v.total} 定着</span>
    </button>`).join('');
  tl.querySelectorAll('.theme-card').forEach(b => {
    b.onclick = () => startSession(b.dataset.theme);
  });

  const total = ITEMS.length;
  const seen = Object.keys(srs).length;
  const learned = Object.values(srs).filter(s => s.box >= 3).length;
  const pct = total ? Math.round(learned / total * 100) : 0;
  document.getElementById('statsBox').innerHTML = `
    全 ${total} 件中<br>学習開始: ${seen} 件<br>
    定着(箱3以上): ${learned} 件 (${pct}%)
    <div class="bar"><span style="width:${pct}%"></span></div>`;

  const keyInput = document.getElementById('apiKeyInput');
  keyInput.value = getApiKey();
  keyInput.onchange = () => setApiKey(keyInput.value.trim());
}

/* ---------- 学習の記録（グラフ） ---------- */
let statsDays = 14;   // 14 | 30

function isoOf(t) {
  const d = new Date(t);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 今日から過去 n 日分の系列(古い→新しい)
function dailySeries(n) {
  const base = todayStart();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const t = base - i * DAY;
    const d = new Date(t);
    const rec = daily[isoOf(t)] || { reviews: 0, ms: 0 };
    out.push({
      t,
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      dow: d.getDay(),
      reviews: rec.reviews,
      min: rec.ms / 60000,
    });
  }
  return out;
}

// 1本の棒グラフ。values は数値配列。fmt は棒上のラベル整形。
function barChartHtml(title, series, getVal, fmt, color) {
  const vals = series.map(getVal);
  const max = Math.max(1, ...vals);
  const showNums = series.length <= 14;
  const cols = series.map((d, i) => {
    const v = vals[i];
    const h = v > 0 ? Math.max(4, Math.round(v / max * 100)) : 0;
    const today = i === series.length - 1;
    const weekend = d.dow === 0 || d.dow === 6;
    const numHtml = showNums ? `<div class="cbar-num">${v > 0 ? fmt(v) : ''}</div>` : '';
    const lab = showNums || i % 5 === 0 ? d.label : '';
    return `<div class="cbar-col${today ? ' today' : ''}">
        ${numHtml}
        <div class="cbar-track"><div class="cbar" style="height:${h}%;background:${v > 0 ? color : 'var(--panel2)'}"></div></div>
        <div class="cbar-x${weekend ? ' we' : ''}">${lab}</div>
      </div>`;
  }).join('');
  return `<div class="chart">
      <div class="chart-title">${title}</div>
      <div class="chart-bars">${cols}</div>
    </div>`;
}

function goStats() {
  showView('statsView');
  renderStats();
}

function renderStats() {
  document.querySelectorAll('#statsRangeSwitch button').forEach(b =>
    b.classList.toggle('active', Number(b.dataset.days) === statsDays));
  const area = document.getElementById('statsArea');
  const series = dailySeries(statsDays);
  const totalRev = series.reduce((a, d) => a + d.reviews, 0);
  const totalMin = series.reduce((a, d) => a + d.min, 0);
  const activeDays = series.filter(d => d.reviews > 0).length;

  if (totalRev === 0) {
    area.innerHTML = `<div class="empty">
        <div class="big">📊</div>
        <div>まだ記録がありません</div>
        <p style="color:var(--muted);font-size:14px;margin-top:8px;">
          学習すると、その日から日別の回数と時間がここに貯まります。</p>
      </div>`;
    return;
  }

  const fmtMin = m => m >= 1 ? String(Math.round(m)) : (m > 0 ? '·' : '');
  area.innerHTML = `
    <div class="stats-summary">
      <div class="ss-item"><span class="ss-num">${totalRev}</span><span class="ss-lab">回</span></div>
      <div class="ss-item"><span class="ss-num">${Math.round(totalMin)}</span><span class="ss-lab">分</span></div>
      <div class="ss-item"><span class="ss-num">${activeDays}</span><span class="ss-lab">日</span></div>
    </div>
    <p class="hint">直近 ${statsDays} 日の合計（回数 / 学習時間 / 学習した日数）</p>
    ${barChartHtml('日別 回数（回）', series, d => d.reviews, v => String(v), 'var(--accent)')}
    ${barChartHtml('日別 学習時間（分）', series, d => d.min, fmtMin, 'var(--good)')}`;
}

/* ---------- 一覧（ながめる用） ---------- */
const LIST_PAGE_SIZE = 10;
let listMode = 'recent';    // 'recent' | 'group'
let listPage = 0;

function goList() {
  showView('listView');
  listMode = 'recent';
  listPage = 0;
  renderList();
}

function goStar() {
  showView('listView');
  listMode = 'star';
  listPage = 0;
  renderList();
}

function renderList() {
  document.querySelectorAll('#listModeSwitch button').forEach(b =>
    b.classList.toggle('active', b.dataset.listmode === listMode));
  if (listMode === 'group') renderListGroup();
  else if (listMode === 'star') renderListStar();
  else renderListRecent();
}

function emptyListHtml() {
  return `<div class="empty"><div class="big">📭</div><div>まだフレーズがありません</div></div>`;
}

// 1行: 英語(main) + 日本語 のみ。タップで lr-detail を開く。
function listRowHtml(it) {
  const main = (it.en && it.en[0]) || '';
  return `
    <div class="list-row" data-id="${esc(it.id)}">
      <div class="lr-head">
        <button class="spk" data-en="${esc(main)}">🔊</button>
        <div class="lr-text">
          <div class="lr-en">${esc(main)}</div>
          <div class="lr-ja">${esc(it.ja)}</div>
        </div>
        ${starBtnHtml(it.id)}
      </div>
      <div class="lr-detail" hidden></div>
    </div>`;
}

function listDetailHtml(it) {
  const alts = (it.en || []).slice(1).map(a => `<div class="alt">= ${esc(a)}</div>`).join('');
  return `
    ${alts}
    ${it.advice_ja ? `<div class="advice">💡 ${esc(it.advice_ja)}</div>` : ''}
    <div class="lr-meta">${esc(it.theme)} ・ ${it.type === 'word' ? '単語' : 'フレーズ'} ・ 難易度${it.difficulty || 1}</div>`;
}

function wireListRows(container) {
  container.querySelectorAll('.list-row').forEach(row => {
    const it = BY_ID[row.dataset.id];
    if (!it) return;
    const detail = row.querySelector('.lr-detail');
    row.querySelector('.lr-head').onclick = () => {
      if (detail.hidden) {
        detail.innerHTML = listDetailHtml(it);
        detail.hidden = false;
        row.classList.add('open');
      } else {
        detail.hidden = true;
        row.classList.remove('open');
      }
    };
    const spk = row.querySelector('.spk');
    spk.onclick = (e) => { e.stopPropagation(); speak(spk.dataset.en); };
    const star = row.querySelector('.star-btn');
    if (star) wireStarBtn(star, () => { if (listMode === 'star') renderList(); });
  });
}

// 新しい順の配列を 10件ずつページ送りで描画（最新順 / ★だけ で共用）
function renderListPaged(all) {
  const area = document.getElementById('listArea');
  const pages = Math.max(1, Math.ceil(all.length / LIST_PAGE_SIZE));
  listPage = Math.min(Math.max(0, listPage), pages - 1);
  const start = listPage * LIST_PAGE_SIZE;
  const slice = all.slice(start, start + LIST_PAGE_SIZE);
  area.innerHTML =
    slice.map(listRowHtml).join('') +
    `<div class="pager">
       <button class="pg-btn" id="pgPrev"${listPage === 0 ? ' disabled' : ''}>← 前の10件</button>
       <span class="pg-pos">${listPage + 1} / ${pages}（全${all.length}件）</span>
       <button class="pg-btn" id="pgNext"${listPage >= pages - 1 ? ' disabled' : ''}>次の10件 →</button>
     </div>`;
  wireListRows(area);
  const prev = document.getElementById('pgPrev');
  const next = document.getElementById('pgNext');
  if (prev) prev.onclick = () => { listPage--; renderList(); window.scrollTo(0, 0); };
  if (next) next.onclick = () => { listPage++; renderList(); window.scrollTo(0, 0); };
}

// 最新順（ITEMS は末尾が最新）
function renderListRecent() {
  const all = ITEMS.slice().reverse();
  if (!all.length) { document.getElementById('listArea').innerHTML = emptyListHtml(); return; }
  renderListPaged(all);
}

// ★を付けたものだけ（新しい順）
function renderListStar() {
  const all = ITEMS.filter(it => isStarred(it.id)).reverse();
  if (!all.length) {
    document.getElementById('listArea').innerHTML =
      `<div class="empty">
         <div class="big">☆</div>
         <div>★を付けたフレーズがありません</div>
         <p style="font-size:14px;margin-top:8px;">一覧やカードの ☆ をタップすると、ここに集まります。</p>
       </div>`;
    return;
  }
  renderListPaged(all);
}

// テーマごと（各グループ内も新しい順）。見出しタップで開閉。
function renderListGroup() {
  const area = document.getElementById('listArea');
  if (!ITEMS.length) { area.innerHTML = emptyListHtml(); return; }
  const groups = {};
  for (const it of ITEMS) {
    const t = it.theme || 'その他';
    (groups[t] = groups[t] || []).push(it);
  }
  const order = THEMES.filter(t => groups[t])
    .concat(Object.keys(groups).filter(t => !THEMES.includes(t)));
  area.innerHTML = order.map(t => {
    const rows = groups[t].slice().reverse().map(listRowHtml).join('');
    return `
      <div class="list-group">
        <button class="lg-head" data-theme="${esc(t)}">
          <span>${esc(t)}</span>
          <span class="lg-count">${groups[t].length}件 ▾</span>
        </button>
        <div class="lg-body" hidden>${rows}</div>
      </div>`;
  }).join('');
  area.querySelectorAll('.lg-head').forEach(h => {
    h.onclick = () => {
      const body = h.nextElementSibling;
      const open = body.hidden;
      body.hidden = !open;
      h.classList.toggle('open', open);
    };
  });
  wireListRows(area);
}

/* ---------- 登録 (Claude API でエンリッチ) ---------- */
function splitInput(raw) {
  // ｜(全角) と |(半角) と改行で分割
  return raw.replace(/\n/g, '|').split(/[|｜]/).map(s => s.trim()).filter(Boolean);
}

// 1つの入力欄を「単語」「フレーズ」見出しで振り分ける。
// 見出しが無いときは全体をフレーズ扱い。
function parseCombined(raw) {
  const buf = { words: [], phrases: [] };
  let section = 'phrases';
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (/^(単語|words?)[ 　]*[:：]?$/i.test(t)) { section = 'words'; continue; }
    if (/^(フレーズ|phrases?)[ 　]*[:：]?$/i.test(t)) { section = 'phrases'; continue; }
    buf[section].push(...splitInput(t));
  }
  return buf;
}
function slugify(text) {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 40) || 'item';
}
function normEn(s) {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
}

const ENRICH_TOOL = {
  name: 'save_items',
  description: '英語の単語・フレーズを学習カード用に構造化して返す',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            en: { type: 'array', items: { type: 'string' },
              description: '英語表現。先頭は入力された表現を一字一句そのまま。'
                + "'/' や '(...)' で入力に書かれた言い換え・補足だけを完全な形に展開して2番目以降に加える。"
                + '入力に無い言い換えを作って加えない。' },
            ja: { type: 'string', description: '自然な日本語訳' },
            situation_ja: { type: 'string', description: 'この表現が出てくる具体的な場面(日本語, 30字以内目安)' },
            theme: { type: 'string', enum: THEMES, description: "最も近いテーマ。なければ '一般表現'。" },
            difficulty: { type: 'integer', minimum: 1, maximum: 3, description: '1=易 2=中 3=難' },
            advice_ja: { type: 'string',
              description: '覚える/使うためのアドバイス(日本語, 60〜130字)。'
                + '前半に文法・語法の要点や「一般的には〜とも言う」という言い換えの紹介、'
                + '後半に「この後こう続けると会話が伸びる」という'
                + '具体的な一言を英文＋日本語訳で必ず入れる。'
                + '例: 続けて It was better than I expected.(思ったよりよかった) と足す。'
                + '他のカードを番号で指さず、英文そのものを書くこと。' },
            related_hint: { type: 'array', items: { type: 'string' },
              description: 'この表現と関連が深い他の英語表現(英文そのまま)。' },
          },
          required: ['en', 'ja', 'situation_ja', 'theme', 'difficulty', 'advice_ja'],
        },
      },
    },
    required: ['items'],
  },
};

const SYSTEM_PROMPT =
  'あなたは日本人英語学習者のための教材エディタです。与えられた英単語・英フレーズを単語帳カード用に構造化します。' +
  '入力された表現は本人が英会話レッスンで実際に教わったものです。en 配列の先頭には入力の表現を一字一句そのまま置き、' +
  '別の言い方に書き換えたり、より自然な形に直したり、順番を入れ替えたりしないでください。' +
  "'/' や '(...)' で入力に示された言い換え・補足だけは、意味を保って自然な完全文/句に展開し2番目以降に入れてください。" +
  '「一般的にはこう言う」という言い換えの紹介や、続け方の提案は advice_ja に書きます。' +
  '翻訳は直訳すぎず自然に。situation_ja はその表現を実際に使う場面を簡潔に。';

async function callAnthropic(apiKey, words, phrases) {
  const payload = { words, phrases, themes: THEMES };
  const user =
    '次の単語(words)とフレーズ(phrases)をカード化してください。' +
    'words は type=word、phrases は type=phrase として扱える形で、入力された順に items を返してください。\n\n' +
    JSON.stringify(payload, null, 2);
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      tools: [ENRICH_TOOL],
      tool_choice: { type: 'tool', name: 'save_items' },
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error?.message || ''; } catch {}
    throw new Error(`API ${res.status} ${detail}`);
  }
  const json = await res.json();
  const block = (json.content || []).find(b => b.type === 'tool_use' && b.name === 'save_items');
  if (!block) throw new Error('構造化結果が返りませんでした');
  const items = block.input.items;
  if (!items || !items.length) {
    // 出力上限で途中で切れた等
    throw new Error(`結果を受け取れませんでした (stop_reason=${json.stop_reason})。一度に入れる件数を減らしてください。`);
  }
  return items;
}

function todayISO() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function finalizeItems(rawItems, nWords) {
  // 既存(ITEMS)に加えて、まだ保存していないプレビュー分(pendingItems)とも
  // ID衝突・関連付けが噛み合うようにする(「1つずつ」で積むため)。
  const prior = ITEMS.concat(pendingItems || []);
  const used = new Set(prior.map(it => it.id));
  const enIndex = {};
  prior.forEach(it => (it.en || []).forEach(e => { enIndex[normEn(e)] = it.id; }));

  const out = rawItems.map((it, i) => {
    const type = i < nWords ? 'word' : 'phrase';
    const prefix = type === 'word' ? 'w' : 'p';
    let base = `${prefix}-${slugify((it.en && it.en[0]) || 'item')}`;
    let id = base, n = 2;
    while (used.has(id)) { id = `${base}-${n}`; n++; }
    used.add(id);
    (it.en || []).forEach(e => { if (!(normEn(e) in enIndex)) enIndex[normEn(e)] = id; });
    return { ...it, id, type };
  });

  out.forEach(it => {
    const related = [];
    for (const hint of (it.related_hint || [])) {
      const rid = enIndex[normEn(hint)];
      if (rid && rid !== it.id && !related.includes(rid)) related.push(rid);
    }
    delete it.related_hint;
    it.related = related;
    it.added = todayISO();
    if (!Array.isArray(it.en)) it.en = [String(it.en)];
  });
  return out;
}

let pendingItems = null;

async function runEnrich() {
  const status = document.getElementById('registerStatus');
  const apiKey = getApiKey();
  if (!apiKey) {
    status.className = 'status err';
    status.textContent = 'ホーム → 設定 で Anthropic APIキーを入れてください。';
    return;
  }
  const { words, phrases } = parseCombined(document.getElementById('comboInput').value);
  if (!words.length && !phrases.length) {
    status.className = 'status err';
    status.textContent = '単語かフレーズを入力してください。';
    return;
  }
  status.className = 'status';
  status.textContent = `Claude (${MODEL}) で ${words.length + phrases.length} 件をエンリッチ中…`;
  document.getElementById('enrichBtn').disabled = true;
  // まとめて貼り付けは置き換え。既存のプレビューはクリアしてから生成。
  pendingItems = null;
  try {
    const raw = await callAnthropic(apiKey, words, phrases);
    pendingItems = finalizeItems(raw, words.length);
    status.className = 'status ok';
    status.textContent = `${pendingItems.length} 件を生成しました。内容を確認して保存してください。`;
    renderPreview();
  } catch (e) {
    status.className = 'status err';
    status.textContent = 'エラー: ' + e.message;
  } finally {
    document.getElementById('enrichBtn').disabled = false;
  }
}

/* 「1つずつ」モード: 種類を選んで英語を1件入力 → エンリッチして
   プレビュー(pendingItems)に積む。続けて入力できる。 */
let singleType = 'word';

async function runSingleEnrich() {
  const status = document.getElementById('registerStatus');
  const apiKey = getApiKey();
  if (!apiKey) {
    status.className = 'status err';
    status.textContent = 'ホーム → 設定 で Anthropic APIキーを入れてください。';
    return;
  }
  const input = document.getElementById('singleInput');
  const val = input.value.trim();
  if (!val) {
    status.className = 'status err';
    status.textContent = '単語かフレーズを入力してください。';
    return;
  }
  const words = singleType === 'word' ? [val] : [];
  const phrases = singleType === 'phrase' ? [val] : [];
  status.className = 'status';
  status.textContent = `Claude (${MODEL}) でエンリッチ中…`;
  const btn = document.getElementById('singleAddBtn');
  btn.disabled = true;
  try {
    const raw = await callAnthropic(apiKey, words, phrases);
    const items = finalizeItems(raw, words.length);
    pendingItems = (pendingItems || []).concat(items);
    status.className = 'status ok';
    status.textContent = `追加しました（プレビュー ${pendingItems.length} 件）。続けて入力するか、下で保存してください。`;
    input.value = '';
    input.focus();
    renderPreview();
  } catch (e) {
    status.className = 'status err';
    status.textContent = 'エラー: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

function setRegMode(m) {
  document.querySelectorAll('#regModeSwitch button').forEach(b =>
    b.classList.toggle('active', b.dataset.regmode === m));
  document.getElementById('comboPanel').hidden = (m !== 'combo');
  document.getElementById('singlePanel').hidden = (m !== 'single');
}

function renderPreview() {
  const area = document.getElementById('previewArea');
  if (!pendingItems || !pendingItems.length) { area.innerHTML = ''; return; }
  area.innerHTML = pendingItems.map(it => `
    <div class="preview-card">
      <div class="pc-head">${it.type === 'word' ? '単語' : 'フレーズ'} ・ ${esc(it.theme)} ・ 難易度${it.difficulty}</div>
      <div class="pc-en">${esc(it.en.join(' / '))}</div>
      <div class="pc-ja">${esc(it.ja)}</div>
      <div class="pc-sit">場面: ${esc(it.situation_ja)}</div>
      <div class="pc-adv">💡 ${esc(it.advice_ja || '')}</div>
    </div>`).join('') +
    `<button class="big-btn" id="saveItemsBtn">この内容で保存（端末内）</button>`;
  document.getElementById('saveItemsBtn').onclick = saveItems;
}

function saveItems() {
  if (!pendingItems || !pendingItems.length) return;
  DECK = DECK.concat(pendingItems);
  saveDeck();
  rebuildItems();
  pendingItems = null;
  document.getElementById('comboInput').value = '';
  document.getElementById('previewArea').innerHTML = '';
  const status = document.getElementById('registerStatus');
  status.className = 'status ok';
  status.textContent = `保存しました。合計 ${ITEMS.length} 件。`;
  document.getElementById('verLine').textContent =
    `収録 ${ITEMS.length} 件（うち追加 ${DECK.length} 件）`;
}

/* ---------- セッション/遷移 ---------- */
function startSession(theme) {
  drillMode = false;
  sessionTheme = theme || null;
  queue = buildQueue(sessionTheme);
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}

function startExtra() {
  drillMode = false;
  queue = buildExtraQueue(sessionTheme);
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}

function startDrill() {
  const no = currentPackNo();
  if (!no) return;
  drillMode = 'pack';
  drillPackNo = no;
  sessionTheme = CORE_THEME;
  queue = buildDrillQueue(no);
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}
function goDrillExtra() {
  const no = drillPackNo || currentPackNo();
  if (!no) return;
  drillMode = 'pack';
  drillPackNo = no;
  queue = buildDrillExtraQueue(no);
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}
function startMine() {
  drillMode = 'mine';
  drillPackNo = 0;
  sessionTheme = null;
  queue = buildMineQueue();
  if (!queue.length) queue = buildMineExtraQueue();   // 今日の分が済んでいれば、おかわり
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}
function goMineExtra() {
  drillMode = 'mine';
  queue = buildMineExtraQueue();
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}
function startReview() {
  drillMode = 'review';
  drillPackNo = 0;
  sessionTheme = CORE_THEME;
  queue = buildReviewQueue();
  showView('studyView');
  if (!queue.length) { renderDone(); return; }
  nextCard();
}
function goHome() { drillMode = false; drillPackNo = 0; clearTimeout(mAutoTimer); mcur = null; vcur = null; scur = null; tbRun = null; tbChain = []; rRun = null; rChain = []; ycur = null; showView('homeView'); renderHome(); }
function goRegister() {
  showView('registerView');
  pendingItems = null;
  document.getElementById('registerStatus').textContent = '';
  document.getElementById('registerStatus').className = 'status';
  document.getElementById('previewArea').innerHTML = '';
  const si = document.getElementById('singleInput');
  if (si) si.value = '';
}

/* ---------- ユーティリティ ---------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ---------- バックアップ / 復元 ---------- */
// フレーズ(DECK)と進捗(srs)と音声設定をまとめる。APIキーは含めない。
function buildBackup() {
  return {
    app: 'phrasedeck',
    version: 1,
    exportedAt: new Date().toISOString(),
    deck: DECK,
    srs: srs,
    stars: [...STARS],
    daily: daily,
    drill: drill,
    picks: PICKS,
    modal: mstat,
    verb: vstat,
    start: sstat,
    reply: rstat,
    textbook: TB,
    tbstat: tbstat,
    settings: {
      voice: localStorage.getItem(VOICE_KEY) || '',
      rate: localStorage.getItem(RATE_KEY) || '',
    },
  };
}

// iPhone では共有シート(→「ファイルに保存」で iCloud Drive)に出す。
// 非対応環境ではダウンロードにフォールバック。
async function doBackup() {
  const text = JSON.stringify(buildBackup(), null, 2);
  const fname = `phrasedeck-backup-${todayISO()}.json`;
  const file = new File([text], fname, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'フレーズデッキ バックアップ' }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; /* それ以外は下へ */ }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = fname;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// バックアップ(または Mac の phrases.json)を適用。今の内容に上書き。
function applyBackup(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('壊れたファイルです');
  const deck = Array.isArray(obj.deck) ? obj.deck
    : (Array.isArray(obj.items) ? obj.items
      : (Array.isArray(obj) ? obj : null));
  if (!Array.isArray(deck)) throw new Error('フレーズが見つかりませんでした');
  DECK = deck; saveDeck();
  if (obj.srs && typeof obj.srs === 'object') { srs = obj.srs; saveSrs(); }
  if (Array.isArray(obj.stars)) { STARS = new Set(obj.stars); saveStars(); }
  if (obj.daily && typeof obj.daily === 'object') { daily = obj.daily; saveDaily(); }
  if (obj.drill && typeof obj.drill === 'object') { drill = obj.drill; saveDrill(); }
  if (obj.picks && typeof obj.picks === 'object') { PICKS = obj.picks; savePicks(); }
  if (obj.textbook && Array.isArray(obj.textbook.lessons)) { TB = obj.textbook; saveTextbook(); }
  if (obj.tbstat && typeof obj.tbstat === 'object') { tbstat = normTbStat(obj.tbstat); saveTbStat(); }
  if (obj.modal && typeof obj.modal === 'object') { mstat = obj.modal; if (!mstat.items) mstat.items = {}; if (!Array.isArray(mstat.sessions)) mstat.sessions = []; saveModalStat(); }
  if (obj.verb && typeof obj.verb === 'object') { vstat = obj.verb; if (!vstat.items) vstat.items = {}; if (!Array.isArray(vstat.sessions)) vstat.sessions = []; if (!vstat.days) vstat.days = {}; saveVerbStat(); }
  if (obj.start && typeof obj.start === 'object') { sstat = obj.start; if (!sstat.items) sstat.items = {}; if (!Array.isArray(sstat.sessions)) sstat.sessions = []; if (!sstat.days) sstat.days = {}; saveStartStat(); }
  if (obj.reply && typeof obj.reply === 'object') { rstat = obj.reply; if (!rstat.talks) rstat.talks = {}; if (!rstat.day) rstat.day = {}; if (!rstat.cards) rstat.cards = {}; if (!rstat.cdays) rstat.cdays = {}; saveReplyStat(); }
  if (obj.settings) {
    if (obj.settings.voice) localStorage.setItem(VOICE_KEY, obj.settings.voice);
    if (obj.settings.rate) { localStorage.setItem(RATE_KEY, obj.settings.rate); speechRate = parseFloat(obj.settings.rate) || speechRate; }
  }
  // 復元後はシードのマイグレーションを走らせない
  localStorage.setItem('phrasedeck.migrated.v1', '1');
  rebuildItems();
  return DECK.length;
}

function goRestore() {
  const f = document.getElementById('restoreFile');
  if (f) { f.value = ''; f.click(); }
}

function handleRestoreFile(file) {
  if (!file) return;
  if (!confirm('今の内容を、選んだバックアップで置き換えます。よろしいですか？')) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const obj = JSON.parse(String(reader.result));
      const n = applyBackup(obj);
      goHome();
      alert(`復元しました。フレーズ ${n} 件。`);
    } catch (e) { alert('復元エラー: ' + e.message); }
  };
  reader.onerror = () => alert('ファイルを読めませんでした。');
  reader.readAsText(file);
}

/* ---------- 初期化 ---------- */
/* ---------- 動詞の 3 つの形（I ＋ 動詞を反射で言う） ----------
   「私　見た」→ I saw、「私　もう　見た」→ I've seen、「私　これから　見る」→ I'll see。主語と動詞だけ・英語の語順・例文なし。
   毎日ランダムに VERB_DAILY 問。出るのは「いまここ」のステップまでの動詞（1 つの動詞に 現在・過去・完了・未来 の 4 枚）。
   カードの上に 過去 ─ 今 ─ 未来 の印（verbTimeHtml）。いつの話かを、文字を読む前に目で分かるようにする。
   ステップは会話でよく使う順（規則動詞も入る）。
   データは data/verbs.json。進捗は端末内 (VERB_KEY)。SRS や一覧には混ぜない。 */
const VERB_URL = 'data/verbs.json';
const VERB_KEY = 'phrasedeck.verb.v1';
const VERB_DAILY = 50;           // 1 日にこなす枚数
const VERB_DONE_STREAK = 2;      // 続けてこの回数「言えた」で、その 1 枚は覚えた
const VERB_OPEN_RATE = 0.8;      // ステップの動詞のこの割合を覚えたら、次のステップも出はじめる
const VERB_REQUEUE_GAP = 3;      // 言えなかった 1 枚が再登場するまでの枚数
const VERB_CARDS = 4;            // 1 つの動詞の枚数（0 現在・1 過去・2 完了・3 未来。番号は成績の鍵なので変えない）
const VERB_TENSE = ['now', 'past', 'perf', 'fut'];

let VSTEPS = [];
let VPATS = {};
let VERBS = [];
let VBY_ID = {};
let vstat = { items: {}, sessions: [], days: {} };   // items['v-see#1'] = {n, ok, streak, last}・days['2026-11-14'] = こなした枚数
let vqueue = [];                 // [{id, i, re}]  re = 言えなかった分のやり直し
let vcur = null;
let vStepNo = 0;                 // 0 = 今日の 50 問（いまここまで全部）／番号 = そのステップだけ
let vRound = { n: 0, ok: 0, log: [] };
let vShownAt = 0;

function loadVerbStat() {
  try { vstat = Object.assign({ items: {}, sessions: [], days: {} }, JSON.parse(localStorage.getItem(VERB_KEY)) || {}); }
  catch { vstat = { items: {}, sessions: [], days: {} }; }
  if (!vstat.items) vstat.items = {};
  if (!Array.isArray(vstat.sessions)) vstat.sessions = [];
  if (!vstat.days || typeof vstat.days !== 'object') vstat.days = {};
}
function saveVerbStat() { localStorage.setItem(VERB_KEY, JSON.stringify(vstat)); }

async function loadVerbs() {
  let j = { steps: [], patterns: {}, verbs: [] };
  try {
    const res = await fetch(VERB_URL + '?_=' + Date.now());
    j = await res.json();
  } catch { /* オフラインで取れなければ箱を出さない */ }
  VSTEPS = j.steps || [];
  VPATS = j.patterns || {};
  VERBS = (j.verbs || []).filter(v => Array.isArray(v.q) && v.q.length >= VERB_CARDS);
  VBY_ID = {};
  for (const v of VERBS) VBY_ID[v.id] = v;
}

function verbsOfStep(no) { return VERBS.filter(v => v.step === no); }
function vkey(id, i) { return id + '#' + i; }
function vcardStat(id, i) { return vstat.items[vkey(id, i)]; }
// 動詞を覚えた = 4 枚（現在・過去・完了・未来）とも覚えた
function verbDone(v) { return [0, 1, 2, 3].every(i => { const s = vcardStat(v.id, i); return !!s && s.streak >= VERB_DONE_STREAK; }); }
function verbStepDone(no) { return verbsOfStep(no).filter(verbDone).length; }
// いまここ = まだ 8 割覚えていない最初のステップ
function verbCurrentStep() {
  for (const st of VSTEPS) {
    const all = verbsOfStep(st.no).length;
    if (all && verbStepDone(st.no) / all < VERB_OPEN_RATE) return st.no;
  }
  return VSTEPS.length ? VSTEPS[VSTEPS.length - 1].no : 0;
}
function verbToday() { return vstat.days[todayISO()] || 0; }
// 3 つの形を続けて読む（read のように綴りが同じで音が変わるものは say を読む）
function speakVerb(v) { speakList(v.say || v.f, Math.min(speechRate, 0.85)); }
function speakVerbQ(v, i) { const q = v.q[i]; speak(q.say || q.en); }

// 例文の中の「答えの形」に色をつける（I always say のように間に 1 語はさまるものも）
function verbExHtml(ans, en) {
  const form = ans.slice(ans.lastIndexOf(' ') + 1);
  const m = new RegExp('\\b' + form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').exec(en);
  if (!m) return esc(en);
  return esc(en.slice(0, m.index)) + `<span class="hit">${esc(m[0])}</span>` + esc(en.slice(m.index + m[0].length));
}
// 過去 ─ 今 ─ 未来 の印。t = past 過去／now 今／perf 過去から今まで（1 本につなぐ）／fut 未来／if 空想（どれも光らせない）。
// neg = 打ち消し（光る丸に斜線）。tag = 印の下の一言（かもしれない・決めた予定・空想 など）。
function timeHtml(t, neg, tag) {
  const on = ({ past: [1, 0, 0], now: [0, 1, 0], perf: [1, 1, 0], fut: [0, 0, 1], if: [0, 0, 0] })[t] || [0, 1, 0];
  const c = i => (on[i] ? ' on' : '');
  const tags = [neg ? '〜ない' : '', tag || ''].filter(Boolean);
  return `<div class="vtime${neg ? ' neg' : ''}${t === 'if' ? ' vt-if' : ''}">
    <div class="vt-track"><span class="vt-dot d0${c(0)}"></span><span class="vt-seg s0${t === 'perf' ? ' on' : ''}"></span><span class="vt-dot d1${c(1)}"></span><span class="vt-seg s1"></span><span class="vt-dot d2${c(2)}"></span></div>
    <div class="vt-labs"><span class="l0${c(0)}">過去</span><span class="l1${c(1)}">今</span><span class="l2${c(2)}">未来</span></div>
    ${tags.length ? `<div class="vt-tags">${tags.map((x, k) => `<span class="${neg && k === 0 ? 'ng' : ''}">${esc(x)}</span>`).join('')}</div>` : ''}
  </div>`;
}
function verbTimeHtml(i) { return timeHtml(VERB_TENSE[i] || 'now'); }
function vcardWeight(id, i) {
  const s = vcardStat(id, i);
  if (!s || !s.n) return 3;                 // まだ出ていない
  if (s.streak === 0) return 6;             // 前回言えなかった
  if (s.streak < VERB_DONE_STREAK) return 3;
  return 1;                                 // 覚えた（たまに出る）
}
// n 枚をランダムに（苦手ほど出やすい）。枚数が足りなければ山を作り直して続ける。同じ 1 枚は続けない。
function buildVerbQueue(no, n) {
  const cur = verbCurrentStep();
  const vs = no ? verbsOfStep(no) : VERBS.filter(v => v.step <= cur);
  const all = [];
  for (const v of vs) for (let i = 0; i < VERB_CARDS; i++) all.push({ id: v.id, i });
  const out = [];
  let bag = [];
  let guard = 0;
  while (out.length < n && all.length && guard++ < n * 20) {
    if (!bag.length) bag = all.map(c => ({ id: c.id, i: c.i, w: vcardWeight(c.id, c.i) }));
    let r = Math.random() * bag.reduce((a, x) => a + x.w, 0);
    let k = 0;
    for (; k < bag.length - 1; k++) { r -= bag[k].w; if (r <= 0) break; }
    const c = bag[k];
    const last = out[out.length - 1];
    if (last && last.id === c.id && all.length > VERB_CARDS) { if (bag.length === 1) bag = []; continue; }   // 同じ動詞は続けない
    bag.splice(k, 1);
    out.push({ id: c.id, i: c.i, re: false });
  }
  return out;
}

function startVerb(no) {
  vStepNo = no;
  vRound = { n: 0, ok: 0, log: [] };
  const done = verbToday();
  // 今日の 50 問は、途中でやめていたら残りから。済んでいたら、もう 50 問。
  const n = (!no && done < VERB_DAILY) ? VERB_DAILY - done : VERB_DAILY;
  vqueue = buildVerbQueue(no, n);
  showView('verbView');
  nextVerb();
}
function nextVerb() {
  const c = vqueue.shift();
  if (!c) { finishVerbRound(false); return; }
  if (!VBY_ID[c.id]) { nextVerb(); return; }
  vcur = c;
  vShownAt = Date.now();
  renderVerbCard(false);
  window.scrollTo(0, 0);
}

function renderVerbCard(revealed) {
  const c = vcur;
  const v = VBY_ID[c.id];
  const q = v.q[c.i];
  const area = document.getElementById('verbArea');
  document.getElementById('dueCount').textContent = vqueue.length + 1;
  const top = `<div class="mtop"><span>${vRound.n + 1} / ${vRound.n + 1 + vqueue.length}</span><span>${c.re ? 'もう一度' : ''}</span></div>${verbTimeHtml(c.i)}`;
  const prompt = `<div class="vprompt">${q.j.split('　').map(w => `<span>${esc(w)}</span>`).join('')}</div>`;
  if (!revealed) {
    area.innerHTML = `
      <div class="mcard vcard" id="vCard">
        ${top}
        ${prompt}
        <button class="big-btn vshow" id="vShowBtn">答えを見る</button>
        <button class="link-btn mquit" id="vQuitBtn">やめる（ここまでを記録）</button>
      </div>`;
    document.getElementById('vShowBtn').onclick = () => { renderVerbCard(true); speakVerbQ(v, c.i); };
    document.getElementById('vQuitBtn').onclick = () => { vcur = null; if (vRound.n) finishVerbRound(true); else goHome(); };
    return;
  }
  const sp = q.en.indexOf(' ');
  const ex = v.ex && v.ex[c.i];
  area.innerHTML = `
    <div class="mcard vcard">
      ${top}
      ${prompt}
      <div class="vans" id="vAns">${esc(q.en.slice(0, sp))} <span class="hit">${esc(q.en.slice(sp + 1))}</span></div>
      <div class="vans-kana">${esc(q.kana)}</div>
      <div class="vline">${v.f.map((f, i) => `<span class="${i === (c.i === 3 ? 0 : c.i) ? 'on' : ''}">${esc(f)}</span>`).join(' · ')}</div>
      ${ex ? `<div class="vex1" id="vEx">
          <div class="vex1-en"><span class="spk">🔊</span>${verbExHtml(q.en, ex.en)}</div>
          <div class="vex1-ja">${esc(ex.ja)}</div>
        </div>` : ''}
      ${c.i === 2 ? `<div class="vperf">have ＋ 過去分詞 ＝ もう〜した ／ 〜したことがある（何回）／ ずっと〜している。どれになるかは文で決まる。</div>` : ''}
      ${c.i === 3 ? `<div class="vperf">I'll ＝ I will。あとは原形のまま（形を変えない）。前から決めていた予定なら I'm going to 〜 でもよい。</div>` : ''}
      ${v.note ? `<div class="vnote">${esc(v.note)}</div>` : ''}
      <div class="vgrade">
        <button class="vg-ng" id="vNgBtn">言えなかった</button>
        <button class="vg-ok" id="vOkBtn">言えた</button>
      </div>
    </div>`;
  document.getElementById('vAns').onclick = () => speakVerbQ(v, c.i);
  const exEl = document.getElementById('vEx');
  if (exEl) exEl.onclick = () => speak(ex.say || ex.en);
  document.getElementById('vOkBtn').onclick = () => answerVerb(true);
  document.getElementById('vNgBtn').onclick = () => answerVerb(false);
}

function answerVerb(ok) {
  const c = vcur;
  if (!c) return;
  const k = vkey(c.id, c.i);
  const s = vstat.items[k] || { n: 0, ok: 0, streak: 0, last: '' };
  s.n += 1;
  if (ok) { s.ok += 1; s.streak += 1; } else s.streak = 0;
  s.last = todayISO();
  vstat.items[k] = s;
  if (!c.re) vstat.days[todayISO()] = verbToday() + 1;   // やり直しの分は 50 問に数えない
  saveVerbStat();
  recordStudy(Math.min(Date.now() - vShownAt, CARD_TIME_CAP));
  vRound.n += 1;
  if (ok) vRound.ok += 1;
  vRound.log.push({ id: c.id, i: c.i, ok });
  // 言えなかった 1 枚は少しあとでもう一度
  if (!ok) vqueue.splice(Math.min(VERB_REQUEUE_GAP, vqueue.length), 0, { id: c.id, i: c.i, re: true });
  nextVerb();
}

function finishVerbRound(quit) {
  vcur = null;
  const r = vRound;
  if (r.n) {
    vstat.sessions.push({ day: todayISO(), step: vStepNo, n: r.n, ok: r.ok });
    if (vstat.sessions.length > 60) vstat.sessions = vstat.sessions.slice(-60);
    const keep = Object.keys(vstat.days).sort().slice(-60);
    vstat.days = Object.fromEntries(keep.map(d => [d, vstat.days[d]]));
    saveVerbStat();
  }
  const seen = new Set();
  const miss = r.log.filter(l => !l.ok && !seen.has(vkey(l.id, l.i)) && seen.add(vkey(l.id, l.i)));
  const today = verbToday();
  const area = document.getElementById('verbArea');
  area.innerHTML = `
    <div class="mresult">
      <div class="empty" style="padding:30px 20px 10px">
        <div class="big">${quit ? '🏁' : (miss.length ? '🎉' : '⚡')}</div>
        <div>${quit ? 'ここまでを記録しました' : (today >= VERB_DAILY ? `今日の ${VERB_DAILY} 問、おわり` : 'おわり')}</div>
      </div>
      <div class="stats-summary">
        <div class="ss-item"><div class="ss-num">${r.ok}</div><div class="ss-lab">言えた</div></div>
        <div class="ss-item"><div class="ss-num">${miss.length}</div><div class="ss-lab">言えなかった</div></div>
        <div class="ss-item"><div class="ss-num">${today}</div><div class="ss-lab">今日こなした枚数</div></div>
      </div>
      ${miss.length ? `<h3>言えなかった ${miss.length} 枚（タップで聞く）</h3>` + miss.map(l => {
        const v = VBY_ID[l.id]; const q = v.q[l.i];
        return `<div class="mrow vqrow" data-id="${esc(l.id)}" data-i="${l.i}">
          <div class="en">${esc(q.en)}<span class="vqrow-kana">${esc(q.kana)}</span></div>
          <div class="meta">${esc(q.j.replace(/　/g, ' '))}　─　${esc(v.f.join(' · '))}</div>
        </div>`; }).join('') : ''}
      <button class="big-btn" style="margin-top:24px" id="vAgainBtn">${today < VERB_DAILY && !vStepNo ? `続きをやる（残り ${VERB_DAILY - today} 問）` : `もう ${VERB_DAILY} 問`}</button>
      <button class="big-btn secondary" id="vHomeBtn">ホームへ</button>
    </div>`;
  area.querySelectorAll('.vqrow').forEach(el => { el.onclick = () => speakVerbQ(VBY_ID[el.dataset.id], Number(el.dataset.i)); });
  document.getElementById('vAgainBtn').onclick = () => startVerb(vStepNo);
  document.getElementById('vHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

function verbRowHtml(v) {
  return `<div class="mrow vrow" data-id="${esc(v.id)}">
    <div class="en">${verbDone(v) ? '<span class="vcheck">✓</span>' : ''}${esc(v.f.join(' → '))}</div>
    <div class="vrow-kana">${esc(v.kana.join(' → '))}</div>
    <div class="meta">${esc(v.ja)}</div>
  </div>`;
}

// ステップの中身（15 個の一覧）。眺めて聞くための場所。
function openVerbStep(no) {
  const st = VSTEPS.find(x => x.no === no);
  if (!st) return;
  vcur = null;
  showView('verbView');
  const vs = verbsOfStep(no);
  const area = document.getElementById('verbArea');
  area.innerHTML = `
    <div class="mresult">
      <h1>ステップ ${st.no}　${esc(st.name)}</h1>
      <p class="sub">${esc(st.sub)}（覚えた ${verbStepDone(no)} / ${vs.length}）</p>
      <h3>この ${vs.length} 個（タップで 3 つ続けて聞く）</h3>
      ${vs.map(v => verbRowHtml(v)).join('')}
      <button class="big-btn secondary" style="margin-top:20px" id="vStartBtn">このステップだけで ${VERB_DAILY} 問</button>
      <button class="big-btn secondary" id="vHomeBtn">ホームへ</button>
    </div>`;
  area.querySelectorAll('.vrow').forEach(el => { el.onclick = () => { const v = VBY_ID[el.dataset.id]; if (v) speakVerb(v); }; });
  document.getElementById('vStartBtn').onclick = () => startVerb(no);
  document.getElementById('vHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

// ホームの箱: 今日の 50 問・ステップの段と進み具合
function renderVerbHome() {
  const box = document.getElementById('verbBox');
  if (!box) return;
  box.hidden = !VERBS.length;
  if (!VERBS.length) return;
  const today = verbToday();
  document.getElementById('verbCount').textContent = today >= VERB_DAILY ? `今日 ${today} 問 ✓` : `今日 ${today} / ${VERB_DAILY}`;
  const btn = document.getElementById('verbTodayBtn');
  btn.textContent = today >= VERB_DAILY ? `もう ${VERB_DAILY} 問やる` : (today ? `続きをやる（残り ${VERB_DAILY - today} 問）` : `今日の ${VERB_DAILY} 問をやる`);
  btn.classList.toggle('secondary', today >= VERB_DAILY);
  const cur = verbCurrentStep();
  document.getElementById('verbSteps').innerHTML = VSTEPS.map(st => {
    const all = verbsOfStep(st.no).length;
    const done = verbStepDone(st.no);
    const cls = st.no === cur ? ' cur' : (st.no > cur ? ' later' : '');
    return `<button class="vstep${cls}" data-no="${st.no}">
      <div class="vstep-head"><span class="vstep-name">${st.no}　${esc(st.name)}${st.no === cur ? '<span class="vstep-now">いまここ</span>' : ''}</span><span class="vstep-cnt">${done} / ${all}</span></div>
      <div class="bar"><span style="width:${all ? Math.round(done / all * 100) : 0}%"></span></div>
    </button>`; }).join('');
  document.querySelectorAll('#verbSteps .vstep').forEach(b => { b.onclick = () => openVerbStep(Number(b.dataset.no)); });
}

/* ---------- 出だしの反射（主語（助動詞）動詞 の出だしを反射で言う） ----------
   GABA のレッスン記録に実際に出た出だし。data/starts.json・1 つの出だし = 1 枚。
   カードの上に 2 つの印: だれの話か（I You He She We They ／ It There）と、いつの話か（timeHtml）。
   1 段目「主語えらび」は問題の面で主語を出さない（hide）。人の話か物ごとの話かを自分で決める練習。
   進み方は動詞と同じ（続けて 2 回で覚えた・段の 8 割で次の段・言えなかった 1 枚は 3 枚あと）。成績は端末内 (START_KEY)。 */
const START_URL = 'data/starts.json';
const START_KEY = 'phrasedeck.start.v1';
const START_DAILY = 30;
const SUBJ_PEOPLE = ['I', 'You', 'He', 'She', 'We', 'They'];
const SUBJ_THINGS = ['It', 'There'];

let SSTEPS = [];
let STARTS = [];
let SBY_ID = {};
let sstat = { items: {}, sessions: [], days: {} };   // items['s2-i-went'] = {n, ok, streak, last}
let squeue = [];
let scur = null;
let sStepNo = 0;
let sRound = { n: 0, ok: 0, log: [] };
let sShownAt = 0;

function loadStartStat() {
  try { sstat = Object.assign({ items: {}, sessions: [], days: {} }, JSON.parse(localStorage.getItem(START_KEY)) || {}); }
  catch { sstat = { items: {}, sessions: [], days: {} }; }
  if (!sstat.items) sstat.items = {};
  if (!Array.isArray(sstat.sessions)) sstat.sessions = [];
  if (!sstat.days || typeof sstat.days !== 'object') sstat.days = {};
}
function saveStartStat() { localStorage.setItem(START_KEY, JSON.stringify(sstat)); }

async function loadStarts() {
  let j = { steps: [], items: [] };
  try {
    const res = await fetch(START_URL + '?_=' + Date.now());
    j = await res.json();
  } catch { /* オフラインで取れなければ箱を出さない */ }
  SSTEPS = j.steps || [];
  STARTS = (j.items || []).filter(x => x.id && x.en && x.j);
  SBY_ID = {};
  for (const x of STARTS) SBY_ID[x.id] = x;
}

function startsOfStep(no) { return STARTS.filter(x => x.step === no); }
function startDone(x) { const s = sstat.items[x.id]; return !!s && s.streak >= VERB_DONE_STREAK; }
function startStepDone(no) { return startsOfStep(no).filter(startDone).length; }
function startCurrentStep() {
  for (const st of SSTEPS) {
    const all = startsOfStep(st.no).length;
    if (all && startStepDone(st.no) / all < VERB_OPEN_RATE) return st.no;
  }
  return SSTEPS.length ? SSTEPS[SSTEPS.length - 1].no : 0;
}
function startToday() { return sstat.days[todayISO()] || 0; }
function speakStart(x) { if (x.alt) speakList([x.en, x.alt.en]); else speak(x.en); }

// だれの話かの印。人の側（I You He She We They）と物ごとの側（It There）を分けて並べ、当てはまるものだけ光らせる。
function subjHtml(lit) {
  const chip = k => `<b class="${lit.includes(k) ? 'on' : ''}">${k}</b>`;
  return `<div class="vsubj">
    <span class="vs-g people"><i>人</i>${SUBJ_PEOPLE.map(chip).join('')}</span>
    <span class="vs-g things"><i>物ごと</i>${SUBJ_THINGS.map(chip).join('')}</span>
  </div>`;
}
// 例文の頭が出だしと同じなら、そこに色をつける
function startExHtml(en, ex) {
  return ex.startsWith(en) ? `<span class="hit">${esc(en)}</span>${esc(ex.slice(en.length))}` : esc(ex);
}
function startAnsHtml(en) {
  const sp = en.indexOf(' ');
  return sp < 0 ? `<span class="hit">${esc(en)}</span>` : `${esc(en.slice(0, sp))} <span class="hit">${esc(en.slice(sp + 1))}</span>`;
}
function startWeight(id) {
  const s = sstat.items[id];
  if (!s || !s.n) return 3;
  if (s.streak === 0) return 6;
  if (s.streak < VERB_DONE_STREAK) return 3;
  return 1;
}
function buildStartQueue(no, n) {
  const cur = startCurrentStep();
  const all = (no ? startsOfStep(no) : STARTS.filter(x => x.step <= cur)).map(x => x.id);
  const out = [];
  let bag = [];
  let guard = 0;
  while (out.length < n && all.length && guard++ < n * 20) {
    if (!bag.length) bag = all.map(id => ({ id, w: startWeight(id) }));
    let r = Math.random() * bag.reduce((a, x) => a + x.w, 0);
    let k = 0;
    for (; k < bag.length - 1; k++) { r -= bag[k].w; if (r <= 0) break; }
    const c = bag[k];
    const last = out[out.length - 1];
    if (last && last.id === c.id && all.length > 1) { if (bag.length === 1) bag = []; continue; }
    bag.splice(k, 1);
    out.push({ id: c.id, re: false });
  }
  return out;
}

function startStart(no) {
  sStepNo = no;
  sRound = { n: 0, ok: 0, log: [] };
  const done = startToday();
  const n = (!no && done < START_DAILY) ? START_DAILY - done : START_DAILY;
  squeue = buildStartQueue(no, n);
  showView('startView');
  nextStart();
}
function nextStart() {
  const c = squeue.shift();
  if (!c) { finishStartRound(false); return; }
  if (!SBY_ID[c.id]) { nextStart(); return; }
  scur = c;
  sShownAt = Date.now();
  renderStartCard(false);
  window.scrollTo(0, 0);
}

function renderStartCard(revealed) {
  const c = scur;
  const x = SBY_ID[c.id];
  const area = document.getElementById('startArea');
  document.getElementById('dueCount').textContent = squeue.length + 1;
  const st = SSTEPS.find(s => s.no === x.step);
  const lit = (x.hide && !revealed) ? [] : [x.s].concat(x.alt ? [x.alt.s] : []);
  const top = `<div class="mtop"><span>${sRound.n + 1} / ${sRound.n + 1 + squeue.length}</span><span>${c.re ? 'もう一度' : esc(st ? st.name : '')}</span></div>${subjHtml(lit)}${timeHtml(x.t, x.neg, x.tag)}`;
  const prompt = x.hide
    ? `<div class="vprompt nosubj"><span>${esc(x.j)}</span></div>${revealed ? '' : '<div class="sask">人の話？　物ごとの話？</div>'}`
    : `<div class="vprompt">${x.j.split('　').map(w => `<span>${esc(w)}</span>`).join('')}</div>`;
  if (!revealed) {
    area.innerHTML = `
      <div class="mcard vcard scard">
        ${top}
        ${prompt}
        <button class="big-btn vshow" id="sShowBtn">答えを見る</button>
        <button class="link-btn mquit" id="sQuitBtn">やめる（ここまでを記録）</button>
      </div>`;
    document.getElementById('sShowBtn').onclick = () => { renderStartCard(true); speakStart(x); };
    document.getElementById('sQuitBtn').onclick = () => { scur = null; if (sRound.n) finishStartRound(true); else goHome(); };
    return;
  }
  const one = (o, k) => `
      <div class="vans" data-say="${esc(o.en)}">${startAnsHtml(o.en)}</div>
      <div class="vans-kana">${esc(o.kana)}</div>
      <div class="vex1" data-say="${esc(o.ex.en)}">
        <div class="vex1-en"><span class="spk">🔊</span>${startExHtml(o.en, o.ex.en)}</div>
        <div class="vex1-ja">${esc(o.ex.ja)}</div>
      </div>`;
  area.innerHTML = `
    <div class="mcard vcard scard">
      ${top}
      ${prompt}
      ${one(x)}
      ${x.alt ? `<div class="salt-or">物ごとの側から言うと</div>${one(x.alt)}` : ''}
      ${x.note ? `<div class="vnote">${esc(x.note)}</div>` : ''}
      <div class="vgrade">
        <button class="vg-ng" id="sNgBtn">言えなかった</button>
        <button class="vg-ok" id="sOkBtn">言えた</button>
      </div>
    </div>`;
  area.querySelectorAll('[data-say]').forEach(el => { el.onclick = () => speak(el.dataset.say); });
  document.getElementById('sOkBtn').onclick = () => answerStart(true);
  document.getElementById('sNgBtn').onclick = () => answerStart(false);
}

function answerStart(ok) {
  const c = scur;
  if (!c) return;
  const s = sstat.items[c.id] || { n: 0, ok: 0, streak: 0, last: '' };
  s.n += 1;
  if (ok) { s.ok += 1; s.streak += 1; } else s.streak = 0;
  s.last = todayISO();
  sstat.items[c.id] = s;
  if (!c.re) sstat.days[todayISO()] = startToday() + 1;
  saveStartStat();
  recordStudy(Math.min(Date.now() - sShownAt, CARD_TIME_CAP));
  sRound.n += 1;
  if (ok) sRound.ok += 1;
  sRound.log.push({ id: c.id, ok });
  if (!ok) squeue.splice(Math.min(VERB_REQUEUE_GAP, squeue.length), 0, { id: c.id, re: true });
  nextStart();
}

function startRowHtml(x, check) {
  return `<div class="mrow vqrow" data-id="${esc(x.id)}">
    <div class="en">${check && startDone(x) ? '<span class="vcheck">✓</span>' : ''}${esc(x.en)}${x.alt ? ' ／ ' + esc(x.alt.en) : ''}<span class="vqrow-kana">${esc(x.kana)}</span></div>
    <div class="meta">${esc(x.j.replace(/　/g, ' '))}　─　${esc(x.ex.en)}</div>
  </div>`;
}
function bindStartRows(area) {
  area.querySelectorAll('.vqrow').forEach(el => { el.onclick = () => { const x = SBY_ID[el.dataset.id]; if (x) speak(x.ex.en); }; });
}

function finishStartRound(quit) {
  scur = null;
  const r = sRound;
  if (r.n) {
    sstat.sessions.push({ day: todayISO(), step: sStepNo, n: r.n, ok: r.ok });
    if (sstat.sessions.length > 60) sstat.sessions = sstat.sessions.slice(-60);
    const keep = Object.keys(sstat.days).sort().slice(-60);
    sstat.days = Object.fromEntries(keep.map(d => [d, sstat.days[d]]));
    saveStartStat();
  }
  const seen = new Set();
  const miss = r.log.filter(l => !l.ok && !seen.has(l.id) && seen.add(l.id));
  const today = startToday();
  const area = document.getElementById('startArea');
  area.innerHTML = `
    <div class="mresult">
      <div class="empty" style="padding:30px 20px 10px">
        <div class="big">${quit ? '🏁' : (miss.length ? '🎉' : '⚡')}</div>
        <div>${quit ? 'ここまでを記録しました' : (today >= START_DAILY ? `今日の ${START_DAILY} 問、おわり` : 'おわり')}</div>
      </div>
      <div class="stats-summary">
        <div class="ss-item"><div class="ss-num">${r.ok}</div><div class="ss-lab">言えた</div></div>
        <div class="ss-item"><div class="ss-num">${miss.length}</div><div class="ss-lab">言えなかった</div></div>
        <div class="ss-item"><div class="ss-num">${today}</div><div class="ss-lab">今日こなした枚数</div></div>
      </div>
      ${miss.length ? `<h3>言えなかった ${miss.length} 枚（タップで例文を聞く）</h3>` + miss.map(l => startRowHtml(SBY_ID[l.id], false)).join('') : ''}
      <button class="big-btn" style="margin-top:24px" id="sAgainBtn">${today < START_DAILY && !sStepNo ? `続きをやる（残り ${START_DAILY - today} 問）` : `もう ${START_DAILY} 問`}</button>
      <button class="big-btn secondary" id="sHomeBtn">ホームへ</button>
    </div>`;
  bindStartRows(area);
  document.getElementById('sAgainBtn').onclick = () => startStart(sStepNo);
  document.getElementById('sHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

// 段の中身（一覧）。眺めて聞くための場所。
function openStartStep(no) {
  const st = SSTEPS.find(x => x.no === no);
  if (!st) return;
  scur = null;
  showView('startView');
  const xs = startsOfStep(no);
  const area = document.getElementById('startArea');
  area.innerHTML = `
    <div class="mresult">
      <h1>ステップ ${st.no}　${esc(st.name)}</h1>
      <p class="sub">${esc(st.sub)}（覚えた ${startStepDone(no)} / ${xs.length}）</p>
      <h3>この ${xs.length} 個（タップで例文を聞く）</h3>
      ${xs.map(x => startRowHtml(x, true)).join('')}
      <button class="big-btn secondary" style="margin-top:20px" id="sStartBtn">このステップだけで ${START_DAILY} 問</button>
      <button class="big-btn secondary" id="sHomeBtn">ホームへ</button>
    </div>`;
  bindStartRows(area);
  document.getElementById('sStartBtn').onclick = () => startStart(no);
  document.getElementById('sHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

function renderStartHome() {
  const box = document.getElementById('startBox');
  if (!box) return;
  box.hidden = !STARTS.length;
  if (!STARTS.length) return;
  const today = startToday();
  document.getElementById('startCount').textContent = today >= START_DAILY ? `今日 ${today} 問 ✓` : `今日 ${today} / ${START_DAILY}`;
  const btn = document.getElementById('startDrillBtn');
  btn.textContent = today >= START_DAILY ? `もう ${START_DAILY} 問やる` : (today ? `続きをやる（残り ${START_DAILY - today} 問）` : `今日の ${START_DAILY} 問をやる`);
  btn.classList.toggle('secondary', today >= START_DAILY);
  const cur = startCurrentStep();
  document.getElementById('startSteps').innerHTML = SSTEPS.map(st => {
    const all = startsOfStep(st.no).length;
    const done = startStepDone(st.no);
    const cls = st.no === cur ? ' cur' : (st.no > cur ? ' later' : '');
    return `<button class="vstep${cls}" data-no="${st.no}">
      <div class="vstep-head"><span class="vstep-name">${st.no}　${esc(st.name)}${st.no === cur ? '<span class="vstep-now">いまここ</span>' : ''}</span><span class="vstep-cnt">${done} / ${all}</span></div>
      <div class="bar"><span style="width:${all ? Math.round(done / all * 100) : 0}%"></span></div>
    </button>`; }).join('');
  document.querySelectorAll('#startSteps .vstep').forEach(b => { b.onclick = () => openStartStep(Number(b.dataset.no)); });
}

/* ---------- 聞き返しで会話を続ける（相手の一言 → 返しを選ぶ → 相手が答える → …） ----------
   Who / Where / What / How long / How come / What is ~ like と、Really? / Sorry to hear that の受け。
   1 話 = 4 往復。3 つのうち 2 つは会話が続く（選んだ方で相手の答えが変わる）・1 つは噛み合わない（理由を出して選び直し）。
   選択肢はすぐ出す・短い形（質問だけ）・日本語つき。形の間違いの誤答は出さない（2 択の番と 3 択の番がある）。データは data/replies.json。進捗は端末内 (REPLY_KEY)。SRS や一覧には混ぜない。 */
const REPLY_URL = 'data/replies.json';
const REPLY_KEY = 'phrasedeck.reply.v1';
const REPLY_DAILY = 3;                         // 1 日の話の数
const REPLY_JA_KEY = 'phrasedeck.reply.showja'; // '0' なら日本語を隠す。初期は出す

let RTALKS = [];
let rstat = { talks: {}, day: {}, cards: {}, cdays: {} };   // talks[id] = {runs, miss, last, picked: {turn: [e…]}}・day = {date, done: []}
let rRun = null;                      // { id, t, log: [{k}], miss, open, order, tried: [], shownAt, turnMiss }
let rChain = [];                      // 「今日の 3 話」の残り

function replyShowJa() { try { return localStorage.getItem(REPLY_JA_KEY) !== '0'; } catch { return true; } }
function loadReplyStat() {
  try { rstat = Object.assign({ talks: {}, day: {} }, JSON.parse(localStorage.getItem(REPLY_KEY)) || {}); }
  catch { rstat = { talks: {}, day: {} }; }
  if (!rstat.talks || typeof rstat.talks !== 'object') rstat.talks = {};
  if (!rstat.day || typeof rstat.day !== 'object') rstat.day = {};
  if (!rstat.cards || typeof rstat.cards !== 'object') rstat.cards = {};   // お約束の反射: cards[id] = {n, ok, streak, last}
  if (!rstat.cdays || typeof rstat.cdays !== 'object') rstat.cdays = {};   // cdays['2026-11-23'] = こなした枚数
}
function saveReplyStat() { localStorage.setItem(REPLY_KEY, JSON.stringify(rstat)); }
async function loadReplies() {
  let j = { talks: [] };
  try {
    const res = await fetch(REPLY_URL + '?_=' + Date.now());
    j = await res.json();
  } catch { /* オフラインで取れなければ箱を出さない */ }
  RTALKS = (j.talks || []).filter(t => Array.isArray(t.turns) && t.turns.length);
  RRULES = j.rules || [];
  RCARDS = (j.cards || []).filter(c => c.id && c.p && c.a);
  RGLOSS = (j.gloss || []).filter(g => g.k && g.m).sort((a, b) => b.k.length - a.k.length);   // 長いものを先に当てる（Oh really? を Really? より先に）
}
function rTalk(id) { return RTALKS.find(t => t.id === id) || null; }
function rTalkStat(id) { return rstat.talks[id] || { runs: 0, miss: 0, last: '', picked: {} }; }
function replyDoneToday() { return rstat.day.date === todayISO() && Array.isArray(rstat.day.done) ? rstat.day.done : []; }
// 出す順: まだやっていない話を上から → 一巡したら、前回つまずいた話・古い話から
function replyOrder() {
  const fresh = RTALKS.filter(t => !rTalkStat(t.id).runs);
  const seen = RTALKS.filter(t => rTalkStat(t.id).runs).sort((a, b) => {
    const x = rTalkStat(a.id), y = rTalkStat(b.id);
    return (x.last || '').localeCompare(y.last || '') || (y.miss - x.miss);
  });
  return fresh.concat(seen);
}

function startReplyToday() {
  const done = replyDoneToday();
  const left = Math.max(0, REPLY_DAILY - done.length) || REPLY_DAILY;   // 済んでいたら、もう 3 話
  let pool = replyOrder().filter(t => !done.includes(t.id));
  if (!pool.length) pool = replyOrder();
  rChain = pool.slice(0, left).map(t => t.id);
  const id = rChain.shift();
  if (id) startReplyTalk(id);
}
function startReplyTalk(id) {
  const t = rTalk(id);
  if (!t) { goHome(); return; }
  rRun = { id, t: 0, log: [], miss: 0, done: false };
  showView('replyView');
  replyOpenTurn();
  speak(t.turns[0].p);
}
function replyOpenTurn() {
  const t = rTalk(rRun.id);
  rRun.tried = [];
  // f = 形の間違いの誤答（How is he like? など）。見分けるのに時間がかかるので出さない
  rRun.order = shuffled(t.turns[rRun.t].o.map((o, k) => (o.f ? -1 : k)).filter(k => k >= 0));
  rRun.shownAt = Date.now();
  renderReply();
}

function rBubble(who, en, ja, extra) {
  return `<div class="rb ${who}${extra || ''}" data-say="${esc(en)}">
    <div class="rb-en">${esc(en)}</div>
    ${ja && ja !== '（×）' ? `<div class="rb-ja">${esc(ja)}</div>` : ''}
  </div>`;
}
// ここまでの会話（相手の一言 → 自分の返し → 相手の答え）
function replyLogHtml(t, upto) {
  let h = '';
  for (let i = 0; i < upto; i++) {
    const tn = t.turns[i];
    const o = tn.o[rRun.log[i].k];
    h += rBubble('them', tn.p, tn.pj) + rBubble('me', o.e, o.j) + rBubble('them', o.r, o.rj);
  }
  return h;
}
function renderReply() {
  const t = rTalk(rRun.id);
  const tn = t.turns[rRun.t];
  const st = rTalkStat(t.id);
  const before = (st.picked && st.picked[rRun.t]) || [];
  const area = document.getElementById('replyArea');
  document.getElementById('dueCount').textContent = `${rRun.t + 1}/${t.turns.length}`;
  // ボタンには短い形（質問だけ）を出す。吹き出しと読み上げは受けの一言つきの全文
  const opts = `<div class="r-opts" id="rOpts">` + rRun.order.map(k => {
    const o = tn.o[k];
    const ng = rRun.tried.includes(k);
    const ja = o.sj || o.j;
    return `<button data-k="${k}" class="${ng ? 'ng' : ''}" ${ng ? 'disabled' : ''}>
        <span class="r-opt-en">${esc(o.s || o.e)}</span>
        ${ja && ja !== '（×）' ? `<span class="r-opt-ja">${esc(ja)}</span>` : ''}
        ${!ng && before.includes(o.e) ? '<span class="r-opt-prev">前に選んだ</span>' : ''}
        ${ng ? `<span class="r-opt-why">${esc(o.x)}</span>` : ''}
      </button>`; }).join('') + `</div>`;
  area.innerHTML = `
    <div class="mcard rcard${replyShowJa() ? '' : ' hide-ja'}">
      <div class="mtop"><span>${esc(t.tag || '')}</span>
        <button class="r-ja-btn${replyShowJa() ? ' on' : ''}" id="rJaBtn">日本語</button></div>
      <div class="r-log" id="rLog">
        ${replyLogHtml(t, rRun.t)}
        ${rBubble('them', tn.p, tn.pj, ' cur')}
      </div>
      <div class="r-turn">${opts}</div>
      <button class="link-btn mquit" id="rQuitBtn">やめる</button>
    </div>`;
  wireReplyCommon(area);
  area.querySelectorAll('#rOpts button').forEach(b => { b.onclick = () => answerReply(Number(b.dataset.k)); });
  document.getElementById('rQuitBtn').onclick = goHome;
  const last = area.querySelector('.rb.cur');
  if (last && rRun.t > 0) last.scrollIntoView({ block: 'start', behavior: 'smooth' });
  else window.scrollTo(0, 0);
}
function wireReplyCommon(area) {
  area.querySelectorAll('.rb').forEach(el => { el.onclick = () => speak(el.dataset.say); });
  const jb = document.getElementById('rJaBtn');
  if (jb) jb.onclick = () => {
    try { localStorage.setItem(REPLY_JA_KEY, replyShowJa() ? '0' : '1'); } catch { /* 保存できなくても切り替えは効かせる */ }
    const card = area.querySelector('.rcard');
    card.classList.toggle('hide-ja', !replyShowJa());
    jb.classList.toggle('on', replyShowJa());
  };
}

function answerReply(k) {
  const t = rTalk(rRun.id);
  const tn = t.turns[rRun.t];
  const o = tn.o[k];
  if (!o || rRun.tried.includes(k)) return;
  if (o.x) {                               // 噛み合わない → 理由を出して選び直し
    rRun.tried.push(k);
    rRun.miss += 1;
    renderReply();
    return;
  }
  recordStudy(Math.min(Date.now() - rRun.shownAt, CARD_TIME_CAP));
  const st = rstat.talks[t.id] || { runs: 0, miss: 0, last: '', picked: {} };
  if (!st.picked) st.picked = {};
  const pk = st.picked[rRun.t] || [];
  if (!pk.includes(o.e)) pk.push(o.e);
  st.picked[rRun.t] = pk;
  rstat.talks[t.id] = st;
  saveReplyStat();
  rRun.log.push({ k });
  rRun.t += 1;
  if (rRun.t >= t.turns.length) {
    speakList([o.e, o.r, t.c].filter(Boolean));
    finishReplyTalk();
    return;
  }
  speakList([o.e, o.r, t.turns[rRun.t].p]);   // 自分の返し → 相手の答え → 相手の次の一言
  replyOpenTurn();
}

function replyLines(t) {
  const out = [];
  t.turns.forEach((tn, i) => { const o = tn.o[rRun.log[i].k]; out.push(tn.p, o.e, o.r); });
  if (t.c) out.push(t.c);
  return out;
}
function finishReplyTalk() {
  const t = rTalk(rRun.id);
  rRun.done = true;
  const st = rstat.talks[t.id] || { runs: 0, miss: 0, last: '', picked: {} };
  st.runs += 1;
  st.miss = rRun.miss;
  st.last = todayISO();
  rstat.talks[t.id] = st;
  const done = replyDoneToday().slice();
  if (!done.includes(t.id)) done.push(t.id);
  rstat.day = { date: todayISO(), done };
  saveReplyStat();
  const next = rChain.length ? rTalk(rChain[0]) : null;
  const routes = t.turns.reduce((n, tn, i) => n + (((st.picked || {})[i] || []).length), 0);
  const all = t.turns.reduce((n, tn) => n + tn.o.filter(o => o.r).length, 0);
  const area = document.getElementById('replyArea');
  area.innerHTML = `
    <div class="mcard rcard${replyShowJa() ? '' : ' hide-ja'}">
      <div class="mtop"><span>${esc(t.tag || '')}</span>
        <button class="r-ja-btn${replyShowJa() ? ' on' : ''}" id="rJaBtn">日本語</button></div>
      <div class="r-log">
        ${replyLogHtml(t, t.turns.length)}
        ${t.c ? `<div class="r-close-h">しめの一言</div>` + rBubble('me', t.c, t.cj, ' cur') : ''}
      </div>
      <div class="r-done">
        <div class="r-done-line">${rRun.miss ? `会話がつながった。噛み合わない返しを ${rRun.miss} 回選んだ。` : '会話がつながった。噛み合わない返しは 0 回。'}</div>
        <div class="r-done-sub">この話で通った返し ${routes} / ${all}</div>
        <button class="big-btn secondary" id="rListenBtn">🔊 通しで聞く</button>
        <button class="big-btn secondary" id="rAgainBtn">別の返しでもう一度</button>
        ${next ? `<button class="big-btn" id="rNextBtn">次の話へ（残り ${rChain.length}）</button>` : `<button class="big-btn" id="rHomeBtn">おわる</button>`}
      </div>
    </div>`;
  wireReplyCommon(area);
  document.getElementById('rListenBtn').onclick = () => speakList(replyLines(t));
  document.getElementById('rAgainBtn').onclick = () => startReplyTalk(t.id);
  const nb = document.getElementById('rNextBtn');
  if (nb) nb.onclick = () => startReplyTalk(rChain.shift());
  const hb = document.getElementById('rHomeBtn');
  if (hb) hb.onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  const cur = area.querySelector('.rb.cur');
  if (cur) cur.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// 話の一覧から選ぶ
function openReplyList() {
  rRun = null; rChain = [];
  showView('replyView');
  const area = document.getElementById('replyArea');
  area.innerHTML = `
    <div class="mresult">
      <h1>聞き返しで会話を続ける</h1>
      <p class="sub">全 ${RTALKS.length} 話。押すとその話がはじまる。</p>
      ${RTALKS.map(t => {
        const st = rTalkStat(t.id);
        return `<button class="tb-slot${st.runs ? ' passed' : ''}" data-id="${esc(t.id)}">
          <span>${esc(t.title)}<br><small class="r-list-tag">${esc(t.tag || '')}</small></span>
          <span class="meta">${st.runs ? `✓ ${st.runs} 回` : 'まだ'}</span>
        </button>`; }).join('')}
      <button class="big-btn secondary" style="margin-top:20px" id="rHomeBtn">ホームへ</button>
    </div>`;
  area.querySelectorAll('.tb-slot').forEach(b => { b.onclick = () => startReplyTalk(b.dataset.id); });
  document.getElementById('rHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

// ホームの箱
function renderReplyHome() {
  const box = document.getElementById('replyBox');
  if (!box) return;
  box.hidden = !RTALKS.length && !RCARDS.length;
  if (box.hidden) return;
  // お約束の反射（主役）
  const y = yakuToday();
  const got = RCARDS.filter(c => yDone(c.id)).length;
  document.getElementById('replyCount').textContent = y >= YAKU_DAILY ? `今日 ${y} 問 ✓` : `今日 ${y} / ${YAKU_DAILY}`;
  document.getElementById('replyBar').style.width = (RCARDS.length ? Math.round(got / RCARDS.length * 100) : 0) + '%';
  document.getElementById('replyHint2').textContent = `覚えた ${got} / ${RCARDS.length}`;
  const yb = document.getElementById('yakuTodayBtn');
  yb.textContent = y >= YAKU_DAILY ? `もう ${YAKU_DAILY} 問やる` : (y ? `続きをやる（残り ${YAKU_DAILY - y} 問）` : `お約束の反射 ${YAKU_DAILY} 問をやる`);
  yb.classList.toggle('secondary', y >= YAKU_DAILY);
  // 会話で使う（今日の 3 話）
  const n = replyDoneToday().length;
  const btn = document.getElementById('replyTodayBtn');
  btn.textContent = n >= REPLY_DAILY ? `会話で使う ✓（もう ${REPLY_DAILY} 話）` : (n ? `会話で使う（残り ${REPLY_DAILY - n} 話）` : `会話で使う（今日の ${REPLY_DAILY} 話）`);
}

/* ---------- お約束の反射（相手の一言 → 決まった受けを口に出す → 答えを見る） ----------
   悪い知らせ = Oh no. What happened? ／ 〜しない = Really? How come? ／ 人が出てきた = What is he like? …
   教科書 L4-17（Responding）と GABA のノートのお約束。動詞の 3 つの形と同じ手触り（答えを見る → 言えた／言えなかった）。
   データは data/replies.json の rules・cards。進捗は rstat.cards / rstat.cdays。 */
const YAKU_DAILY = 20;            // 1 日にこなす枚数
const YAKU_DONE_STREAK = 2;       // 続けてこの回数「言えた」で覚えた
const YAKU_REQUEUE_GAP = 3;       // 言えなかった 1 枚が再登場するまでの枚数
let RRULES = [];
let RCARDS = [];
let RGLOSS = [];                  // ことばの意味 [{k, m, d}]
let yqueue = [];                  // [{id, re}]
let ycur = null;
let yRound = { n: 0, ok: 0, log: [] };
let yShownAt = 0;

function yRule(key) { return RRULES.find(r => r.key === key) || { key, name: '', how: '', say: '', alts: [] }; }
function yCard(id) { return RCARDS.find(c => c.id === id) || null; }
function yStat(id) { return rstat.cards[id]; }
function yDone(id) { const s = yStat(id); return !!s && s.streak >= YAKU_DONE_STREAK; }
function yakuToday() { return rstat.cdays[todayISO()] || 0; }
// 文の中に入っている決まり文句を、出てくる順に返す（同じ場所を 2 つに当てない）
function yGlossOf(text) {
  const low = String(text || '').toLowerCase();
  const used = new Array(low.length).fill(false);
  const hits = [];
  for (const g of RGLOSS) {
    const k = g.k.toLowerCase();
    let i = low.indexOf(k);
    while (i >= 0) {
      let free = true;
      for (let j = i; j < i + k.length; j++) if (used[j]) { free = false; break; }
      if (free) { for (let j = i; j < i + k.length; j++) used[j] = true; hits.push({ at: i, g }); }
      i = low.indexOf(k, i + 1);
    }
  }
  return hits.sort((a, b) => a.at - b.at).map(h => h.g);
}
function yGlossHtml(text) {
  return yGlossOf(text).map(g => `<div class="y-g" data-say="${esc(g.k)}">
      <div class="y-g-k">${esc(g.k)}</div>
      <div class="y-g-m">${esc(g.m)}</div>
      ${g.d ? `<div class="y-g-d">${esc(g.d)}</div>` : ''}
    </div>`).join('');
}
function yWeight(id) {
  const s = yStat(id);
  if (!s || !s.n) return 3;
  if (s.streak === 0) return 6;
  if (s.streak < YAKU_DONE_STREAK) return 3;
  return 1;
}
// n 枚をランダムに（苦手ほど出やすい）。同じお約束は続けない。
function buildYakuQueue(n) {
  const out = [];
  let bag = [];
  let guard = 0;
  while (out.length < n && RCARDS.length && guard++ < n * 30) {
    if (!bag.length) bag = RCARDS.map(c => ({ id: c.id, rule: c.rule, w: yWeight(c.id) }));
    let r = Math.random() * bag.reduce((a, x) => a + x.w, 0);
    let k = 0;
    for (; k < bag.length - 1; k++) { r -= bag[k].w; if (r <= 0) break; }
    const c = bag[k];
    const last = out[out.length - 1];
    if (last && last.rule === c.rule && bag.some(x => x.rule !== c.rule)) continue;
    bag.splice(k, 1);
    out.push({ id: c.id, rule: c.rule, re: false });
  }
  return out;
}
function startYaku() {
  rRun = null; rChain = [];
  yRound = { n: 0, ok: 0, log: [] };
  const done = yakuToday();
  yqueue = buildYakuQueue(done < YAKU_DAILY ? YAKU_DAILY - done : YAKU_DAILY);
  showView('replyView');
  nextYaku();
}
function nextYaku() {
  const c = yqueue.shift();
  if (!c) { finishYaku(false); return; }
  if (!yCard(c.id)) { nextYaku(); return; }
  ycur = c;
  yShownAt = Date.now();
  renderYaku(false);
  speak(yCard(c.id).p);
  window.scrollTo(0, 0);
}
function renderYaku(revealed) {
  const c = yCard(ycur.id);
  const rule = yRule(c.rule);
  const area = document.getElementById('replyArea');
  document.getElementById('dueCount').textContent = yqueue.length + 1;
  const top = `<div class="mtop"><span>${yRound.n + 1} / ${yRound.n + 1 + yqueue.length}${ycur.re ? '　もう一度' : ''}</span>
      <button class="r-ja-btn${replyShowJa() ? ' on' : ''}" id="rJaBtn">日本語</button></div>`;
  const them = `<div class="y-them" id="yThem">
      <div class="y-who">相手</div>
      <div class="y-p">${esc(c.p)}</div>
      <div class="rb-ja">${esc(c.pj)}</div>
    </div>
    ${c.cue ? `<div class="y-cue">（${esc(c.cue)}）</div>` : ''}`;
  if (!revealed) {
    area.innerHTML = `
      <div class="mcard rcard ycard${replyShowJa() ? '' : ' hide-ja'}">
        ${top}${them}
        <div class="y-ask">すぐ口に出す → 答えを見る</div>
        <button class="big-btn vshow" id="yShowBtn">答えを見る</button>
        <button class="link-btn mquit" id="yQuitBtn">やめる（ここまでを記録）</button>
      </div>`;
    document.getElementById('yShowBtn').onclick = () => { renderYaku(true); speak(c.a); };
    document.getElementById('yQuitBtn').onclick = () => { ycur = null; if (yRound.n) finishYaku(true); else goHome(); };
  } else {
    const alts = [rule.say].concat(rule.alts || []).filter(x => x && x !== c.a);
    area.innerHTML = `
      <div class="mcard rcard ycard${replyShowJa() ? '' : ' hide-ja'}">
        ${top}${them}
        <div class="y-ans" id="yAns">
          <div class="y-a">${esc(c.a)}</div>
          <div class="rb-ja">${esc(c.aj)}</div>
        </div>
        <div class="y-gloss">${yGlossHtml(c.a)}</div>
        ${c.n ? `<div class="y-note"><b>この場面では</b>　${esc(c.n)}</div>` : ''}
        <div class="y-rule"><b>${esc(rule.name)}</b>　${esc(rule.how)}</div>
        ${alts.length ? `<div class="y-alts-h">ほかの言い方（押すと意味）</div><div class="y-alts">${alts.map(x => `<span data-say="${esc(x)}">${esc(x)}</span>`).join('')}</div><div class="y-gloss" id="yAltGloss"></div>` : ''}
        <div class="vgrade">
          <button class="vg-ng" id="yNgBtn">言えなかった</button>
          <button class="vg-ok" id="yOkBtn">言えた</button>
        </div>
      </div>`;
    document.getElementById('yAns').onclick = () => speak(c.a);
    area.querySelectorAll('.y-gloss .y-g').forEach(el => { el.onclick = () => speak(el.dataset.say); });
    area.querySelectorAll('.y-alts span').forEach(el => { el.onclick = () => {
      speak(el.dataset.say);
      area.querySelectorAll('.y-alts span').forEach(x => x.classList.toggle('on', x === el));
      document.getElementById('yAltGloss').innerHTML = yGlossHtml(el.dataset.say);
    }; });
    document.getElementById('yOkBtn').onclick = () => answerYaku(true);
    document.getElementById('yNgBtn').onclick = () => answerYaku(false);
  }
  document.getElementById('yThem').onclick = () => speak(c.p);
  wireReplyCommon(area);
}
function answerYaku(ok) {
  const c = ycur;
  if (!c) return;
  const s = rstat.cards[c.id] || { n: 0, ok: 0, streak: 0, last: '' };
  s.n += 1;
  if (ok) { s.ok += 1; s.streak += 1; } else s.streak = 0;
  s.last = todayISO();
  rstat.cards[c.id] = s;
  if (!c.re) rstat.cdays[todayISO()] = yakuToday() + 1;   // やり直しの分は数えない
  saveReplyStat();
  recordStudy(Math.min(Date.now() - yShownAt, CARD_TIME_CAP));
  yRound.n += 1;
  if (ok) yRound.ok += 1;
  yRound.log.push({ id: c.id, ok });
  if (!ok) yqueue.splice(Math.min(YAKU_REQUEUE_GAP, yqueue.length), 0, { id: c.id, rule: c.rule, re: true });
  nextYaku();
}
function finishYaku(quit) {
  ycur = null;
  const r = yRound;
  const keep = Object.keys(rstat.cdays).sort().slice(-60);
  rstat.cdays = Object.fromEntries(keep.map(d => [d, rstat.cdays[d]]));
  saveReplyStat();
  const seen = new Set();
  const miss = r.log.filter(l => !l.ok && !seen.has(l.id) && seen.add(l.id));
  const today = yakuToday();
  const area = document.getElementById('replyArea');
  area.innerHTML = `
    <div class="mresult">
      <div class="empty" style="padding:30px 20px 10px">
        <div class="big">${quit ? '🏁' : (miss.length ? '🎉' : '⚡')}</div>
        <div>${quit ? 'ここまでを記録しました' : (today >= YAKU_DAILY ? `今日の ${YAKU_DAILY} 問、おわり` : 'おわり')}</div>
      </div>
      <div class="stats-summary">
        <div class="ss-item"><div class="ss-num">${r.ok}</div><div class="ss-lab">言えた</div></div>
        <div class="ss-item"><div class="ss-num">${miss.length}</div><div class="ss-lab">言えなかった</div></div>
        <div class="ss-item"><div class="ss-num">${today}</div><div class="ss-lab">今日こなした枚数</div></div>
      </div>
      ${miss.length ? `<h3>言えなかった ${miss.length} 枚（タップで聞く）</h3>` + miss.map(l => {
        const c = yCard(l.id);
        return `<div class="mrow yrow" data-say="${esc(c.a)}">
          <div class="en">${esc(c.a)}</div>
          <div class="meta">${esc(c.p)}　─　${esc(yRule(c.rule).name)}</div>
          ${c.n ? `<div class="deep">${esc(c.n)}</div>` : ''}
        </div>`; }).join('') : ''}
      <button class="big-btn" style="margin-top:24px" id="yAgainBtn">${today < YAKU_DAILY ? `続きをやる（残り ${YAKU_DAILY - today} 問）` : `もう ${YAKU_DAILY} 問`}</button>
      <button class="big-btn secondary" id="yHomeBtn">ホームへ</button>
    </div>`;
  area.querySelectorAll('.yrow').forEach(el => { el.onclick = () => speak(el.dataset.say); });
  document.getElementById('yAgainBtn').onclick = startYaku;
  document.getElementById('yHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}
// お約束の一覧（どんな一言に、どう受けるか）。眺めて聞くための場所。
function openYakuMap() {
  rRun = null; rChain = []; ycur = null;
  showView('replyView');
  const area = document.getElementById('replyArea');
  area.innerHTML = `
    <div class="mresult">
      <h1>お約束の一覧</h1>
      <p class="sub">相手の一言がどの種類かで、受け方が決まる。押すと読み上げ。</p>
      ${RRULES.map(r => {
        const cs = RCARDS.filter(c => c.rule === r.key);
        const ex = cs[0];
        return `<div class="mrow ymap">
          <div class="ymap-h"><b>${esc(r.name)}</b><span>${cs.filter(c => yDone(c.id)).length} / ${cs.length}</span></div>
          ${ex ? `<div class="meta">例：${esc(ex.p)}</div>` : ''}
          <div class="en" data-say="${esc(r.say)}">→ ${esc(r.say)}</div>
          <div class="y-alts">${(r.alts || []).map(x => `<span data-say="${esc(x)}">${esc(x)}</span>`).join('')}</div>
          <div class="meta">${esc(r.how)}</div>
          <div class="y-gloss"></div>
        </div>`; }).join('')}
      <button class="big-btn" style="margin-top:20px" id="yStartBtn">お約束の反射 ${YAKU_DAILY} 問をやる</button>
      <button class="big-btn secondary" id="yHomeBtn">ホームへ</button>
    </div>`;
  area.querySelectorAll('.ymap [data-say]').forEach(el => { el.onclick = () => {
    speak(el.dataset.say);
    el.closest('.ymap').querySelector('.y-gloss').innerHTML = yGlossHtml(el.dataset.say);
  }; });
  document.getElementById('yStartBtn').onclick = startYaku;
  document.getElementById('yHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

/* ---------- 助動詞の反射（場面 → 助動詞をタップ・反応時間を計る） ----------
   本の読み方: 助動詞 = 頭の中の空想を語る言葉。
   will=確信 / can=現実的に選べる / would=ありえない妄想 / could=やさしい提案 /
   should=方向を示す / might・may=かもしれない。
   データは data/modals.json。進捗は端末内 (MODAL_KEY)。ふだんの SRS や一覧には混ぜない。 */
const MODAL_URL = 'data/modals.json';
const MODAL_KEY = 'phrasedeck.modal.v1';
const MODAL_ROUND = 20;          // 1回の問題数
const MODAL_FAST_MS = 2000;      // これより速ければ ⚡
const MODAL_REQUEUE_GAP = 3;     // 間違えた問題が再登場するまでの枚数
const MODAL_AUTO_NEXT_MS = 1500; // 自動で進む設定のとき、正解から次へ進むまで
const MODAL_AUTONEXT_KEY = 'phrasedeck.modal.autonext';  // '1' なら正解のとき自動で次へ。初期は「次へ」ボタン
let MSWAP = {};                  // 取り違えたらこう聞こえる（助動詞ごとの一般の言い方）
function modalAutoNext() { return localStorage.getItem(MODAL_AUTONEXT_KEY) === '1'; }

let MODALS = [];                 // 助動詞 7 つ（順番は本のランキング）
let MITEMS = [];                 // 問題
let MBY_ID = {};
let mstat = { items: {}, sessions: [], active: null };  // 進捗
let mqueue = [];                 // 今の回の残り
let mcur = null;                 // 今の問題
let mShownAt = 0;                // 表示した時刻 (performance.now)
let mAnswered = false;
let mRound = { n: 0, ok: 0, alt: 0, ng: 0, ms: [], log: [], streak: 0, best: 0 };
let mAutoTimer = null;

function loadModalStat() {
  try { mstat = Object.assign({ items: {}, sessions: [], active: null }, JSON.parse(localStorage.getItem(MODAL_KEY)) || {}); }
  catch { mstat = { items: {}, sessions: [], active: null }; }
  if (!mstat.items) mstat.items = {};
  if (!Array.isArray(mstat.sessions)) mstat.sessions = [];
}
function saveModalStat() { localStorage.setItem(MODAL_KEY, JSON.stringify(mstat)); }

async function loadModals() {
  let j = { modals: [], items: [] };
  try {
    const res = await fetch(MODAL_URL + '?_=' + Date.now());
    j = await res.json();
  } catch { /* オフラインなら SW のキャッシュから来る。来なければ空のまま */ }
  MODALS = (j.modals || []).slice().sort((a, b) => a.rank - b.rank);
  MITEMS = j.items || [];
  MSWAP = j.swap || {};
  MBY_ID = {};
  for (const it of MITEMS) MBY_ID[it.id] = it;
}

function modalKeys() { return MODALS.map(m => m.key); }
function modalOf(key) { return MODALS.find(m => m.key === key); }
// 絞り込み（ホームのチップ）。null = 全部。
function activeModalKeys() {
  const a = mstat.active;
  const all = modalKeys();
  if (!Array.isArray(a) || !a.length) return all;
  const set = new Set(a);
  const r = all.filter(k => set.has(k));
  return r.length >= 2 ? r : all;   // 1つだけだと答えが見えてしまうので最低2つ
}
function toggleModalKey(key) {
  let a = Array.isArray(mstat.active) && mstat.active.length ? mstat.active.slice() : modalKeys();
  if (a.includes(key)) {
    if (a.length <= 2) { toast('2つ以上は残してください'); return; }
    a = a.filter(k => k !== key);
  } else a.push(key);
  mstat.active = a.length === modalKeys().length ? null : a;
  saveModalStat();
  renderModalHome();
  renderVerbHome();
}

function mItemStat(id) { return mstat.items[id] || { n: 0, ok: 0, ng: 0, ms: 0 }; }
// 苦手度: 間違いが多い・遅い・まだやっていない、の順に高い
function mWeight(it) {
  const s = mItemStat(it.id);
  if (!s.n) return 3;
  const acc = s.ok / s.n;
  let w = 1 + (1 - acc) * 3;
  if (s.ms > MODAL_FAST_MS) w += 1;
  return w;
}
function buildModalQueue() {
  const keys = new Set(activeModalKeys());
  const pool = MITEMS.filter(it => keys.has(it.a));
  // 重みつきで MODAL_ROUND 問を選ぶ（同じ問題は1回に1度）
  const picked = [];
  const rest = pool.slice();
  while (picked.length < MODAL_ROUND && rest.length) {
    const total = rest.reduce((a, it) => a + mWeight(it), 0);
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < rest.length; idx++) { r -= mWeight(rest[idx]); if (r <= 0) break; }
    picked.push(rest.splice(Math.min(idx, rest.length - 1), 1)[0]);
  }
  // 同じ助動詞が3つ以上続かないよう軽くほぐす
  for (let i = 2; i < picked.length; i++) {
    if (picked[i].a === picked[i - 1].a && picked[i].a === picked[i - 2].a) {
      const j = picked.findIndex((x, k) => k > i && x.a !== picked[i].a);
      if (j > 0) [picked[i], picked[j]] = [picked[j], picked[i]];
    }
  }
  return picked.map(it => it.id);
}

function startModal() {
  if (!MITEMS.length) { toast('問題が読み込めていません。通信のある場所で開き直してください'); return; }
  mRound = { n: 0, ok: 0, alt: 0, ng: 0, ms: [], log: [], streak: 0, best: 0 };
  mqueue = buildModalQueue();
  showView('modalView');
  nextModal();
}
function quitModal() {
  clearTimeout(mAutoTimer);
  if (mRound.n) finishModalRound(true);
  else goHome();
}
function nextModal() {
  clearTimeout(mAutoTimer);
  mAnswered = false;
  const id = mqueue.shift();
  if (!id) { finishModalRound(false); return; }
  mcur = MBY_ID[id];
  if (!mcur) { nextModal(); return; }
  renderModalCard();
}

// 文の中の助動詞を ____ にする。a（本の推し）が文中に無ければ文末に添える。
function modalBlankHtml(it, state) {
  // I'll / I'd の縮約も穴にする
  const pat = it.a === 'will' ? "\\bwill\\b|'ll" : it.a === 'would' ? "\\bwould\\b|'d\\b" : `\\b${it.a}\\b`;
  const m = it.en.match(new RegExp(pat, 'i'));
  if (!m) return esc(it.en);
  const [before, after] = [it.en.slice(0, m.index), it.en.slice(m.index + m[0].length)];
  let mid;
  if (!state) mid = `<span class="blank">　</span>`;
  else if (state.kind === 'ng') mid = `<span class="miss">${esc(state.tapped)}</span> <span class="hit">${esc(m[0])}</span>`;
  else mid = `<span class="hit">${esc(m[0])}</span>`;
  return esc(before) + mid + esc(after);
}

function renderModalCard() {
  const it = mcur;
  const area = document.getElementById('modalArea');
  const done = mRound.n;
  const total = done + 1 + mqueue.length;
  area.innerHTML = `
    <div class="mcard">
      <div class="mtop">
        <span>${done + 1} / ${total}</span>
        <span class="streak">${mRound.streak >= 3 ? `🔥 ${mRound.streak} 連続` : ''}</span>
      </div>
      <div class="mcue">${esc(it.cue || '')}</div>
      <div class="mja">${esc(it.ja)}</div>
      <div class="men" id="mEn">${modalBlankHtml(it)}</div>
      <div class="mfeed" id="mFeed"></div>
      <div class="mgrid" id="mGrid">
        ${MODALS.map(m => `<button data-key="${esc(m.key)}">${esc(m.key)}</button>`).join('')}
      </div>
      <button class="link-btn mquit" id="mQuitBtn">やめる（ここまでを記録）</button>
    </div>`;
  area.querySelectorAll('#mGrid button').forEach(b => { b.onclick = () => answerModal(b.dataset.key); });
  document.getElementById('mQuitBtn').onclick = quitModal;
  document.getElementById('dueCount').textContent = mqueue.length + 1;
  mShownAt = performance.now();
}

function answerModal(key) {
  if (mAnswered) return;
  mAnswered = true;
  const it = mcur;
  const ms = Math.round(performance.now() - mShownAt);
  const kind = key === it.a ? 'ok' : (Array.isArray(it.also) && it.also.includes(key) ? 'alt' : 'ng');
  const correct = kind !== 'ng';

  // 記録（端末内）。alt は正解扱い。
  const s = mItemStat(it.id);
  s.n += 1; if (correct) s.ok += 1; else s.ng += 1;
  s.ms = s.ms ? Math.round(s.ms * 0.6 + ms * 0.4) : ms;   // 直近寄りの平均
  s.last = todayISO();
  mstat.items[it.id] = s;
  saveModalStat();
  recordStudy(Math.min(ms, CARD_TIME_CAP));

  mRound.n += 1; mRound[kind] += 1; mRound.ms.push(ms);
  mRound.log.push({ id: it.id, kind, ms, tapped: key });
  if (correct) { mRound.streak += 1; mRound.best = Math.max(mRound.best, mRound.streak); }
  else {
    mRound.streak = 0;
    // 間違えた問題は数枚後にもう一度
    const at = Math.min(MODAL_REQUEUE_GAP, mqueue.length);
    if (!mqueue.includes(it.id)) mqueue.splice(at, 0, it.id);
  }

  // ボタンの色
  const grid = document.getElementById('mGrid');
  grid.querySelectorAll('button').forEach(b => {
    b.disabled = true;
    if (b.dataset.key === key) b.classList.add(kind);
    if (b.dataset.key === it.a && kind !== 'ok') b.classList.add('answer');
  });
  document.getElementById('mEn').innerHTML = modalBlankHtml(it, { kind, tapped: key });
  speak(it.en);

  const sec = (ms / 1000).toFixed(1);
  const timeCls = !correct ? 'wrong' : (ms <= MODAL_FAST_MS ? 'fast' : 'slow');
  const timeTxt = !correct ? `✗ ${sec}秒` : (ms <= MODAL_FAST_MS ? `⚡ ${sec}秒` : `${sec}秒`);
  const auto = kind === 'ok' && modalAutoNext();
  document.getElementById('mFeed').innerHTML = `
    <div class="mtime ${timeCls}">${timeTxt}</div>
    ${modalExplainHtml(it, kind, key)}
    ${auto ? '' : `<button class="big-btn mnext" id="mNextBtn">次へ</button>`}`;
  const nb = document.getElementById('mNextBtn');
  if (nb) nb.onclick = nextModal;
  if (auto) {
    mAutoTimer = setTimeout(nextModal, MODAL_AUTO_NEXT_MS);
    // 待たずに進みたければ画面のどこかをタップ
    // （今のタップがそのまま .mcard まで上がってくるので、登録は次のティックで）
    const card = document.querySelector('#modalArea .mcard');
    setTimeout(() => card.addEventListener('click', e => {
      if (e.target.closest('#mQuitBtn')) return;
      clearTimeout(mAutoTimer); nextModal();
    }, { once: true }), 0);
  }
}

// 説明。間違えたときは「押した助動詞だとこう聞こえる → 正解の本のイメージ → この文での決め手」の順。
function modalExplainHtml(it, kind, tapped) {
  const m = modalOf(it.a) || {};
  const parts = [];
  if (kind === 'ng') {
    // 文の頭の「will だと」「will にすると」は札で出すので外す
    const vs = ((it.vs && it.vs[tapped]) || MSWAP[tapped] || '').replace(new RegExp(`^${tapped}\\s*(だと|にすると)\\s*`), '');
    if (vs) parts.push(`<div class="mx-tapped"><span class="mx-tag ng">${esc(tapped)} だと</span>${esc(vs)}</div>`);
    parts.push(`<div class="mx-ans"><span class="mx-tag ok">${esc(it.a)}</span><b>${esc(m.title || '')}</b></div>`);
  } else if (kind === 'alt') {
    parts.push(`<div class="mx-ans"><span class="mx-tag alt">${esc(tapped)}</span>でも通じる。本の推しは <b>${esc(it.a)}</b> ─ ${esc(m.title || '')}</div>`);
  } else {
    parts.push(`<div class="mx-ans"><span class="mx-tag ok">${esc(it.a)}</span><b>${esc(m.title || '')}</b></div>`);
  }
  if (it.why) parts.push(`<div class="mx-why">${esc(it.why)}</div>`);
  if (it.deep) parts.push(`<div class="mx-deep">${esc(it.deep)}</div>`);
  if (m.feel) parts.push(`<div class="mx-feel">${esc(m.feel)}</div>`);
  // 正解でも、取り違えやすい相手だとどう聞こえるかを全部出す（間違えたときは上に出した分を除く）
  const others = Object.entries(it.vs || {}).filter(([k]) => k !== it.a && !(kind === 'ng' && k === tapped));
  if (others.length) {
    parts.push(`<div class="mx-others"><div class="mx-others-h">ほかの助動詞だと</div>${others.map(([k, v]) =>
      `<div class="mx-other"><b>${esc(k)}</b> ${esc(v.replace(new RegExp(`^${k}\\s*(だと|にすると)\\s*`), ''))}</div>`).join('')}</div>`);
  }
  return `<div class="mwhy">${parts.join('')}</div>`;
}

function finishModalRound(quit) {
  clearTimeout(mAutoTimer);
  mcur = null;
  const r = mRound;
  const n = r.n;
  const okAll = r.ok + r.alt;
  const avg = n ? Math.round(r.ms.reduce((a, b) => a + b, 0) / n) : 0;
  const fast = r.log.filter(l => l.kind !== 'ng' && l.ms <= MODAL_FAST_MS).length;
  if (n) {
    mstat.sessions.push({ day: todayISO(), n, ok: okAll, avg, fast });
    if (mstat.sessions.length > 60) mstat.sessions = mstat.sessions.slice(-60);
    saveModalStat();
  }
  // 間違えた・遅かったものを並べる（同じ問題は1回だけ）
  const seen = new Set();
  const weak = r.log.filter(l => (l.kind === 'ng' || l.ms > MODAL_FAST_MS) && !seen.has(l.id) && seen.add(l.id));
  const area = document.getElementById('modalArea');
  area.innerHTML = `
    <div class="mresult">
      <div class="empty" style="padding:30px 20px 10px">
        <div class="big">${quit ? '🏁' : (okAll === n && fast === n ? '⚡' : '🎉')}</div>
        <div>${quit ? 'ここまでを記録しました' : `${MODAL_ROUND} 問おわり${n > MODAL_ROUND ? `（やり直し ${n - MODAL_ROUND} 問を含む）` : ''}`}</div>
      </div>
      <div class="stats-summary">
        <div class="ss-item"><div class="ss-num">${n ? Math.round(okAll / n * 100) : 0}%</div><div class="ss-lab">正解</div></div>
        <div class="ss-item"><div class="ss-num">${(avg / 1000).toFixed(1)}秒</div><div class="ss-lab">平均の反応</div></div>
        <div class="ss-item"><div class="ss-num">${fast}</div><div class="ss-lab">2秒以内</div></div>
      </div>
      ${r.best >= 5 ? `<p class="hint" style="text-align:center">最長 ${r.best} 連続で正解</p>` : ''}
      ${weak.length ? `<h3>間違えた・遅かった ${weak.length} 問</h3>` + weak.map(l => {
        const it = MBY_ID[l.id];
        return `<div class="mrow">
          <div class="en">${modalBlankHtml(it, { kind: 'ok' }).replace(/class="hit"/g, '')}</div>
          <div class="meta">${esc(it.ja)} ─ ${l.kind === 'ng' ? `${esc(l.tapped)} を押した` : `${(l.ms / 1000).toFixed(1)}秒`}</div>
          ${l.kind === 'ng' && it.vs && it.vs[l.tapped] ? `<div class="deep"><b>${esc(l.tapped)} だと</b> ${esc(it.vs[l.tapped].replace(new RegExp(`^${l.tapped}\\s*(だと|にすると)\\s*`), ''))}</div>` : ''}
          ${it.deep ? `<div class="deep">${esc(it.deep)}</div>` : ''}
        </div>`; }).join('') : (n ? '<p class="hint" style="text-align:center">全部、2秒以内に正解でした。</p>' : '')}
      <button class="big-btn" style="margin-top:24px" id="mAgainBtn">もう ${MODAL_ROUND} 問</button>
      <button class="big-btn secondary" id="mHomeBtn">ホームへ</button>
    </div>`;
  document.getElementById('mAgainBtn').onclick = startModal;
  document.getElementById('mHomeBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '–';
}

// ホームの箱: 直近の成績・絞り込みのチップ・苦手な助動詞
function renderModalHome() {
  const box = document.getElementById('modalBox');
  if (!box) return;
  const cnt = document.getElementById('modalCount');
  const ss = mstat.sessions.slice(-5);
  if (ss.length) {
    const n = ss.reduce((a, s) => a + s.n, 0);
    const ok = ss.reduce((a, s) => a + s.ok, 0);
    const avg = Math.round(ss.reduce((a, s) => a + s.avg * s.n, 0) / n);
    cnt.textContent = `直近 ${Math.round(ok / n * 100)}% ・ ${(avg / 1000).toFixed(1)}秒`;
  } else cnt.textContent = `${MITEMS.length} 問`;

  const act = new Set(activeModalKeys());
  document.getElementById('modalChips').innerHTML = MODALS.map(m =>
    `<button class="chip${act.has(m.key) ? ' on' : ''}" data-key="${esc(m.key)}">${esc(m.key)}</button>`).join('');
  document.querySelectorAll('#modalChips .chip').forEach(b => { b.onclick = () => toggleModalKey(b.dataset.key); });
  document.querySelectorAll('#modalNextSwitch button').forEach(b => {
    b.classList.toggle('active', (b.dataset.auto === '1') === modalAutoNext());
    b.onclick = () => { localStorage.setItem(MODAL_AUTONEXT_KEY, b.dataset.auto); renderModalHome(); };
  });
  const startBtn = document.getElementById('startModalBtn');
  startBtn.textContent = act.size === MODALS.length ? `${MODAL_ROUND}問やる` : `${MODAL_ROUND}問やる（${[...act].join(' / ')}）`;
  startBtn.disabled = !MITEMS.length;

  // 助動詞ごとの正解率（やったことがあるものだけ）
  const per = {};
  for (const it of MITEMS) {
    const s = mstat.items[it.id];
    if (!s || !s.n) continue;
    per[it.a] = per[it.a] || { n: 0, ok: 0 };
    per[it.a].n += s.n; per[it.a].ok += s.ok;
  }
  const rows = MODALS.filter(m => per[m.key]).map(m => {
    const p = per[m.key]; const acc = Math.round(p.ok / p.n * 100);
    return { key: m.key, acc, n: p.n };
  });
  const weakZone = document.getElementById('modalWeak');
  if (!rows.length) { weakZone.innerHTML = ''; return; }
  const worst = rows.slice().sort((a, b) => a.acc - b.acc)[0];
  weakZone.innerHTML = `<div class="modal-weak">${rows.map(r =>
    `<b>${esc(r.key)}</b> ${r.acc}%`).join('　')}
    ${rows.length >= 3 && worst.acc < 80 ? `<br><span class="rec">苦手は ${esc(worst.key)}。上のチップでその助動詞と、まぎらわしい相手だけに絞ると効きます。</span>` : ''}</div>`;
}

// 本の感覚を一枚に。例文は問題から1つ拾って読み上げできるように。
function goModalMap() {
  showView('modalMapView');
  const area = document.getElementById('modalMapArea');
  const groups = [
    ['実現', '確信して、未来を描く'],
    ['可能性', 'どれくらい「ありうる」か'],
    ['方向性', '選択肢の中から「これ」'],
    ['妄想', '現実ではない世界の話'],
  ];
  area.innerHTML = groups.map(([g, gl]) => {
    const ms = MODALS.filter(m => m.group === g);
    if (!ms.length) return '';
    return `<div class="mmap-group">${esc(g)} ─ ${esc(gl)}</div>` + ms.map(m => {
      const exs = MITEMS.filter(it => it.a === m.key).slice(0, 3);
      return `<div class="mmap g-${esc(m.group)}">
        <div class="mm-head"><span class="mm-key">${esc(m.key)}</span><span class="mm-rank">本の ${m.rank} 位</span></div>
        <div class="mm-title">${esc(m.title)}</div>
        <div class="mm-feel">${esc(m.feel)}</div>
        ${exs.map(it => `<div class="mm-ex"><button class="spk" data-en="${esc(it.en)}">🔊</button>${esc(it.en)}<span style="color:var(--muted)">　${esc(it.ja)}</span></div>`).join('')}
        <div class="mm-top">よく出る: ${(m.top || []).join(' / ')}</div>
      </div>`; }).join('');
  }).join('') + `<button class="big-btn" style="margin-top:20px" id="mapStartBtn">${MODAL_ROUND}問やる</button>
    <button class="big-btn secondary" id="mapHomeBtn">ホームへ</button>`;
  area.querySelectorAll('.spk').forEach(b => { b.onclick = () => speak(b.dataset.en); });
  document.getElementById('mapStartBtn').onclick = startModal;
  document.getElementById('mapHomeBtn').onclick = goHome;
  window.scrollTo(0, 0);
}

/* ---------- 教科書モード（本体） ----------
   1 レッスン = 3 ステップ: ダイアログを読む → 4 問 → ポイントのおさらい。
   毎日 2 レッスン。まだやっていないレッスンを順に、一巡したら間違えた・しばらくやっていないものから。 */
let TB = { lessons: [] };                // 読み込んだ教科書
let tbstat = { lessons: {}, day: {} };   // { lessons: {id: {last, ok, runs, misses}}, day: {date, done: []} }
let tbRun = null;                        // 今やっているレッスン { id, step, quiz: {queue, n, missed[], answered} }
let tbChain = [];                        // 「今日の 2 レッスン」の残り

function loadTextbook() {
  try { TB = JSON.parse(localStorage.getItem(TB_KEY)) || { lessons: [] }; }
  catch { TB = { lessons: [] }; }
  if (!Array.isArray(TB.lessons)) TB.lessons = [];
  try { tbstat = normTbStat(JSON.parse(localStorage.getItem(TB_STAT_KEY))); }
  catch { tbstat = normTbStat(null); }
}
function normTbStat(o) {
  const s = Object.assign({ lessons: {}, day: {} }, o || {});
  if (!s.lessons || typeof s.lessons !== 'object') s.lessons = {};
  if (!s.day || typeof s.day !== 'object') s.day = {};
  return s;
}
function saveTextbook() { localStorage.setItem(TB_KEY, JSON.stringify(TB)); }
function saveTbStat() { localStorage.setItem(TB_STAT_KEY, JSON.stringify(tbstat)); }

function tbLesson(id) { return TB.lessons.find(l => l.id === id) || null; }
function tbLabel(l) { return `L${l.level}-${l.no}`; }
function tbLessonStat(id) { return tbstat.lessons[id] || { last: '', ok: false, runs: 0, misses: 0 }; }
function tbDoneToday() {
  const today = todayISO();
  if (tbstat.day.date !== today) return [];
  return tbstat.day.done || [];
}
function tbDaysSince(iso) {
  if (!iso) return 9999;
  return Math.round((new Date(todayISO()) - new Date(iso)) / DAY);
}

// 次にやるレッスンの順番。まだやっていないもの（教科書の順）→ 間違えたもの → しばらくやっていないもの。
function tbOrder() {
  const done = new Set(tbDoneToday());
  const ls = TB.lessons.filter(l => (l.quiz || []).length && !done.has(l.id));
  const fresh = ls.filter(l => !tbLessonStat(l.id).runs);
  const seen = ls.filter(l => tbLessonStat(l.id).runs);
  seen.sort((a, b) => {
    const sa = tbLessonStat(a.id), sb = tbLessonStat(b.id);
    if (sa.ok !== sb.ok) return sa.ok ? 1 : -1;
    return tbDaysSince(sb.last) - tbDaysSince(sa.last);
  });
  return fresh.concat(seen);
}

/* ---- ホームの枠 ---- */
function renderTbHome() {
  const count = document.getElementById('tbCount');
  const hint = document.getElementById('tbHint');
  const start = document.getElementById('tbOpenBtn');
  const bars = document.getElementById('tbBars');
  const list = document.getElementById('tbListBtn');
  if (!TB.lessons.length) {
    count.textContent = '';
    bars.innerHTML = '';
    hint.textContent = 'Snapshots のレッスンを、ダイアログ → 4問 → ポイントのおさらい の3ステップで毎日2つ復習します。Claude が作ったファイル（iCloud Drive の「フレーズデッキ」）を下のボタンで読み込んでください。';
    start.hidden = true; list.hidden = true;
    return;
  }
  const levels = [...new Set(TB.lessons.map(l => l.level))].sort();
  const okAll = TB.lessons.filter(l => tbLessonStat(l.id).ok).length;
  count.textContent = `✓ ${okAll}/${TB.lessons.length}`;
  bars.innerHTML = levels.map(level => {
    const ls = TB.lessons.filter(l => l.level === level);
    const p = ls.filter(l => tbLessonStat(l.id).ok).length;
    return `<div class="tb-bar-row"><span>Level ${level}</span>
      <div class="bar"><span style="width:${Math.round(p / ls.length * 100)}%"></span></div>
      <span class="meta">${p}/${ls.length}</span></div>`;
  }).join('');
  const doneN = tbDoneToday().length;
  const left = Math.max(0, TB_DAILY - doneN);
  const order = tbOrder();
  list.hidden = false;
  start.hidden = !order.length;
  if (TB.lessons.length >= 36 && okAll === TB.lessons.length) {
    hint.textContent = '🎓 全レッスン ✓。Level 5 へ進んで OK！ このまま毎日の復習も続けられます。';
  } else if (left) {
    const next = order.slice(0, left).map(tbLabel).join('・');
    hint.textContent = `今日の${doneN ? '残り' : ''} ${left} レッスン: ${next}`;
  } else {
    hint.textContent = `今日の ${TB_DAILY} レッスンは終わり（今日 ${doneN} レッスン）。もっとやるなら下のボタンで。`;
  }
  start.textContent = left ? `今日の${left === TB_DAILY ? ' ' + TB_DAILY : 'あと ' + left}レッスンをやる` : 'もう 1 レッスンやる';
  start.onclick = () => {
    tbChain = order.slice(0, Math.max(1, left)).map(l => l.id);
    startTbLesson(tbChain.shift());
  };
}

/* ---- レッスン一覧 ---- */
function openTbList() {
  tbRun = null; tbChain = [];
  showView('tbView');
  const area = document.getElementById('tbArea');
  const levels = [...new Set(TB.lessons.map(l => l.level))].sort();
  area.innerHTML = `<h1>教科書</h1>
    <p class="sub">好きなレッスンを選べます。✓ は最後にやったとき 4 問とも 1 回で正解。</p>` +
    levels.map(level => `<h2>Level ${level}</h2>` + TB.lessons.filter(l => l.level === level).map(l => {
      const s = tbLessonStat(l.id);
      const meta = !s.runs ? '' : `${s.ok ? '✓ ' : '△ '}${shortDay(s.last)}`;
      return `<button class="tb-slot${s.ok ? ' passed' : ''}" data-id="${esc(l.id)}">
        <span>${l.no}　${esc(l.title)}</span><span class="meta">${esc(meta)}</span></button>`;
    }).join('')).join('') +
    `<button class="big-btn secondary" style="margin-top:20px" onclick="goHome()">ホームへ</button>`;
  area.querySelectorAll('.tb-slot').forEach(b => { b.onclick = () => startTbLesson(b.dataset.id); });
  document.getElementById('dueCount').textContent = '–';
  window.scrollTo(0, 0);
}

/* ---- 1 レッスン ---- */
function startTbLesson(id) {
  const l = tbLesson(id);
  if (!l) { goHome(); return; }
  tbRun = { id, step: 1, quiz: null };
  showView('tbView');
  renderTbStep();
}
function tbStepsHtml(step) {
  return `<div class="tb-steps">${['ダイアログ', '4問', 'おさらい'].map((t, i) =>
    `<span class="${i + 1 === step ? 'on' : i + 1 < step ? 'done' : ''}">${i + 1}. ${t}</span>`).join('')}</div>`;
}
function renderTbStep() {
  if (tbRun.step === 1) renderTbDialog();
  else if (tbRun.step === 2) startTbQuiz();
  else renderTbRecap();
  window.scrollTo(0, 0);
}

// ポイントの言葉に色を付ける（大文字小文字を問わず、語のまとまりで）。
function tbMark(text, words) {
  let html = esc(text);
  const ws = (words || []).filter(Boolean).slice().sort((a, b) => b.length - a.length);
  if (!ws.length) return html;
  const pat = ws.map(w => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return html.replace(new RegExp(`(^|[^A-Za-z'])(${pat})(?![A-Za-z])`, 'gi'), '$1<b class="tb-pt">$2</b>');
}

// ステップ 1: エッセンス → ダイアログ
function renderTbDialog() {
  const l = tbLesson(tbRun.id);
  const area = document.getElementById('tbArea');
  const lines = l.lines || [];
  area.innerHTML = `
    <div class="tb-lesson">
      ${tbStepsHtml(1)}
      <div class="tb-topic">Level ${l.level} ─ Lesson ${l.no}　${esc(l.topic || '')}</div>
      <h1>${esc(l.title)}</h1>
      ${l.essence_ja ? `<div class="tb-essence"><div class="tb-essence-h">このレッスンのエッセンス</div>${esc(l.essence_ja)}</div>` : ''}
      <p class="sub">${esc(l.scene_ja || '')}</p>
      <div class="tb-tools">
        <button class="big-btn secondary" id="tbListenBtn">🔊 会話を通しで聞く</button>
        <button class="big-btn secondary tb-ja-btn" id="tbJaBtn"></button>
      </div>
      <div class="tb-script${tbShowJa() ? '' : ' hide-ja'}" id="tbScript">${lines.map(ln => ln.en ? `
        <div class="tb-sline"><div class="tb-side"><button class="spk" data-en="${esc(ln.en)}">🔊</button>
          <a class="tb-gpt" href="${esc(teacherUrl(ln.en))}" target="_blank" rel="noopener" data-en="${esc(ln.en)}">👨‍🏫</a></div>
          <div><span class="who">${esc(ln.who)}</span>${tbMark(ln.en, l.point_words)}<div class="ja">${esc(ln.ja)}</div></div></div>` : `
        <div class="tb-sline"><div><span class="who">${esc(ln.who)}</span><i>${esc(ln.ja || ln.action || '')}</i></div></div>`).join('')}</div>
      <button class="big-btn" style="margin-top:20px" id="tbNextBtn">読んだ → 4問へ</button>
      <button class="link-btn" id="tbQuitBtn">やめる</button>
    </div>`;
  area.querySelectorAll('.tb-script .spk').forEach(b => { b.onclick = () => speak(b.dataset.en); });
  // 先生に質問する: ふだんのカードと同じく、英語をコピーしてから開く（iPhone では ?q= が効かないため）
  area.querySelectorAll('.tb-gpt').forEach(a => {
    a.onclick = () => {
      const ok = copyTextSync(a.dataset.en || '');
      toast(ok ? 'フレーズをコピーしました。先生に貼り付けて送ってね' : 'コピーできませんでした。手入力してね');
    };
  });
  document.getElementById('tbListenBtn').onclick = () => speakList(lines.filter(ln => ln.en).map(ln => ln.en));
  const jaBtn = document.getElementById('tbJaBtn');
  const paintJa = () => {
    const on = tbShowJa();
    jaBtn.textContent = on ? '日本語 オン' : '日本語 オフ';
    jaBtn.classList.toggle('on', on);
    document.getElementById('tbScript').classList.toggle('hide-ja', !on);
  };
  jaBtn.onclick = () => {
    try { localStorage.setItem(TB_JA_KEY, tbShowJa() ? '0' : '1'); } catch {}
    paintJa();
  };
  paintJa();
  document.getElementById('tbNextBtn').onclick = () => { tbRun.step = 2; renderTbStep(); };
  document.getElementById('tbQuitBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '1/3';
}

// ステップ 2: 4 問。間違えたものは最後にもう一度。
function startTbQuiz() {
  const l = tbLesson(tbRun.id);
  const qs = l.quiz || [];
  tbRun.quiz = { queue: qs.map((_, i) => i), n: qs.length, missed: [], firstTry: 0, seen: new Set(), shownAt: 0 };
  nextTbQuiz();
}
function nextTbQuiz() {
  const q = tbRun.quiz;
  if (!q.queue.length) { tbRun.step = 3; renderTbStep(); return; }
  const l = tbLesson(tbRun.id);
  const i = q.queue[0];
  const it = l.quiz[i];
  const retry = q.seen.has(i);
  const area = document.getElementById('tbArea');
  const no = Math.min(q.seen.size + (retry ? 0 : 1), q.n);
  area.innerHTML = `
    <div class="mcard tb-quiz">
      ${tbStepsHtml(2)}
      <div class="mtop"><span>${retry ? 'もう一度' : `${no} / ${q.n}`}</span><span>${esc(tbLabel(l))}</span></div>
      ${it.cue ? `<div class="mcue">${esc(it.cue)}</div>` : ''}
      <div class="mja">${esc(it.ja)}</div>
      <div class="men" id="tbEn">${tbBlankHtml(it)}</div>
      <div class="mfeed" id="tbFeed"></div>
      <div class="mgrid tb-grid" id="tbGrid">
        ${shuffled(it.choices.map((_, k) => k)).map(k => `<button data-k="${k}">${esc(it.choices[k])}</button>`).join('')}
      </div>
      <button class="link-btn mquit" id="tbQuitBtn">やめる</button>
    </div>`;
  area.querySelectorAll('#tbGrid button').forEach(b => { b.onclick = () => answerTbQuiz(Number(b.dataset.k)); });
  document.getElementById('tbQuitBtn').onclick = goHome;
  document.getElementById('dueCount').textContent = '2/3';
  q.answered = false;
  q.shownAt = Date.now();
}
// 文の ___ に答えを入れる（state が無ければ空欄のまま）。
function tbBlankHtml(it, state) {
  const parts = String(it.en).split('___');
  let mid;
  if (!state) mid = `<span class="blank">　</span>`;
  else if (state.ng) mid = `<span class="miss">${esc(state.tapped)}</span> <span class="hit">${esc(it.choices[it.a])}</span>`;
  else mid = `<span class="hit">${esc(it.choices[it.a])}</span>`;
  return parts.map(esc).join(mid);
}
function answerTbQuiz(k) {
  const q = tbRun.quiz;
  if (q.answered) return;
  q.answered = true;
  const l = tbLesson(tbRun.id);
  const i = q.queue.shift();
  const it = l.quiz[i];
  const ok = k === it.a;
  const first = !q.seen.has(i);
  q.seen.add(i);
  if (ok && first) q.firstTry++;
  if (!ok) { if (!q.missed.includes(i)) q.missed.push(i); q.queue.push(i); }
  recordStudy(Math.min(Date.now() - q.shownAt, CARD_TIME_CAP));
  document.querySelectorAll('#tbGrid button').forEach(b => {
    const bk = Number(b.dataset.k);
    b.disabled = true;
    if (bk === k) b.classList.add(ok ? 'ok' : 'ng');
    if (bk === it.a && !ok) b.classList.add('answer');
  });
  document.getElementById('tbEn').innerHTML = tbBlankHtml(it, { ng: !ok, tapped: it.choices[k] });
  speak(String(it.en).split('___').join(it.choices[it.a]));
  document.getElementById('tbFeed').innerHTML = `
    <div class="mtime ${ok ? 'fast' : 'wrong'}">${ok ? '◎ 正解' : '✗ 答えは ' + esc(it.choices[it.a])}</div>
    ${it.why ? `<div class="mwhy">${esc(it.why)}</div>` : ''}
    <button class="big-btn mnext" id="tbQNext">次へ</button>`;
  document.getElementById('tbQNext').onclick = nextTbQuiz;
}

// ステップ 3: ポイントのおさらい → 終える
function renderTbRecap() {
  const l = tbLesson(tbRun.id);
  const q = tbRun.quiz || { n: 0, firstTry: 0, missed: [] };
  const r = l.recap || {};
  const area = document.getElementById('tbArea');
  area.innerHTML = `
    <div class="tb-lesson">
      ${tbStepsHtml(3)}
      <div class="tb-result">4問のうち 1回で正解 <b>${q.firstTry} / ${q.n}</b></div>
      <div class="drill-box tb-recap">
        <div class="drill-title">${esc(r.title || 'このレッスンのポイント')}</div>
        ${r.note_ja ? `<p class="tb-recap-note">${esc(r.note_ja)}</p>` : ''}
        ${(r.rows || []).map(row => `
          <div class="tb-recap-row">
            ${row.label ? `<div class="tb-recap-label">${esc(row.label)}</div>` : ''}
            ${row.en ? `<div class="tb-recap-en"><button class="spk" data-en="${esc(row.en)}">🔊</button><span>${tbMark(row.en, l.point_words)}</span></div>` : ''}
            ${row.ja ? `<div class="tb-recap-ja">${esc(row.ja)}</div>` : ''}
          </div>`).join('')}
      </div>
      ${q.missed.length ? `<h3 class="tb-h3">間違えた問題</h3>${q.missed.map(i => {
        const it = l.quiz[i];
        return `<div class="mrow"><div class="en">${tbBlankHtml(it, { ng: false })}</div><div class="meta">${esc(it.ja)}</div></div>`;
      }).join('')}` : ''}
      <button class="big-btn" style="margin-top:20px" id="tbFinishBtn">${tbChain.length ? 'このレッスンを終える → 次のレッスンへ' : 'このレッスンを終える'}</button>
    </div>`;
  area.querySelectorAll('.tb-recap .spk').forEach(b => { b.onclick = () => speak(b.dataset.en); });
  document.getElementById('tbFinishBtn').onclick = finishTbLesson;
  document.getElementById('dueCount').textContent = '3/3';
}
function finishTbLesson() {
  const q = tbRun.quiz || { n: 0, firstTry: 0, missed: [] };
  const id = tbRun.id;
  const s = tbLessonStat(id);
  s.last = todayISO();
  s.ok = q.n > 0 && q.firstTry === q.n;
  s.runs = (s.runs || 0) + 1;
  s.misses = (s.misses || 0) + q.missed.length;
  tbstat.lessons[id] = s;
  const today = todayISO();
  if (tbstat.day.date !== today) tbstat.day = { date: today, done: [] };
  if (!tbstat.day.done.includes(id)) tbstat.day.done.push(id);
  saveTbStat();
  if (tbChain.length) { startTbLesson(tbChain.shift()); return; }
  renderTbDayDone();
}
function renderTbDayDone() {
  tbRun = null;
  const n = tbDoneToday().length;
  const area = document.getElementById('tbArea');
  area.innerHTML = `
    <div class="empty">
      <div class="big">${n >= TB_DAILY ? '🎉' : '✅'}</div>
      <div>${n >= TB_DAILY ? `今日の ${TB_DAILY} レッスン完了！` : 'レッスン完了'}</div>
      <p style="color:var(--muted);font-size:14px;margin-top:8px;">今日 ${n} レッスン。明日もまた 2 レッスンずつ。</p>
      ${tbOrder().length ? `<button class="big-btn" style="margin-top:24px" id="tbMoreBtn">もう 1 レッスン</button>` : ''}
      <button class="big-btn secondary" style="margin-top:10px" onclick="goHome()">ホームへ</button>
    </div>`;
  const mb = document.getElementById('tbMoreBtn');
  if (mb) mb.onclick = () => { tbChain = []; startTbLesson(tbOrder()[0].id); };
  document.getElementById('dueCount').textContent = '–';
}

/* ---- 読み込み ---- */
// 同じレッスンを読み直したら中身だけ差し替える。進み具合（id で紐づく）は残る。
function applyTextbook(obj) {
  if (!obj || obj.app !== 'phrasedeck-textbook' || !Array.isArray(obj.lessons)) {
    throw new Error('教科書のファイルではありません');
  }
  const map = {};
  for (const l of TB.lessons) map[l.id] = l;
  let added = 0;
  for (const l of obj.lessons) {
    if (!l || !l.id || !Array.isArray(l.lines)) continue;
    if (!map[l.id]) added++;
    map[l.id] = l;
  }
  TB = { book: obj.book || TB.book || '', lessons: Object.values(map).sort((a, b) => (a.level - b.level) || (a.no - b.no)) };
  saveTextbook();
  return { total: TB.lessons.length, added };
}
function handleTbFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const r = applyTextbook(JSON.parse(String(reader.result)));
      goHome();
      toast(`教科書を読み込みました（${r.total} レッスン・新しく ${r.added}）`);
    } catch (e) { alert('読み込みエラー: ' + e.message); }
  };
  reader.onerror = () => alert('ファイルを読めませんでした。');
  reader.readAsText(file);
}

async function init() {
  loadSrs();
  loadStars();
  loadDaily();
  loadDrill();
  loadPicks();
  loadModalStat();
  loadVerbStat();
  loadStartStat();
  loadReplyStat();
  loadTextbook();
  await loadData();
  await loadModals();
  await loadVerbs();
  await loadStarts();
  await loadReplies();

  document.querySelectorAll('#modeSwitch button').forEach(b => {
    b.onclick = () => {
      document.querySelectorAll('#modeSwitch button').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      mode = b.dataset.mode;
      if (current) { revealed = false; renderCard(); }
    };
  });

  document.getElementById('homeBtn').onclick = goHome;
  document.getElementById('startMineBtn').onclick = startMine;
  document.getElementById('drillPickBtn').onclick = renderDrillPick;
  document.getElementById('minePickBtn').onclick = openLessonPick;
  document.getElementById('startReviewBtn').onclick = startReview;
  document.getElementById('startTodayBtn').onclick = () => startSession(null);
  document.getElementById('goListBtn').onclick = goList;
  document.getElementById('goStarBtn').onclick = goStar;
  document.getElementById('goStatsBtn').onclick = goStats;
  document.querySelectorAll('#statsRangeSwitch button').forEach(b => {
    b.onclick = () => { statsDays = Number(b.dataset.days); renderStats(); };
  });
  document.getElementById('goRegisterBtn').onclick = goRegister;
  document.getElementById('startModalBtn').onclick = startModal;
  document.getElementById('goModalMapBtn').onclick = goModalMap;
  document.getElementById('verbTodayBtn').onclick = () => startVerb(0);
  document.getElementById('startDrillBtn').onclick = () => startStart(0);
  document.getElementById('replyTodayBtn').onclick = startReplyToday;
  document.getElementById('replyListBtn').onclick = openReplyList;
  document.getElementById('yakuTodayBtn').onclick = startYaku;
  document.getElementById('yakuMapBtn').onclick = openYakuMap;
  document.getElementById('tbListBtn').onclick = () => openTbList();
  document.getElementById('tbImportBtn').onclick = () => { const f = document.getElementById('tbFile'); f.value = ''; f.click(); };
  document.getElementById('tbFile').onchange = (e) => handleTbFile(e.target.files[0]);

  document.querySelectorAll('#listModeSwitch button').forEach(b => {
    b.onclick = () => { listMode = b.dataset.listmode; listPage = 0; renderList(); window.scrollTo(0, 0); };
  });
  document.getElementById('enrichBtn').onclick = runEnrich;

  // 登録の入力方法切り替え（まとめて貼り付け / 1つずつ）
  document.querySelectorAll('#regModeSwitch button').forEach(b => {
    b.onclick = () => setRegMode(b.dataset.regmode);
  });
  document.querySelectorAll('#singleTypeSwitch button').forEach(b => {
    b.onclick = () => {
      singleType = b.dataset.stype;
      document.querySelectorAll('#singleTypeSwitch button').forEach(x =>
        x.classList.toggle('active', x === b));
    };
  });
  document.getElementById('singleAddBtn').onclick = runSingleEnrich;
  document.getElementById('singleInput').onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); runSingleEnrich(); }
  };
  document.getElementById('backupBtn').onclick = doBackup;
  document.getElementById('restoreBtn').onclick = goRestore;
  document.getElementById('restoreFile').onchange = (e) => handleRestoreFile(e.target.files[0]);
  document.getElementById('resetBtn').onclick = () => {
    if (confirm('学習の進捗をすべて消します。よろしいですか？（登録したフレーズは消えません）')) {
      srs = {}; saveSrs(); renderHome();
    }
  };

  const muteBtn = document.getElementById('muteBtn');
  if (muteBtn) {
    muteBtn.onclick = () => {
      muted = !muted;
      localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
      if (muted && 'speechSynthesis' in window) window.speechSynthesis.cancel();
      renderMuteBtn();
    };
    renderMuteBtn();
  }

  if ('speechSynthesis' in window) {
    refreshVoices();
    window.speechSynthesis.onvoiceschanged = () => {
      refreshVoices();
      if (document.getElementById('homeView').classList.contains('active')) renderVoiceUI();
    };
  }

  goHome();

  if ('serviceWorker' in navigator) {
    // 新しい SW が制御を取ったら自動で読み直す (更新を即反映)
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return;
      reloaded = true;
      location.reload();
    });
    // updateViaCache:'none' で sw.js を毎回ネットから取得 → 更新検知を確実に
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then(reg => reg.update())
      .catch(() => {});
  }
}

window.goHome = goHome;
window.goExtra = startExtra;
window.goRegister = goRegister;
init();
