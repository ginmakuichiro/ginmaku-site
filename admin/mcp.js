/**
 * Claude 連携（MCP）。Claude のチャットから、公演の一覧・追加・修正・フライヤーの添付をするための接続口。
 *   /mcp … Streamable HTTP（状態なし）。Bearer トークンが必要（許可のしくみは mcp-auth.js）
 * 公演の保存は管理画面と同じ schedule.js を通る。削除の道具はわざと作っていない（削除は管理画面だけ）。
 */
import { bearer, canWrite, handleAuth, mcpStore, reply, CORS } from './mcp-auth.js';
import { TYPES, MAX_IMAGES, MAX_LINKS, LINK_LABEL_MAX, buildEntry, cleanLinks, isPublished, loadSchedule, saveEntry, versionOf } from './schedule.js';
import { ImageError, fetchImage, findSameImage, storeImage } from './images.js';

const SITE = 'https://ginmakuichiro.net';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PREFS = ['北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県'];

export const handlesMcp = p => p === '/mcp' || p.startsWith('/oauth/') || p.startsWith('/.well-known/');

export async function handleMcp(req, env, url) {
  if (url.pathname !== '/mcp') return handleAuth(req, env, url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return reply({ jsonrpc: '2.0', error: { code: -32000, message: 'POST で呼んでください' }, id: null }, 405, { allow: 'POST, OPTIONS' });

  const who = await bearer(req, env);
  if (!who.grant) {
    return reply({ jsonrpc: '2.0', error: { code: -32001, message: '許可が必要です（つなぎ直してください）' }, id: null }, 401,
      { 'www-authenticate': `Bearer ${who.invalid ? 'error="invalid_token", ' : ''}resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` });
  }
  const ver = req.headers.get('mcp-protocol-version');
  if (ver && !PROTOCOLS.includes(ver)) return reply({ jsonrpc: '2.0', error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${ver}` }, id: null }, 400);
  let msg; try { msg = await req.json(); } catch { return reply({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }, 400); }

  const cx = { env, origin: url.origin, user: who.user, write: canWrite(who.grant) };
  const out = [];
  for (const m of Array.isArray(msg) ? msg : [msg]) { const r = await rpc(m, cx); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202, headers: CORS });   // 通知だけのとき
  return reply(Array.isArray(msg) ? out : out[0]);
}

async function rpc(m, cx) {
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: m?.id ?? null };
  if (typeof m.method !== 'string') return null;   // 相手からの返事。受け取るだけ
  const note = m.id === undefined || m.id === null;
  const ok = result => (note ? null : { jsonrpc: '2.0', id: m.id, result });
  const fail = (code, message) => (note ? null : { jsonrpc: '2.0', id: m.id, error: { code, message } });
  try {
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ginmaku-hp', title: '銀幕HP スケジュール', version: '1.0.0' }, instructions: instructions(cx)
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: toolsFor(cx).map(describe) });
      case 'tools/call': {
        const t = toolsFor(cx).find(x => x.name === m.params?.name);
        if (t) return ok(await callTool(t, m.params.arguments, cx));
        return fail(-32602, TOOLS.some(x => x.name === m.params?.name)
          ? 'いまの接続は「見るだけ」です。登録や修正をするには、つなぎ直して「登録・修正もできるように許可する」を選んでください'
          : `Unknown tool: ${m.params?.name}`);
      }
      case 'resources/list': return ok({ resources: [] });
      case 'resources/templates/list': return ok({ resourceTemplates: [] });
      case 'prompts/list': return ok({ prompts: [] });
      default: return fail(-32601, `Method not found: ${m.method}`);
    }
  } catch (e) {
    console.error('mcp error', e);
    return fail(-32603, 'Internal error');
  }
}

const instructions = cx => [
  `バンド「銀幕一楼とTIMECAFE」の公式HP（${SITE}）の公演スケジュールです。いまの接続は ${cx.user} さんの許可で、${cx.write ? '見ることと、登録・修正ができます' : '見るだけです（登録・修正はできません）'}。`,
  '日付は YYYY-MM-DD、時刻は HH:MM、すべて日本時間です。',
  '一覧には解禁前（未公開）の公演も含まれます。published が false の公演の内容は、外に出す文章に書かないでください。',
  '保存するとすぐに公開サイトへ出ます（publish_at が未来の公演を除く）。登録・修正の前に、内容をユーザーに示して確かめてください。',
  '公演の削除はできません。削除は管理画面で行います。',
].join('\n');

/* ---------- 公演データ ⇔ Claude に見せる形 ---------- */

const imageUrl = (cx, id) => `${cx.origin}/img/${id}`;
const eventUrl = id => `${SITE}/event?id=${id}`;

/** 管理画面のフォームの項目を、道具の引数と同じ名前に直す */
function toView(e) {
  const pref = e.pref || '';
  return {
    date: e.date, form: e.type, form_other: e.typeLabel || '', title: e.title, venue: e.venue,
    prefecture: !pref || PREFS.includes(pref) ? pref : 'other', region_other: !pref || PREFS.includes(pref) ? '' : pref,
    open: e.open || '', start: e.start || '',
    prices: (e.tickets || []).map(t => ({ label: t.name, amount: Number(t.price) })),
    drink: e.drink || '', lineup: e.lineup || '', links: cleanLinks({ links: e.links?.length ? e.links : undefined, link: e.link }),
    reservation_form: !!e.reserve, notes: e.note || '', publish_at: e.publishAt || ''
  };
}
async function fullView(e, cx) {
  return { id: e.id, ...toView(e), images: (e.images || []).map(id => ({ image_id: id, url: imageUrl(cx, id) })), published: isPublished(e), url: eventUrl(e.id), version: await versionOf(e) };
}

/* ---------- 入力の確認 ---------- */

/** ユーザーに見せるエラー。data には、次にどうするかを決めるための情報を入れる */
class ToolError extends Error { constructor(message, data) { super(message); this.data = data; } }

const isBlank = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
const text = (max, multiline) => (v, name, errs) => {
  if (isBlank(v)) return '';
  if (typeof v !== 'string') { errs.push(`${name} は文字で渡してください`); return ''; }
  const s = v.replace(/\r\n?/g, '\n').trim();
  if (!multiline && s.includes('\n')) errs.push(`${name} に改行は使えません`);
  if (s.length > max) errs.push(`${name} が長すぎます（${max}文字まで。いまは${s.length}文字）`);
  return s;
};
const oneOf = (values) => (v, name, errs) => {
  if (isBlank(v)) return '';
  if (!values.includes(v)) errs.push(`${name} の値「${v}」は使えません。使える値: ${values.join(' / ')}`);
  return v;
};
const time = (v, name, errs) => {
  if (isBlank(v)) return '';
  if (typeof v !== 'string' || !/^([01]\d|2\d):[0-5]\d$/.test(v)) errs.push(`${name} は 18:30 のように HH:MM で渡してください（深夜は 24:30 のようにも書けます）`);
  return v;
};
const list = (max, item) => (v, name, errs) => {
  if (isBlank(v)) return [];
  if (!Array.isArray(v)) { errs.push(`${name} は並び（配列）で渡してください`); return []; }
  if (v.length > max) errs.push(`${name} は${max}件までです`);
  return v.map((x, i) => {
    if (!x || typeof x !== 'object') { errs.push(`${name} の${i + 1}件目の形が正しくありません`); return {}; }
    return item(x, `${name} の${i + 1}件目`, errs);
  });
};
const price = (x, at, errs) => {
  const label = typeof x.label === 'string' ? x.label.trim() : '';
  if (!label) errs.push(`${at}に label（前売・当日など）がありません`);
  if (label.length > 60) errs.push(`${at}の label が長すぎます（60文字まで）`);
  if (!Number.isInteger(x.amount) || x.amount < 0 || x.amount > 9999999) errs.push(`${at}の amount は、円の整数（3000 など。「¥」や「,」はなし）で渡してください`);
  return { label, amount: x.amount };
};
const link = (x, at, errs) => {
  const label = isBlank(x.label) ? '' : String(x.label).trim(), url = String(x.url || '').trim();
  if (label.length > LINK_LABEL_MAX) errs.push(`${at}の label が長すぎます（${LINK_LABEL_MAX}文字まで）`);
  let ok = false; try { ok = ['http:', 'https:'].includes(new URL(url).protocol); } catch { /* 形が違う */ }
  if (!ok || url.length > 2000) errs.push(`${at}の url は、http:// か https:// から始まるURLで渡してください`);
  return { label, url };
};
const publishAt = (v, name, errs) => {
  if (isBlank(v)) return '';
  const m = typeof v === 'string' && v.trim().match(/^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::\d{2})?(?:\+09:00)?$/);
  if (!m || !isDate(m[1])) { errs.push(`${name} は日本時間で 2027-01-01T20:00 のように渡してください`); return ''; }
  return `${m[1]}T${m[2]}:${m[3]}`;
};

const FIELDS = {
  date: { check: (v, n, errs) => { if (!isDate(v)) errs.push(`${n} は 2027-01-31 のように、ある日付を YYYY-MM-DD で渡してください`); return v; }, required: true,
    schema: { type: 'string', description: '公演日 YYYY-MM-DD（日本時間）' } },
  form: { check: oneOf(TYPES), required: true,
    schema: { type: 'string', enum: TYPES, description: '出演形態。band=バンド（フルメンバー）/ band_support=バンド（keyサポート）/ solo_acoustic=銀幕一楼ソロ弾き語り / solo=銀幕一楼ソロ / other=その他（form_other に書く）' } },
  form_other: { check: text(60), schema: { type: 'string', description: 'form が other のときの出演形態（例: DJ出演）' } },
  title: { check: text(200), required: true, schema: { type: 'string', description: '公演のタイトル' } },
  venue: { check: text(200), required: true, schema: { type: 'string', description: '会場' } },
  prefecture: { check: oneOf([...PREFS, 'other']), schema: { type: 'string', enum: ['', ...PREFS, 'other'], description: '会場の都道府県（正式名称）。海外などは other にして region_other に書く' } },
  region_other: { check: text(60), schema: { type: 'string', description: 'prefecture が other のときの地域（例: 台湾・台北）' } },
  open: { check: time, schema: { type: 'string', description: '開場時刻 HH:MM' } },
  start: { check: time, schema: { type: 'string', description: '開演時刻 HH:MM' } },
  prices: { check: list(20, price), schema: { type: 'array', maxItems: 20, description: 'チケット料金。表示する順に並べる', items: { type: 'object', properties: { label: { type: 'string', description: '前売・当日など' }, amount: { type: 'integer', minimum: 0, description: '円' } }, required: ['label', 'amount'], additionalProperties: false } } },
  drink: { check: text(100), schema: { type: 'string', description: 'ドリンク代の表記（例: +1drink ¥600）' } },
  lineup: { check: text(5000, true), schema: { type: 'string', description: '出演者。改行区切り。対バンを含む全員' } },
  links: { check: list(MAX_LINKS, link), schema: { type: 'array', maxItems: MAX_LINKS, description: 'チケットや詳細のリンク。label がボタンの文字になる（e+、ローチケなど）。label が空なら「チケット・詳細はこちら」', items: { type: 'object', properties: { label: { type: 'string', maxLength: LINK_LABEL_MAX }, url: { type: 'string', description: 'http か https のURL' } }, required: ['url'], additionalProperties: false } } },
  reservation_form: { check: (v, n, errs) => { if (isBlank(v)) return false; if (typeof v !== 'boolean') errs.push(`${n} は true か false で渡してください`); return v; },
    schema: { type: 'boolean', description: '「チケット取り置きフォーム」のリンクを載せるか（既定 false）' } },
  notes: { check: text(5000, true), schema: { type: 'string', description: '備考（改行可）' } },
  publish_at: { check: publishAt, schema: { type: 'string', description: '公開日時（情報解禁）。日本時間 YYYY-MM-DDTHH:MM。空だと即公開、未来なら、その時刻まで公開サイトに出ない' } }
};
const REQUIRED = Object.keys(FIELDS).filter(k => FIELDS[k].required);

/**
 * 引数を確かめて、{ view: 全項目を合わせた内容, given: 渡された項目名 } を返す。
 * base は今の内容（新規なら空）。渡されなかった項目は base のまま。
 */
function checkEvent(args, base, isNew) {
  const errs = [], view = { ...base }, given = [];
  for (const [k, f] of Object.entries(FIELDS)) {
    if (!(k in args) || args[k] === undefined || (isNew && args[k] === null)) {
      if (isNew && f.required) errs.push(`${k} は必須です`);
      continue;
    }
    given.push(k);
    const before = errs.length;
    const v = f.required && isBlank(args[k]) ? null : f.check(args[k], k, errs);
    if (errs.length > before) continue;
    if (f.required && isBlank(v)) errs.push(`${k} は必須なので、空にできません`);
    else view[k] = v;
  }
  // 「その他」と自由入力は組で使う
  for (const [sel, free, what] of [['form', 'form_other', '出演形態'], ['prefecture', 'region_other', '地域']]) {
    if (!given.includes(sel) && !given.includes(free)) continue;
    if (view[sel] === 'other') { if (!view[free]) errs.push(`${sel} が other のときは、${free} に${what}を書いてください`); }
    else if (given.includes(free) && view[free]) errs.push(`${free} は、${sel} を other にしたときだけ使えます`);
    else view[free] = '';
  }
  if (errs.length) throw new ToolError('入力に直すところがあります:\n' + [...new Set(errs)].map(e => '・' + e).join('\n'));
  return { view, given };
}

/** 引数の形の内容を、管理画面のフォームが送る形にする */
const toForm = v => ({
  date: v.date, title: v.title, venue: v.venue, type: v.form, typeLabel: v.form_other,
  pref: v.prefecture === 'other' ? v.region_other : v.prefecture, open: v.open, start: v.start,
  tickets: (v.prices || []).map(p => ({ name: p.label, price: String(p.amount) })), drink: v.drink, lineup: v.lineup, links: v.links || [],
  reserve: v.reservation_form, note: v.notes, publishAt: v.publish_at
});
// 引数の名前 → 保存している項目の名前（修正のとき、渡された項目だけを書き換えるため）
const STORED = {
  date: ['date'], title: ['title'], venue: ['venue'], form: ['type', 'typeLabel'], form_other: ['typeLabel'], prefecture: ['pref'], region_other: ['pref'],
  open: ['open'], start: ['start'], prices: ['tickets'], drink: ['drink'], lineup: ['lineup'], links: ['links', 'link'], reservation_form: ['reserve'], notes: ['note'], publish_at: ['publishAt']
};

/* ---------- 道具 ---------- */

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const schemas = Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.schema]));
/** 修正では null（空にする）も受け付ける */
const nullable = s => ({ ...s, type: [s.type, 'null'], ...(s.enum ? { enum: [...s.enum, null] } : {}) });
const ID = { type: 'string', description: '公演ID（list_events の id）' };
const IMAGE_URL = '画像のURL。https のみ。JPEG・PNG・WebP、15MBまで。Googleドライブの共有リンク（「リンクを知っている全員」が見られるもの）も使える';

