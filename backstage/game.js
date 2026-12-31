// 楽屋RPG - 銀幕一楼とTIMECAFE
// 256x176 の楽屋を歩き回ってメンバーと会話・家具を調べる
// セリフは scenario.json（editor.html で編集可能）

let W = 256, H = 176, WALL = 48; // 部屋（ワールド）サイズ（scenario.json の layout.room で上書き）
const VW = 176, VH = 144; // 画面（ビューポート）サイズ。マップが広がってもここは固定＝操作感が変わらない
const S = 3; // 内部解像度倍率。文字をくっきり描くためキャンバスは論理サイズのS倍で持つ
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
canvas.width = VW * S;
canvas.height = VH * S;

function resetTransform() {
  ctx.setTransform(S, 0, 0, S, 0, 0);
  ctx.imageSmoothingEnabled = false;
}
resetTransform();

// カメラ: 主人公を中心に、マップ端では止まる。マップが画面より小さい軸は中央寄せ
function cameraPos() {
  const cx = W <= VW ? (W - VW) / 2 : Math.min(W - VW, Math.max(0, player.x + 8 - VW / 2));
  const cy = H <= VH ? (H - VH) / 2 : Math.min(H - VH, Math.max(0, player.y + 8 - VH / 2));
  return { cx: Math.round(cx), cy: Math.round(cy) };
}

// ---- アセット読み込み ----
// ASSET_VER: ドット絵を差し替えたら日付を更新する（ブラウザキャッシュ対策）
const ASSET_VER = '20260920';
const ROOM_IMGS = ['tile_floor','tile_wall','door','sofa','tv','arcade','fridge','mirror','rack','poster_a','poster_b','setlist','table','amp','rug','desk','laptop','photobook','banner_soldout','carpet_red','kodogubako','kadomatsu','kagamimochi'];
const MEMBER_IMGS = ['ginmaku','kenta','takashi','ayako','saeko','you'];
const img = {};
let loaded = 0, total = ROOM_IMGS.length + MEMBER_IMGS.length;
function load(name, src) {
  const im = new Image();
  im.src = `${src}?v=${ASSET_VER}`;
  im.onload = () => { loaded++; };
  // 1枚読めないだけで楽屋に入れなくなる（黒画面のまま止まる）のを防ぐ。
  // 読めなかった画像は usable() で弾いて、その家具だけ描かずに進む
  im.onerror = () => { loaded++; };
  img[name] = im;
}
// 画像が存在して、正常に読み込めているか（未登録のアセット名や読み込み失敗を弾く）
const usable = name => !!(img[name] && img[name].naturalWidth);
ROOM_IMGS.forEach(n => load(n, `assets/room/${n}.png`));
MEMBER_IMGS.forEach(n => load(n, `assets/member/${n}.png`));

// ---- プレビュー用の時計 ----
// 管理画面の「日時を指定してプレビュー」から ?at=2027-01-01T12:00&k=… 付きで開くと、
// その日時になったつもりで動く（期間限定フラグ・会話の表示期間・時間帯・ライブまでの日数）。
// 期間限定フラグは解禁前の予定を含むので、サーバーが合言葉 k を確かめたときだけ先の状態を返す。
// それ以外はこのブラウザの中だけの話（PCの時計を変えるのと同じ）なので、合言葉なしでも切り替える。
const QS = new URLSearchParams(location.search);
const PREVIEW_AT = (() => {
  const a = QS.get('at') || '';
  // 形が合っていても「13月」のような日付は弾く（時計が壊れた値になるため）
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(a) && !isNaN(new Date(a)) ? a : '';
})();
const clockNow = () => (PREVIEW_AT ? new Date(PREVIEW_AT) : new Date());
let previewConfirmed = false;   // サーバーが期間限定フラグもその日時で答えてくれた

// ---- シナリオ読み込み ----
// 優先順: ?draft=1 → 管理画面の下書き(KV) / 通常 → KV公開版 → 同梱scenario.json
//
// ブラウザに保存された下書き（localStorage）は読まない。以前このサイトに置いていた
// エディタが書き込んだ下書きが残っている人がいて、それを読むと何年でも古い楽屋が
// 表示され続けるため。開発用のエディタは gakuya-game 側にあり、そちらは従来どおり。
const DRAFT_KEY = 'gakuya_scenario_draft';
const SCENARIO_API = 'https://admin.ginmakuichiro.net/data/backstage/scenario.json';
let scenario = null;
let usingDraft = false;
try { localStorage.removeItem(DRAFT_KEY); } catch (e) { /* 消せなくても実害はない */ }
(function loadScenario() {
  const preview = new URLSearchParams(location.search).get('draft') === '1';
  const fallback = () =>
    fetch('scenario.json', { cache: 'no-cache' })
      .then(r => r.json())
      .then(d => { scenario = d; });
  fetch(SCENARIO_API + (preview ? '?draft=1' : ''), { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('not published'); return r.json(); })
    .then(d => { scenario = d; usingDraft = preview; })
    .catch(fallback);
})();

