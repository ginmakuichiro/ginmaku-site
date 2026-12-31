/**
 * 公演データの読み書き（管理画面と Claude 連携（mcp.js）の両方がここを通る）
 *
 * 正本は KV の "schedule"（全公演の配列）。形は変えていない。
 * KV は保存が世界中に行き渡るまで最大60秒ほどかかるため、別々の場所（日本の管理画面と、海外から来る Claude）が
 * 続けて保存すると、古い一覧を元に書き戻して片方の登録が消えることがある。
 * それを防ぐため、管理側の読み書きは ScheduleStore（Durable Object。世界に1つだけ）を通して1件ずつ順番に行う。
 */
import { DurableObject } from 'cloudflare:workers';

export const TYPES = ['band', 'band_support', 'solo_acoustic', 'solo', 'other'];
export const MAX_IMAGES = 4;
export const MAX_LINKS = 10;
export const LINK_LABEL_MAX = 40;

// 公開日時は「2027-01-01T20:00」の形（時差なし）で保存されている。Worker の時計は UTC なので、
// そのまま読むと9時間遅れる。日本時間として解釈する
export function publishTime(v) {
  return new Date(/(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : v + '+09:00').getTime();
}
export function isPublished(e, now = Date.now()) {
  return !e.publishAt || publishTime(e.publishAt) <= now;
}

/** チケットリンク [{label, url}]。旧形式の link（URL 1件）だけが来た場合も受け付ける */
export function cleanLinks(b) {
  const src = Array.isArray(b.links) ? b.links : (b.link ? [{ label: '', url: b.link }] : []);
  return src
    .map(l => ({ label: String((l && l.label) || '').trim().slice(0, LINK_LABEL_MAX), url: String((l && l.url) || '').trim() }))
    .filter(l => /^https?:\/\//i.test(l.url))
    .slice(0, MAX_LINKS);
}

/** 入力から、保存する形の公演データを作る */
export function buildEntry(b, id) {
  const links = cleanLinks(b);
  return {
    id: id || crypto.randomUUID().slice(0, 8),
    date: b.date, title: b.title, venue: b.venue,
    type: TYPES.includes(b.type) ? b.type : 'band',
    typeLabel: b.type === 'other' ? String(b.typeLabel || '').trim() : '',
    open: b.open || '', start: b.start || '',
    tickets: Array.isArray(b.tickets)
      ? b.tickets.map(t => ({ name: String(t.name || '').trim(), price: String(t.price || '').replace(/[^0-9]/g, '') }))
                 .filter(t => t.name && t.price)
      : [],
    drink: String(b.drink || '').trim(),
    pref: String(b.pref || '').trim(),
    lineup: String(b.lineup || '').trim(),
    reserve: !!b.reserve,
    note: b.note || '',
    links, link: links[0] ? links[0].url : '',   // link は旧形式（1件だけ）の名残。先頭のURLを入れておく
    images: Array.isArray(b.images)
      ? b.images.filter(s => typeof s === 'string' && /^img_[\w-]+$/.test(s)).slice(0, MAX_IMAGES)
      : [],
    publishAt: b.publishAt || ''
  };
}

/** 公演の内容から作る版番号。中身が少しでも変われば変わる（公演データに項目を足さずに、編集の行き違いを見つけるため） */
export async function versionOf(entry) {
  const src = JSON.stringify(Object.keys(entry).sort().map(k => [k, entry[k]]));
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

const store = env => env.SCHEDULE_STORE.get(env.SCHEDULE_STORE.idFromName('main'));
export const loadSchedule = env => store(env).list();
/**
 * 1件を保存する。id が同じ公演があれば置き換え、なければ追加。
 * opt.expected … 版番号。いまの版と違えば保存しない（{ok:false, reason:'changed'|'missing'}）
 * opt.uniqueDate … 同じ公演日の公演があれば保存しない（{ok:false, reason:'same_date'}）
 */
export const saveEntry = (env, entry, opt = {}) => store(env).put(entry, opt);
export const removeEntry = (env, id) => store(env).remove(id);

const RECENT_MS = 5 * 60 * 1000;   // この間は KV に行き渡っていないとみなし、手元の控えを使う
const KV_WRITE_GAP_MS = 1100;      // KV は同じキーへの書き込みが1秒に1回まで

export class ScheduleStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tail = Promise.resolve();
  }
  /** 1件ずつ順番に実行する */
  lock(fn) {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => {});
    return run;
  }
  async read() {
    const recent = await this.ctx.storage.get('recent');
    if (recent && Date.now() - recent.at < RECENT_MS) return recent.list;
    const raw = await this.env.DATA.get('schedule', { cacheTtl: 30 });
    // 読めなかっただけなのに「0件」とみなして保存すると、全公演が消えてしまう
    if (raw === null && recent && recent.list.length) throw new Error('公演データを読み込めませんでした。時間をおいてやり直してください');
    return JSON.parse(raw || '[]');
  }
  async write(list) {
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const last = (await this.ctx.storage.get('recent'))?.at || 0;
    const wait = KV_WRITE_GAP_MS - (Date.now() - last);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    await this.env.DATA.put('schedule', JSON.stringify(list));
    await this.ctx.storage.put('recent', { at: Date.now(), list });
  }

  list() { return this.lock(() => this.read()); }

  put(entry, { expected = '', uniqueDate = false } = {}) {
    return this.lock(async () => {
      const list = await this.read();
      const i = list.findIndex(e => e.id === entry.id);
      const before = i >= 0 ? list[i] : null;
      if (expected) {
        if (!before) return { ok: false, reason: 'missing' };
        if ((await versionOf(before)) !== expected) return { ok: false, reason: 'changed', current: before };
      }
      if (uniqueDate) {
        const same = list.filter(e => e.date === entry.date && e.id !== entry.id);
        if (same.length) return { ok: false, reason: 'same_date', same };
      }
      if (before) list[i] = entry; else list.push(entry);
      await this.write(list);
      // 編集で外された画像は削除
      for (const old of (before?.images || [])) {
        if (!entry.images.includes(old)) await this.env.DATA.delete(old);
      }
      return { ok: true, entry, before };
    });
  }

  remove(id) {
    return this.lock(async () => {
      const list = await this.read();
      const target = list.find(e => e.id === id);
      if (!target) return { ok: true };
      await this.write(list.filter(e => e.id !== id));
      for (const img of (target.images || [])) await this.env.DATA.delete(img);
      return { ok: true };
    });
  }
}