async function findEvent(cx, id) {
  if (typeof id !== 'string' || !id) throw new ToolError('id（公演ID）を渡してください。list_events で確かめられます');
  const e = (await loadSchedule(cx.env)).find(x => x.id === id);
  if (!e) throw new ToolError(`公演ID「${id}」は見つかりません。list_events で確かめてください`);
  return e;
}
const publishNote = e => isPublished(e) ? '公開サイトに出ています（反映まで1〜2分かかることがあります）' : `まだ公開されていません。${e.publishAt.replace('T', ' ')}（日本時間）に公開されます`;
const summary = e => ({ id: e.id, date: e.date, title: e.title, venue: e.venue, published: isPublished(e) });

/** 画像を1枚取り込んで保存する。付いている画像と同じなら { same: 画像ID } */
async function importImage(cx, imageUrl, attached) {
  const img = await fetchImage(imageUrl);
  const same = await findSameImage(cx.env, attached, img.hash);
  return same ? { same } : { id: await storeImage(cx.env, img) };
}
const dropImages = (cx, ids) => Promise.all(ids.map(id => cx.env.DATA.delete(id)));

/** 画像の並びを書き換える。ほかの編集とぶつかったら、読み直してやり直す */
async function editImages(cx, id, change) {
  for (let n = 0; n < 5; n++) {
    const e = await findEvent(cx, id);
    const r = await saveEntry(cx.env, { ...e, images: change(e.images || []) }, { expected: await versionOf(e) });
    if (r.ok) return r.entry;
  }
  throw new ToolError('ほかの編集と重なって保存できませんでした。少し待ってやり直してください');
}
const imagesFull = () => new ToolError(`画像は${MAX_IMAGES}枚までです。先に remove_event_image で外してください`);