// ---- ライブ情報（公式サイトと同じAPIから取得）----
// セリフ中の {{next_live}} が直近のライブ情報（最大3件）に展開される
const SCHEDULE_URL = 'https://admin.ginmakuichiro.net/data/schedule.json';
let upcomingLives = null; // null=取得中/失敗, []=公演なし
fetch(SCHEDULE_URL)
  .then(r => r.json())
  .then(list => {
    const now = clockNow();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    upcomingLives = list
      .filter(s => s.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 3);
    // ライブまでの日数 → カウントダウンとフラグ
    if (upcomingLives.length) {
      const [y, m, d] = upcomingLives[0].date.split('-').map(Number);
      const diff = Math.round((new Date(y, m - 1, d) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      liveDays = diff;
      if (diff === 0) flags.live_today = true;
      if (diff === 1) flags.live_tomorrow = true;
      if (diff <= 7) flags.live_soon = true;
    }
  })
  .catch(() => { upcomingLives = null; });
let liveDays = null; // 次のライブまでの日数（0=今日）

// ---- 最新ニュース ----
let latestNews = null;
fetch('https://admin.ginmakuichiro.net/data/news.json')
  .then(r => r.json())
  .then(list => { latestNews = list.slice(0, 3); })
  .catch(() => {});

// ---- 訪問者カウンター（トップページと同じ数字）----
let visitors = null;
fetch('https://admin.ginmakuichiro.net/api/count')
  .then(r => r.json())
  .then(d => { visitors = d.count; })
  .catch(() => {});

// ---- 天気（東京・Open-Meteo）----
let weatherWord = null;
fetch('https://api.open-meteo.com/v1/forecast?latitude=35.69&longitude=139.69&current=weather_code')
  .then(r => r.json())
  .then(d => {
    const c = d.current.weather_code;
    if (c === 0) { weatherWord = '快晴'; flags.weather_clear = true; }
    else if (c <= 2) { weatherWord = '晴れ'; flags.weather_clear = true; }
    else if (c === 3) { weatherWord = 'くもり'; flags.weather_cloudy = true; }
    else if (c === 45 || c === 48) { weatherWord = '霧'; flags.weather_cloudy = true; }
    else if (c >= 71 && c <= 77 || c === 85 || c === 86) { weatherWord = '雪'; flags.weather_snow = true; }
    else if (c >= 95) { weatherWord = '雷雨'; flags.weather_rain = true; }
    else { weatherWord = '雨'; flags.weather_rain = true; }
  })
  .catch(() => {});

function formatLive(s) {
  const [y, m, d] = s.date.split('-').map(Number);
  const wd = '日月火水木金土'[new Date(y, m - 1, d).getDay()];
  let t = `${m}月${d}日(${wd})`;
  if (s.title) t += ` 「${s.title}」`;
  if (s.venue) t += ` ${s.venue}`;
  if (s.open || s.start) t += ` 開場${s.open || '-'} / 開演${s.start || '-'}`;
  return t;
}

function formatNews(n) {
  const [y, m, d] = n.date.split('-').map(Number);
  return `【${n.category}】${n.title}（${m}月${d}日）`;
}

function countdownText() {
  if (liveDays === null) return '未定';
  if (liveDays === 0) return 'なんと今日';
  return `あと${liveDays}日`;
}

function expandLines(lines) {
  return lines.flatMap(l => {
    // 複数行に展開されるプレースホルダ
    if (l.includes('{{next_live}}')) {
      if (!upcomingLives) return ['（ライブ情報がうまく取れなかったみたい。公式サイトを見てね！）'];
      if (!upcomingLives.length) return ['次のライブは準備中！発表を楽しみに待っててね。'];
      return upcomingLives.map(formatLive);
    }
    if (l.includes('{{news}}')) {
      if (!latestNews || !latestNews.length) return ['（最近のニュースは公式サイトでチェックしてね！）'];
      return latestNews.map(formatNews);
    }
    // 文中に埋め込むプレースホルダ
    return [l
      .replace(/\{\{visitors\}\}/g, visitors !== null ? visitors.toLocaleString() : 'たくさん')
      .replace(/\{\{live_countdown\}\}/g, countdownText())
      .replace(/\{\{weather\}\}/g, weatherWord || 'どんな天気か分からない')
    ];
  });
}

// ---- 配置（scenario.json の layout から構築）----
// 衝突判定と「調べる」ポイントはスプライトの位置・サイズから自動生成
// 敷物：床に敷くもの。種類で決まり、上を歩けて、ほかの家具やキャラより下に描かれる
const FLOOR_ITEMS = new Set(['rug', 'carpet_red']);
let furniture = [];
let solids = [];
let objectSpots = [];
let npcs = [];
const player = { id: 'you', x: 16, y: 120, speed: 1.2 };
let layoutReady = false;

function applyLayout() {
  const L = scenario.layout;
  const room = L.room || { w: 256, h: 176, wall: 48 };
  W = room.w; H = room.h; WALL = room.wall;
  // 家具にも表示条件（if）を付けられる。期間限定フラグと組み合わせると、
  // お祝いの垂れ幕のような飾りが期間中だけ出て、過ぎたら勝手に消える
  furniture = L.furniture.filter(f => checkCond(f.if) && usable(f.n));
  // 敷物は必ずいちばん下に描く（あとから追加してもソファや机の上に乗ってしまわないように）
  furniture = furniture.filter(f => FLOOR_ITEMS.has(f.n)).concat(furniture.filter(f => !FLOOR_ITEMS.has(f.n)));
  npcs = L.npcs.filter(n => usable(n.id)).map(n => ({ ...n }));
  player.x = L.player.x;
  player.y = L.player.y;

  solids = [{ x: 0, y: 0, w: W, h: WALL }]; // 壁
  objectSpots = [];
  for (const f of furniture) {
    const im = img[f.n];
    const bottom = f.y + im.height;
    if (!f.walkable && !FLOOR_ITEMS.has(f.n) && bottom > WALL + 2) {
      // 足元だけ通れなくする（ポスター等、壁の上で完結するものは対象外）
      solids.push({ x: f.x + 1, y: bottom - 6, w: im.width - 2, h: 6 });
    }
    if (f.examine && scenario.objects && scenario.objects[f.n]) {
      objectSpots.push({
        id: f.n,
        x: f.x + im.width / 2,
        y: Math.max(bottom + 4, WALL + 6),
        top: f.y,               // 「？」を家具の上に出すために天面の位置を覚えておく
      });
    }
  }
  layoutReady = true;
  loadEarned();
  if (window.Photos) Photos.bind(flags);   // 解放条件の判定に flags を使う
  if (window.Shooter) Shooter.onEvent = onGalaxyEvent;
}

// ---- ゲーム状態 ----
const flags = {};            // シナリオのフラグ
// 時間帯フラグ（表示条件に使える）: time_morning 5-10時 / time_day 11-17時 / time_evening 18-22時 / time_night 23-4時
{
  const h = clockNow().getHours();
  if (h >= 5 && h <= 10) flags.time_morning = true;
  else if (h >= 11 && h <= 17) flags.time_day = true;
  else if (h >= 18 && h <= 22) flags.time_evening = true;
  else flags.time_night = true;
}
// ---- 期間限定フラグ ----
// 管理画面の「期間限定フラグ」で登録した期間中だけ立つフラグ（例: soldout）。
// サーバーが日本時間で判定して「いま有効なもの」だけ返してくる。
// 家具の表示条件にも使うので、これが届くまでは楽屋の配置を始めない（frame() 参照）。
const PERIODS_API = 'https://admin.ginmakuichiro.net/data/backstage/periods.json';
let periodsLoaded = false;
let confettiOnStart = false;   // 有効な期間のどれかに「冒頭に紙吹雪」が付いている
(function loadPeriods() {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const finish = () => { clearTimeout(timer); periodsLoaded = true; };
  // 取得に手間取っても楽屋に入れなくなるのは本末転倒なので、4秒で見切る
  const timer = setTimeout(() => { if (ac) ac.abort(); periodsLoaded = true; }, 4000);
  const q = PREVIEW_AT ? `?at=${encodeURIComponent(PREVIEW_AT)}&k=${encodeURIComponent(QS.get('k') || '')}` : '';
  fetch(PERIODS_API + q, { cache: 'no-store', signal: ac ? ac.signal : undefined })
    .then(r => (r.ok ? r.json() : null))
    .then(d => {
      if (PREVIEW_AT && d && d.preview === PREVIEW_AT) previewConfirmed = true;
      for (const pf of (d && d.flags) || []) {
        if (!pf || !pf.flag) continue;
        flags[pf.flag] = true;
        if (pf.confetti) confettiOnStart = true;
      }
    })
    .catch(() => { /* 取れなければ通常営業 */ })
    .then(finish);
})();

const usedOnce = new Set();  // 一度きりのトピック消化記録 "speakerId:topicIdx"
const talkCount = {};        // speakerId -> 話しかけた回数（全員と話した判定用）
const spokenCount = {};      // "speakerId:topicIdx" -> この訪問でその会話を話した回数（順番決め用）

// ---- 会話状態 ----
const dialog = {
  active: false,
  name: '',
  lines: [],
  lineIdx: 0,
  chars: 0,
  phase: 'lines',   // 'lines' | 'choice'
  choices: null,
  choiceIdx: 0,
  pendingSet: null, // トピック終了時に立てるフラグ
};

// ---- 実績フラグ ----
// 「全員と話した」「ゲームで遊んだ」など、いちど達成したらブラウザを閉じても
// 消えてほしいフラグはここで保存する。時間帯や天気のフラグは毎回変わるので対象外。
const EARNED_KEY = 'gakuya_earned_v1';
const GALAXY_SCORES = [5000, 20000];  // この点を超えたら galaxy_5000 / galaxy_20000 が立つ

function loadEarned() {
  try {
    const raw = JSON.parse(localStorage.getItem(EARNED_KEY) || '[]');
    if (Array.isArray(raw)) raw.forEach(k => { flags[k] = true; });
  } catch (e) { /* 壊れていたら無視 */ }
}
function earn(name) {
  if (flags[name]) return;
  flags[name] = true;
  try {
    const raw = JSON.parse(localStorage.getItem(EARNED_KEY) || '[]');
    const set = Array.isArray(raw) ? raw : [];
    if (!set.includes(name)) { set.push(name); localStorage.setItem(EARNED_KEY, JSON.stringify(set)); }
  } catch (e) { /* 保存できなくてもその場では有効 */ }
}

// 楽屋にいる全員と話したら met_all を立てる（写真1枚目の解放条件）
function updateMetAll() {
  if (flags.met_all || !npcs.length) return;
  if (npcs.every(n => talkCount[n.id])) earn('met_all');
}

// シューティング側からの通知をフラグに変換する
function onGalaxyEvent(name, value) {
  if (name === 'play') earn('played_galaxy');
  else if (name === 'allclear') earn('galaxy_allclear');
  else if (name === 'score') {
    for (const th of GALAXY_SCORES) if (value >= th) earn('galaxy_' + th);
  }
}

function checkCond(cond) {
  if (!cond) return true;
  if (cond.startsWith('!')) return !flags[cond.slice(1)];
  return !!flags[cond];
}

// 表示期間（管理画面の「表示期間」）: from/until は 'YYYY-MM-DD'、どちらも省略可・当日を含む。
// from だけ→その日以降ずっと / until だけ→その日まで / 両方同じ日→その日だけ
function inDateRange(t) {
  if (!t.from && !t.until) return true;
  const now = clockNow();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (t.from && today < t.from) return false;
  if (t.until && today > t.until) return false;
  return true;
}

// 話しかけ/調べた時のトピック選択：管理画面の並び順がそのまま話す順。
// 条件を満たす会話のうち「この訪問で話した回数がいちばん少ないもの」を、上にあるものから選ぶ。
// ・最初は一番上。以降は上から順に進み、一巡したら先頭へ戻る（途中で飛ばさない）
// ・「一度だけ」は話したら外れる。先に話させたいなら上に置く（特別扱いはしない）
// ・途中でフラグが立って新しく条件を満たした会話は、未読なので次に回ってくる
// 以前は「一度だけ」を最優先にし、残りを話しかけ回数で回していたため、
// 一番上に置いた会話が「一度だけ」に先を越されたうえ一巡後まで飛ばされていた。
function pickTopic(speakerId, topics) {
  let best = null;
  topics.forEach((t, i) => {
    const key = `${speakerId}:${i}`;
    if (t.once && usedOnce.has(key)) return;
    if (!checkCond(t.if)) return;
    if (!inDateRange(t)) return;
    const n = spokenCount[key] || 0;
    if (!best || n < best.n) best = { t, i, n };
  });
  return best;
}

// ---- イベント ----
// 会話や選択肢に { event: { type, ... } } を付けると、会話を閉じたあとに実行する。
// 管理画面の「イベント」欄から編集できる。知らない type は何もしない（＝機能が
// まだ公開されていない環境でも壊れない）。
// 旧形式の url / game / view もそのまま読めるようにしてある。
function eventOf(src) {
  if (!src) return null;
  if (src.event && src.event.type) return src.event;
  if (src.game) return { type: 'game', id: src.game };
  if (src.view) return { type: 'photos' };
  if (src.url) return { type: 'url', value: src.url };
  return null;
}

function runEvent(ev) {
  if (!ev) return false;
  if (ev.type === 'game') {
    if (ev.id === 'kodogu') {
      if (!window.Kodogu) return false;
      startKodogu();
      return true;
    }
    if (!window.Shooter) return false;
    startMinigame();
    return true;
  }
  if (ev.type === 'photos') {
    if (!window.Photos) return false;
    startViewer();
    return true;
  }
  if (ev.type === 'url' && ev.value) {
    window.location.href = ev.value; // 会話を終えてからページ移動（例: ドアから退出）
    return true;
  }
  return false;
}

// isObject: 家具など人物以外。名前欄は出さずセリフだけ見せる
function startDialog(speakerId, data, isObject) {
  const picked = pickTopic(speakerId, data.topics || []);
  if (!picked) return;
  const { t, i } = picked;
  if (t.once) usedOnce.add(`${speakerId}:${i}`);
  spokenCount[`${speakerId}:${i}`] = (spokenCount[`${speakerId}:${i}`] || 0) + 1;
  talkCount[speakerId] = (talkCount[speakerId] || 0) + 1;
  updateMetAll();
  dialog.active = true;
  dialog.name = isObject ? '' : (data.name || speakerId);
  dialog.lines = t.lines && t.lines.length ? expandLines(t.lines) : ['……'];
  dialog.lineIdx = 0;
  dialog.chars = 0;
  dialog.phase = 'lines';
  dialog.choices = t.choices && t.choices.length ? t.choices : null;
  dialog.choiceIdx = 0;
  dialog.pendingSet = t.set || null;
  dialog.pendingEvent = eventOf(t);
}

function endDialog() {
  if (dialog.pendingSet) flags[dialog.pendingSet] = true;
  dialog.active = false;
  dialog.choices = null;
  dialog.pendingSet = null;
  const ev = dialog.pendingEvent;
  dialog.pendingEvent = null;
  runEvent(ev);
}

// ---- ミニゲーム（アーケード筐体）----
const hintEl = document.getElementById('hint');
const HINT_RPG = hintEl ? hintEl.innerHTML : '';
const HINT_GAME = '矢印キー / WASD で移動、<b>Z</b> か <b>スペース</b> でショット（押しっぱなしで連射）';

function startMinigame() {
  if (!window.Shooter) return;
  for (const k in keys) keys[k] = false; // 移動キーを持ち越さない
  if (btnA) { btnA.textContent = 'ショット'; btnA.classList.add('shot'); }
  if (hintEl) hintEl.innerHTML = HINT_GAME;
  Shooter.start(() => {
    for (const k in keys) keys[k] = false;
    if (btnA) { btnA.textContent = '話す'; btnA.classList.remove('shot'); }
    if (hintEl) hintEl.innerHTML = HINT_RPG;
  });
}

// ---- 開運小道具ゲーム（小道具箱）----
function startKodogu() {
  for (const k in keys) keys[k] = false;
  earn('played_kodogu');
  Kodogu.start(() => { for (const k in keys) keys[k] = false; });
}

// ---- 写真ビューア（ノートパソコン）----
const HINT_PHOTO = '<b>←→</b> で写真を送る、<b>Z</b> か <b>スペース</b> で閉じる';

function startViewer() {
  if (!window.Photos) return;
  for (const k in keys) keys[k] = false;
  if (btnA) { btnA.textContent = '閉じる'; btnA.classList.add('shot'); }
  if (hintEl) hintEl.innerHTML = HINT_PHOTO;
  Photos.start(() => {
    resetTransform();   // ビューアがキャンバスの解像度を変えるので戻す
    for (const k in keys) keys[k] = false;
    if (btnA) { btnA.textContent = '話す'; btnA.classList.remove('shot'); }
    if (hintEl) hintEl.innerHTML = HINT_RPG;
  });
}

// ---- 対象検索 ----
function nearestNpc() {
  let best = null, bestD = 22;
  for (const n of npcs) {
    const d = Math.hypot(n.x - player.x, n.y - player.y);
    if (d < bestD) { bestD = d; best = n; }
  }
  return best;
}
function nearestObject() {
  let best = null, bestD = 20;
  for (const o of objectSpots) {
    const d = Math.hypot(o.x - player.x, o.y - player.y);
    if (d < bestD) { bestD = d; best = o; }
  }
  return best;
}

// ---- アクション（Z/スペース/話すボタン）----
function action() {
  if (!introDone) return; // 導入演出中は話しかけられない（移動と同じ扱い）
  if (window.Shooter && Shooter.active) { Shooter.press(); return; }
  if (window.Photos && Photos.active) { Photos.press(); return; }
  if (window.Kodogu && Kodogu.active) return;
  if (!scenario) return;
  if (dialog.active) {
    if (dialog.phase === 'choice') {
      const c = dialog.choices[dialog.choiceIdx];
      if (c.set) flags[c.set] = true;
      const cev = eventOf(c);
      if (cev) dialog.pendingEvent = cev;   // 選択肢のイベントは会話側より優先
      dialog.choices = null;
      if (c.lines && c.lines.length) {
        dialog.lines = expandLines(c.lines);
        dialog.lineIdx = 0;
        dialog.chars = 0;
        dialog.phase = 'lines';
      } else {
        endDialog();
      }
      return;
    }
    const line = dialog.lines[dialog.lineIdx];
    if (dialog.chars < line.length) {
      dialog.chars = line.length;
    } else if (dialog.lineIdx < dialog.lines.length - 1) {
      dialog.lineIdx++; dialog.chars = 0;
    } else if (dialog.choices) {
      dialog.phase = 'choice';
      dialog.choiceIdx = 0;
    } else {
      endDialog();
    }
    return;
  }
  const npc = nearestNpc();
  if (npc && scenario.npcs[npc.id]) { startDialog(npc.id, scenario.npcs[npc.id]); return; }
  const obj = nearestObject();
  if (obj && scenario.objects[obj.id]) startDialog(obj.id, scenario.objects[obj.id], true);
}

function moveCursor(dir) {
  if (!(dialog.active && dialog.phase === 'choice')) return false;
  const n = dialog.choices.length;
  if (dir === 'up') dialog.choiceIdx = (dialog.choiceIdx + n - 1) % n;
  if (dir === 'down') dialog.choiceIdx = (dialog.choiceIdx + 1) % n;
  return true;
}

// ---- 導入演出 ----
// 黒画面にタイトル → 画面全体のモザイクが2秒かけて解けて楽屋が現れる
const introEl = document.getElementById('intro');
const INTRO_HOLD_MS = 1000;    // 黒画面＋タイトルの時間
const INTRO_MOSAIC_MS = 2000;  // モザイクが解けるまでの時間
const MOSAIC_MAX = 22;         // 最大のモザイク粒（論理px）
const mosCv = document.createElement('canvas');
const mosCtx = mosCv.getContext('2d');
let introT0 = null;            // 準備完了時刻
let introDone = !introEl;

function startIntro() {
  if (introT0 !== null) return;
  introT0 = Date.now();
  setTimeout(() => introEl.classList.add('go'), INTRO_HOLD_MS);
  setTimeout(() => {
    introEl.classList.add('done');
    introDone = true;
    if (confettiOnStart) startConfetti();   // お祝い期間中は、モザイクが解けた瞬間に紙吹雪
  }, INTRO_HOLD_MS + INTRO_MOSAIC_MS);
}

// 描き終えた画面を一度小さく縮めてから拡大し直してモザイクにする（演出中の2秒だけ動く）
function applyMosaic() {
  if (introDone) return;
  const t = Date.now() - introT0 - INTRO_HOLD_MS;
  const p = t <= 0 ? 0 : Math.min(1, t / INTRO_MOSAIC_MS);
  const block = Math.max(1, Math.round(MOSAIC_MAX * Math.pow(1 - p, 1.6)));
  if (block <= 1) return;
  const sw = Math.ceil(VW / block), sh = Math.ceil(VH / block);
  mosCv.width = sw; mosCv.height = sh;
  mosCtx.imageSmoothingEnabled = false;
  mosCtx.drawImage(canvas, 0, 0, sw, sh);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // キャンバス実ピクセルで塗り直す
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(mosCv, 0, 0, sw, sh, 0, 0, canvas.width, canvas.height);
  ctx.restore();
}

// ---- 入力 ----
const keys = {};
addEventListener('keydown', e => {
  if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' '].includes(e.key)) e.preventDefault();
  if (dialog.active && dialog.phase === 'choice') {
    if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') { moveCursor('up'); return; }
    if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') { moveCursor('down'); return; }
  }
  keys[e.key.toLowerCase()] = true;
  if (e.key === 'z' || e.key === 'Z' || e.key === ' ' || e.key === 'Enter') action();
});
addEventListener('keyup', e => { keys[e.key.toLowerCase()] = false; });

// モバイルパッド
document.querySelectorAll('#dpad .pbtn').forEach(b => {
  const dir = b.dataset.dir;
  const map = { up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright' };
  const on = e => {
    e.preventDefault();
    if ((dir === 'up' || dir === 'down') && moveCursor(dir)) return;
    keys[map[dir]] = true;
  };
  const off = e => { e.preventDefault(); keys[map[dir]] = false; };
  b.addEventListener('touchstart', on); b.addEventListener('touchend', off);
  b.addEventListener('mousedown', on); b.addEventListener('mouseup', off);
});
const btnA = document.getElementById('btnA');
// 押しっぱなしを keys['z'] に流すのはミニゲームの連射用
const aOn = e => { e.preventDefault(); keys['z'] = true; action(); };
const aOff = e => { e.preventDefault(); keys['z'] = false; };
btnA.addEventListener('touchstart', aOn); btnA.addEventListener('touchend', aOff);
btnA.addEventListener('mousedown', aOn); btnA.addEventListener('mouseup', aOff);

// ---- 更新 ----
function collides(x, y) {
  const fx = x + 4, fy = y + 12, fw = 8, fh = 4;
  if (fx < 0 || fx + fw > W || fy + fh > H) return true;
  for (const s of solids) {
    if (fx < s.x + s.w && fx + fw > s.x && fy < s.y + s.h && fy + fh > s.y) return true;
  }
  for (const n of npcs) {
    if (fx < n.x + 12 && fx + fw > n.x + 4 && fy < n.y + 16 && fy + fh > n.y + 10) return true;
  }
  return false;
}

function update() {
  if (!introDone) return; // 導入演出（黒画面〜モザイクが解けるまで）の間は動かさない
  if (dialog.active) {
    if (dialog.phase === 'lines' && dialog.chars < dialog.lines[dialog.lineIdx].length) dialog.chars += 0.5;
    return;
  }
  let dx = 0, dy = 0;
  if (keys['arrowup'] || keys['w']) dy = -1;
  if (keys['arrowdown'] || keys['s']) dy = 1;
  if (keys['arrowleft'] || keys['a']) dx = -1;
  if (keys['arrowright'] || keys['d']) dx = 1;
  if (dx && dy) { dx *= 0.707; dy *= 0.707; }
  const nx = player.x + dx * player.speed;
  const ny = player.y + dy * player.speed;
  if (!collides(nx, player.y)) player.x = nx;
  if (!collides(player.x, ny)) player.y = ny;
}

// ---- 描画 ----
function drawRoom() {
  for (let x = 0; x < W; x += 16) {
    for (let y = 0; y < WALL; y += 16) if (usable('tile_wall')) ctx.drawImage(img.tile_wall, x, y);
    for (let y = WALL; y < H; y += 16) if (usable('tile_floor')) ctx.drawImage(img.tile_floor, x, y);
  }
  for (const f of furniture) {
    ctx.drawImage(img[f.n], f.x, f.y);
    if (f.text) drawFurnitureText(f);
  }
}

// 家具に載せる文字（お祝いの絨毯など）。ドット絵に漢字を描き込むと潰れて読めないので、
// 会話ウィンドウと同じく高解像度の文字をスプライトの中央に重ねる。
// 1行ずつ描き、「#」で始まる行は大きな金文字になる。
const FT_SMALL = { font: '7px "Hiragino Mincho ProN", "Yu Mincho", serif', h: 9, color: '#f4eddd' };
const FT_LARGE = { font: 'bold 12px "Hiragino Mincho ProN", "Yu Mincho", serif', h: 14, color: '#f2d178' };
function drawFurnitureText(f) {
  const im = img[f.n];
  const lines = (Array.isArray(f.text) ? f.text : String(f.text).split('\n'))
    .map(l => String(l)).filter(l => l.trim() !== '')
    .map(l => (l.startsWith('#') || l.startsWith('＃')) ? { s: l.slice(1).trim(), st: FT_LARGE } : { s: l, st: FT_SMALL });
  if (!lines.length) return;
  const total = lines.reduce((a, l) => a + l.st.h, 0);
  let y = f.y + (im.height - total) / 2;
  const cx = f.x + im.width / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const l of lines) {
    ctx.font = l.st.font;
    const ty = y + l.st.h / 2;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';           // 地の模様に埋もれないよう薄い影を敷く
    ctx.fillText(l.s, cx + 0.5, ty + 0.5);
    ctx.fillStyle = l.st.color;
    ctx.fillText(l.s, cx, ty);
    y += l.st.h;
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

// ---- 紙吹雪 ----
// 期間限定フラグで「冒頭に紙吹雪」が付いているときだけ、楽屋に入った瞬間に一度だけ舞う。
// ずっと降らせると会話の邪魔になるので、7秒ほどで降り切って終わり。
const CONFETTI_COLORS = ['#c0392b', '#e3b23c', '#f2d178', '#9ee1ff', '#f4eddd', '#ff8fb0'];
let confetti = null;
function startConfetti() {
  confetti = [];
  for (let i = 0; i < 110; i++) {
    confetti.push({
      x: Math.random() * VW,
      y: -4 - Math.random() * VH * 1.1,      // 画面の上に縦に並べておき、時間差で降らせる
      vy: 0.7 + Math.random() * 0.7,
      sway: Math.random() * Math.PI * 2,
      swaySp: 0.04 + Math.random() * 0.05,
      amp: 0.3 + Math.random() * 0.6,
      w: Math.random() < 0.5 ? 2 : 3,
      c: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    });
  }
}
function drawConfetti() {
  if (!confetti) return;
  let alive = 0;
  for (const p of confetti) {
    p.y += p.vy;
    p.sway += p.swaySp;
    p.x += Math.sin(p.sway) * p.amp;
    if (p.y > VH + 4) continue;
    alive++;
    if (p.y < -4) continue;
    ctx.fillStyle = p.c;
    // 揺れの向きで幅を変えて、紙がひらひら裏返る感じを出す
    const w = Math.abs(Math.cos(p.sway)) > 0.5 ? p.w : 1;
    ctx.fillRect(Math.round(p.x), Math.round(p.y), w, 2);
  }
  if (!alive) confetti = null;
}

function drawSprites() {
  const all = [...npcs, player].sort((a, b) => a.y - b.y);
  for (const s of all) if (usable(s.id)) ctx.drawImage(img[s.id], Math.round(s.x), Math.round(s.y));
  if (!dialog.active) {
    const npc = nearestNpc();
    if (npc) {
      ctx.fillStyle = '#f2d178';
      ctx.font = 'bold 8px monospace';
      ctx.fillText('!', Math.round(npc.x) + 7, Math.round(npc.y) - 2);
    } else {
      const obj = nearestObject();
      if (obj) {
        ctx.fillStyle = '#9ee1ff';
        ctx.font = 'bold 8px monospace';
        ctx.textAlign = 'center';
        // メンバーの「！」と同じく、対象そのものに被らないよう真上に出す
        ctx.fillText('?', Math.round(obj.x), Math.round(obj.top) - 3);
        ctx.textAlign = 'left';
      }
    }
  }
}

function wrapText(text, maxW, x, yStart, lineH) {
  let line = '', ty = yStart;
  for (const ch of text) {
    if (ctx.measureText(line + ch).width > maxW) {
      ctx.fillText(line, x, ty);
      ty += lineH; line = ch;
    } else line += ch;
  }
  ctx.fillText(line, x, ty);
  return ty;
}

function drawDialog() {
  if (!dialog.active) return;
  const bx = 6, by = VH - 52, bw = VW - 12, bh = 46;
  ctx.fillStyle = 'rgba(17,17,17,0.92)';
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = '#dde4e8';
  ctx.lineWidth = 1;
  ctx.strokeRect(bx + 1.5, by + 1.5, bw - 3, bh - 3);
  if (dialog.name) {
    ctx.fillStyle = '#f2d178';
    ctx.font = 'bold 8px sans-serif';
    ctx.fillText(dialog.name, bx + 7, by + 11);
  }
  ctx.fillStyle = '#ffffff';
  ctx.font = '7px sans-serif';
  const text = dialog.lines[dialog.lineIdx].slice(0, Math.floor(dialog.chars));
  // 名前欄が無いときはその分セリフを上に詰める
  wrapText(text, bw - 18, bx + 7, by + (dialog.name ? 21 : 13), 9);
  const lineDone = Math.floor(dialog.chars) >= dialog.lines[dialog.lineIdx].length;
  if (dialog.phase === 'lines' && lineDone && (Date.now() / 400 | 0) % 2) {
    ctx.fillStyle = '#f2d178';
    ctx.fillText('▼', bx + bw - 12, by + bh - 6);
  }
  // 選択肢ウィンドウ
  if (dialog.phase === 'choice') {
    const ch = dialog.choices.length * 13 + 8;
    const cw = Math.max(...dialog.choices.map(c => ctx.measureText(c.label).width)) + 26;
    const cx = bx + bw - cw - 4, cy = by - ch - 2;
    ctx.fillStyle = 'rgba(17,17,17,0.95)';
    ctx.fillRect(cx, cy, cw, ch);
    ctx.strokeStyle = '#f2d178';
    ctx.strokeRect(cx + 1.5, cy + 1.5, cw - 3, ch - 3);
    dialog.choices.forEach((c, i) => {
      const ty = cy + 13 + i * 13;
      ctx.fillStyle = i === dialog.choiceIdx ? '#f2d178' : '#ffffff';
      if (i === dialog.choiceIdx) ctx.fillText('▶', cx + 5, ty);
      ctx.fillText(c.label, cx + 15, ty);
    });
  }
}

function drawBadge() {
  if (PREVIEW_AT) {
    // 日時プレビュー中は、いつの状態を見ているのかを出す
    const [, mo, d, hm] = PREVIEW_AT.match(/^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})$/);
    const label = previewConfirmed ? `${+mo}/${+d} ${hm} の表示` : 'プレビューできません';
    ctx.font = '7px sans-serif';
    const w = Math.ceil(ctx.measureText(label).width) + 8;
    // 左上はドアや壁ぎわの家具（確かめたい物が多い）に被るので、左下に置く
    ctx.fillStyle = previewConfirmed ? 'rgba(36,99,160,0.92)' : 'rgba(90,90,90,0.92)';
    ctx.fillRect(2, VH - 12, w, 10);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, 6, VH - 4);
  }
  if (!usingDraft) return;
  ctx.fillStyle = 'rgba(192,57,43,0.9)';
  ctx.fillRect(VW - 58, 2, 56, 10);
  ctx.fillStyle = '#fff';
  ctx.font = '7px sans-serif';
  ctx.fillText('下書きデータ', VW - 54, 10);
}