const TOOLS = [
  {
    name: 'list_events', title: '公演の一覧', annotations: { readOnlyHint: true, openWorldHint: false },
    description: '登録済みの公演を日付順に返す。解禁前（未公開）の公演も含み、published で区別できる。既定では今日以降だけ。過去も見るときは include_past か from を指定する。',
    inputSchema: obj({
      from: { type: 'string', description: 'この日から YYYY-MM-DD（過去の日付を指定すれば、include_past なしで過去も返す）' }, to: { type: 'string', description: 'この日まで YYYY-MM-DD' },
      include_past: { type: 'boolean', description: '終わった公演も含める（既定 false）' }, include_unpublished: { type: 'boolean', description: '未公開の公演も含める（既定 true）' }
    }),
    async run(a, cx) {
      for (const k of ['from', 'to']) if (!isBlank(a[k]) && !isDate(a[k])) throw new ToolError(`${k} は YYYY-MM-DD で渡してください`);
      for (const k of ['include_past', 'include_unpublished']) if (!isBlank(a[k]) && typeof a[k] !== 'boolean') throw new ToolError(`${k} は true か false で渡してください`);
      const from = a.from || (a.include_past ? '' : today());
      const events = (await loadSchedule(cx.env))
        .filter(e => e.date >= from && (!a.to || e.date <= a.to) && (a.include_unpublished !== false || isPublished(e)))
        .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
        .map(e => ({ id: e.id, date: e.date, title: e.title, venue: e.venue, form: e.type, publish_at: e.publishAt || '', published: isPublished(e), image_count: (e.images || []).length, reservation_form: !!e.reserve, url: eventUrl(e.id) }));
      return { today: today(), count: events.length, events };
    }
  },
  {
    name: 'get_event', title: '公演の詳細', annotations: { readOnlyHint: true, openWorldHint: false },
    description: '公演1件の全項目と、画像ごとの image_id・URL を返す。version は update_event の expected_version に使う。',
    inputSchema: obj({ id: ID }, ['id']),
    async run(a, cx) { return fullView(await findEvent(cx, a.id), cx); }
  },
  {
    name: 'create_event', title: '公演を登録', write: true, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: [
      '公演を新しく登録する。日時はすべて日本時間。',
      '【注意】publish_at が空だと、登録した瞬間に公開される。解禁前の公演は登録しない。',
      '登録の前に list_events で、同じ日の公演がないか確かめる。同じ公演日の公演があると登録せず、その公演を返す。別の公演だと確かめたときだけ allow_same_date: true で登録し直す。',
      '画像の取り込みだけ失敗したときは、公演は登録し、失敗した画像と理由を image_errors に返す（あとから add_event_image で足せる）。'
    ].join('\n'),
    inputSchema: obj({
      ...schemas,
      image_urls: { type: 'array', maxItems: MAX_IMAGES, items: { type: 'string' }, description: `フライヤーなどの画像（最大${MAX_IMAGES}枚。1枚目が先頭）。${IMAGE_URL}` },
      allow_same_date: { type: 'boolean', description: '同じ日に別の公演があると確かめたうえで登録するとき true' }
    }, REQUIRED),
    async run(a, cx) {
      const { view, given } = checkEvent(a, {}, true);
      const urls = isBlank(a.image_urls) ? [] : a.image_urls;
      if (!Array.isArray(urls) || urls.some(u => typeof u !== 'string')) throw new ToolError('image_urls は、URLの並び（配列）で渡してください');
      if (urls.length > MAX_IMAGES) throw new ToolError(`image_urls は${MAX_IMAGES}件までです`);
      const sameDate = same => new ToolError(
        `${view.date} には、すでに公演が登録されています。登録しませんでした。\n同じ公演なら update_event で直してください。別の公演だと確かめたときだけ、allow_same_date: true をつけて登録してください。`,
        { existing: same.map(summary) });
      if (a.allow_same_date !== true) {
        const same = (await loadSchedule(cx.env)).filter(e => e.date === view.date);
        if (same.length) throw sameDate(same);
      }
      const images = [], imageErrors = [];
      for (const u of urls) {
        try {
          const r = await importImage(cx, u, images);
          if (r.id) images.push(r.id); else imageErrors.push({ url: u, reason: 'ほかの画像と同じものなので、足しませんでした' });
        } catch (e) {
          if (!(e instanceof ImageError)) console.error('image import failed', e);
          imageErrors.push({ url: u, reason: e instanceof ImageError ? e.message : '画像の取り込みに失敗しました。時間をおいて add_event_image でやり直してください' });
        }
      }
      let r;
      try { r = await saveEntry(cx.env, buildEntry({ ...toForm(view), images }), { uniqueDate: a.allow_same_date !== true }); }
      catch (e) { await dropImages(cx, images); throw e; }
      if (!r.ok) { await dropImages(cx, images); throw sameDate(r.same); }
      await log(cx, 'create_event', r.entry, [...given, ...(images.length ? ['images'] : [])]);
      return {
        message: '公演を登録しました。' + publishNote(r.entry) + (imageErrors.length ? `。画像${imageErrors.length}枚は付けられませんでした` : ''),
        id: r.entry.id, url: eventUrl(r.entry.id), ...(imageErrors.length ? { image_errors: imageErrors } : {}), event: await fullView(r.entry, cx)
      };
    }
  },
  {
    name: 'update_event', title: '公演を修正', write: true, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: [
      '登録済みの公演を直す。日時はすべて日本時間。渡した項目だけが変わり、渡さなかった項目・画像はそのまま。空にしたいときは null か空の値を渡す。',
      'prices と links は並びごと置き換わるので、残したい行も全部渡す。画像は add_event_image / remove_event_image で直す。',
      '先に get_event で今の内容を見て、その version を expected_version に渡す。その後に管理画面などで変わっていたら更新せず、最新の内容を返す。',
      '【注意】publish_at を空にすると、その瞬間に公開される。解禁前の公演の publish_at は空にしない。解禁前の公演は登録しない。',
      '公演日を変えるときは、list_events で同じ日の公演がないか確かめる。'
    ].join('\n'),
    inputSchema: obj({ id: ID, expected_version: { type: 'string', description: 'get_event で返ってきた version' }, ...Object.fromEntries(Object.entries(schemas).map(([k, s]) => [k, FIELDS[k].required ? s : nullable(s)])) }, ['id', 'expected_version']),
    async run(a, cx) {
      if (typeof a.expected_version !== 'string' || !a.expected_version) throw new ToolError('expected_version がありません。get_event で今の内容を見て、その version を渡してください');
      const cur = await findEvent(cx, a.id);
      const stale = async e => new ToolError('この公演は、ほかの編集で内容が変わっています。更新しませんでした。最新の内容を確かめて、その version でやり直してください。', { latest: await fullView(e, cx) });
      if ((await versionOf(cur)) !== a.expected_version) throw await stale(cur);
      const before = toView(cur);
      const { view, given } = checkEvent(a, before, false);
      if (!given.length) throw new ToolError('変える項目がありません。直したい項目を渡してください');
      // 渡された項目だけを書き換える（ほかの項目は、保存されているものに手を付けない）
      const built = buildEntry(toForm(view), cur.id), next = { ...cur };
      for (const k of given) for (const s of STORED[k]) next[s] = built[s];
      const after = toView(next);
      const changes = Object.keys(FIELDS).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map(k => ({ field: k, before: before[k], after: after[k] }));
      if (!changes.length) return { message: '今の内容と同じなので、何も変えていません', id: cur.id, url: eventUrl(cur.id), changes, version: a.expected_version };
      const r = await saveEntry(cx.env, next, { expected: a.expected_version });
      if (!r.ok) { if (r.reason === 'changed') throw await stale(r.current); throw new ToolError('この公演は、ほかの操作で削除されています。更新しませんでした'); }
      await log(cx, 'update_event', r.entry, changes.map(c => c.field));
      return { message: '公演を直しました。' + publishNote(r.entry), id: r.entry.id, url: eventUrl(r.entry.id), changes, version: await versionOf(r.entry) };
    }
  },
  {
    name: 'add_event_image', title: 'フライヤー画像を追加', write: true, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: `公演に画像を1枚足す（いまの画像の後ろに付く。最大${MAX_IMAGES}枚）。画像は HP にコピーして保存する。同じ画像がすでに付いていれば足さない。`,
    inputSchema: obj({ id: ID, image_url: { type: 'string', description: IMAGE_URL } }, ['id', 'image_url']),
    async run(a, cx) {
      const e = await findEvent(cx, a.id);
      const now = e.images || [];
      if (now.length >= MAX_IMAGES) throw imagesFull();
      const r = await importImage(cx, a.image_url, now);
      if (r.same) return { message: '同じ画像がすでに付いているので、足しませんでした', id: e.id, url: eventUrl(e.id), image_id: r.same, image_count: now.length };
      let saved;
      try { saved = await editImages(cx, e.id, list => { if (list.length >= MAX_IMAGES) throw imagesFull(); return [...list, r.id]; }); }
      catch (err) { await dropImages(cx, [r.id]); throw err; }
      await log(cx, 'add_event_image', saved, ['images']);
      return { message: '画像を付けました。' + publishNote(saved), id: saved.id, url: eventUrl(saved.id), image_id: r.id, image_url: imageUrl(cx, r.id), image_count: saved.images.length, version: await versionOf(saved) };
    }
  },
  {
    name: 'remove_event_image', title: '画像を外す', write: true, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: '間違えて付けた画像を1枚外す。画像のファイルも消えて元に戻せないので、先に get_event で image_id を確かめ、ユーザーに確認する。公演そのものは消えない。',
    inputSchema: obj({ id: ID, image_id: { type: 'string', description: 'get_event の images にある image_id' } }, ['id', 'image_id']),
    async run(a, cx) {
      const saved = await editImages(cx, a.id, list => {
        if (!list.includes(a.image_id)) throw new ToolError(`画像「${a.image_id}」は、この公演に付いていません。get_event で確かめてください`);
        return list.filter(x => x !== a.image_id);
      });
      await log(cx, 'remove_event_image', saved, ['images']);
      return { message: '画像を外しました。' + publishNote(saved), id: saved.id, url: eventUrl(saved.id), image_count: saved.images.length, version: await versionOf(saved) };
    }
  }
];