function frame() {
  if (loaded < total || !scenario || !periodsLoaded) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, VW, VH);
    ctx.fillStyle = '#b8c2c8';
    ctx.font = '10px monospace';
    ctx.fillText('Loading...', VW / 2 - 25, VH / 2);
  } else if (window.Shooter && Shooter.active) {
    // アーケード筐体のミニゲーム中は画面をまるごと明け渡す
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, VW, VH);
    Shooter.step(keys, ctx);
  } else if (window.Photos && Photos.active) {
    // ノートパソコンの写真ビューアも同じく画面をまるごと使う
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, VW, VH);
    Photos.step(keys, ctx);
  } else if (window.Kodogu && Kodogu.active) {
    // 小道具ゲームは全画面で重なっているので、楽屋は止めておく
  } else {
    if (!layoutReady) applyLayout();
    startIntro();
    update();
    // ワールド描画（カメラ分ずらす）
    const { cx, cy } = cameraPos();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, VW, VH);
    ctx.save();
    ctx.translate(-cx, -cy);
    drawRoom();
    drawSprites();
    ctx.restore();
    // UIはスクリーン座標で描画
    drawConfetti();
    drawDialog();
    drawBadge();
    applyMosaic();
  }
  requestAnimationFrame(frame);
}
frame();

// デバッグ・拡張用フック
window.__game = {
  player, dialog, action, flags, moveCursor,
  get scenario() { return scenario; },
  get npcs() { return npcs; },
  get objectSpots() { return objectSpots; },
};