const toolsFor = cx => TOOLS.filter(t => cx.write || !t.write);
const describe = ({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } });

async function callTool(t, args, cx) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  try {
    const unknown = Object.keys(a).filter(k => !(k in t.inputSchema.properties));
    if (unknown.length) throw new ToolError(`${unknown.join('、')} という項目はありません。使える項目: ${Object.keys(t.inputSchema.properties).join('、')}`);
    return { content: [{ type: 'text', text: JSON.stringify(await t.run(a, cx), null, 1) }] };
  } catch (e) {
    if (e instanceof ToolError || e instanceof ImageError) {
      return { isError: true, content: [{ type: 'text', text: e.message + (e.data ? '\n' + JSON.stringify(e.data, null, 1) : '') }] };
    }
    console.error('tool failed', t.name, e);
    return { isError: true, content: [{ type: 'text', text: 'HP側で問題が起きて、終わりまで進めませんでした。保存されているかどうかを get_event か list_events で確かめてから、やり直してください' }] };
  }
}

/** 書き込みの記録。管理画面にログインした状態で /api/mcp/log を開くと見られる */
async function log(cx, tool, entry, fields) {
  console.log(JSON.stringify({ mcp: tool, user: cx.user, event_id: entry.id, fields }));
  try { await mcpStore(cx.env).addLog({ user: cx.user, tool, eventId: entry.id, title: entry.title, fields }); }
  catch (e) { console.error('mcp log failed', e); }   // 保存は済んでいるので、記録の失敗で「失敗」と返さない
}
