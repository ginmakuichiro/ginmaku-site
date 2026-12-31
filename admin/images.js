/**
 * 画像の保存と、URL からの取り込み
 *   fetchImage … URL から取ってきて確かめる（保存はしない）
 *   storeImage … 縮小して KV に保存する
 * 将来「URL のない画像を直接受け取る」入口を足すときは、storeImage だけを使えばよい。
 */
export const IMG_MAX_BYTES = 2_500_000;          // 保存する1枚の上限（縮小済みの想定）
export const SOURCE_MAX_BYTES = 15 * 1024 * 1024; // 取り込む元画像の上限
const MAX_SIDE = 1600, QUALITY = 82;              // 管理画面（ブラウザ側の縮小）と同じ
const TIMEOUT_MS = 10_000, MAX_REDIRECTS = 3;

/** 利用者にそのまま見せてよいエラー */
export class ImageError extends Error {}

export async function putImage(env, buf, metadata) {
  const id = 'img_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DATA.put(id, buf, { metadata });
  return id;
}

export async function sha256Hex(data) {
  const d = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** 縮小して保存し、画像IDを返す。src には元ファイルのハッシュを残す（同じ画像の二重登録を見つけるため） */
export async function storeImage(env, { bytes, hash }) {
  let buf;
  try {
    const out = await env.IMAGES.input(new Blob([bytes]).stream())
      .transform({ width: MAX_SIDE, height: MAX_SIDE, fit: 'scale-down', background: '#ffffff' })
      .output({ format: 'image/jpeg', quality: QUALITY });
    buf = await out.response().arrayBuffer();
  } catch (e) {
    console.error('image transform failed', e);
    if (/9422/.test(String(e?.message) + String(e?.code))) throw new ImageError('画像の縮小の無料枠（月5,000枚）を使い切りました。管理画面から画像を追加してください');
    throw new ImageError('画像を縮小できませんでした。ファイルが壊れているか、大きすぎます（一辺12,000ピクセルまで）。別の画像で試すか、管理画面から追加してください');
  }
  if (!buf.byteLength || buf.byteLength > IMG_MAX_BYTES) throw new ImageError('縮小しても画像が大きすぎました。管理画面から追加してください');
  return putImage(env, buf, { mime: 'image/jpeg', src: hash });
}

/** 付いている画像のどれかと、元ファイルが同じか。同じなら、その画像IDを返す */
export async function findSameImage(env, ids, hash) {
  for (const id of ids) {
    const { value, metadata } = await env.DATA.getWithMetadata(id, { type: 'arrayBuffer' });
    if (metadata?.src === hash) return id;
    if (value && (await sha256Hex(value)) === hash) return id;   // 管理画面から入れた画像は src がないので中身で比べる
  }
  return null;
}

/* ---------- 取得 ---------- */

/** URL から画像を取ってくる。{ bytes, mime, hash } を返す。だめなときは ImageError */
export async function fetchImage(input, { fetch: f = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let url = toFetchUrl(parseUrl(input));
    for (let hop = 0; ; hop++) {
      await assertPublicHost(url, f, signal);
      const res = await f(url.href, {
        redirect: 'manual', signal,
        headers: { accept: 'image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.5', 'user-agent': 'Mozilla/5.0 (compatible; image-import/1.0)' }
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        const loc = res.headers.get('location');
        if (!loc) throw new ImageError('画像の転送先が分かりませんでした。画像そのもののURLを渡してください');
        if (hop >= MAX_REDIRECTS) throw new ImageError(`転送が多すぎます（${MAX_REDIRECTS}回まで）。画像そのもののURLを渡してください`);
        const next = parseUrl(new URL(loc, url).href);
        if (isDrive(url) && next.hostname === 'accounts.google.com') throw driveError();
        url = toFetchUrl(next);
        continue;
      }
      return await readImage(res, url);
    }
  } catch (e) {
    if (e instanceof ImageError) throw e;
    if (signal.aborted) throw new ImageError(`時間内（${Math.round(timeoutMs / 1000)}秒）に画像を取得できませんでした。時間をおいてやり直すか、別のURLを渡してください`);
    console.error('image fetch failed', e);
    throw new ImageError('画像を取得できませんでした。URLが正しいか確かめてください');
  }
}

async function readImage(res, url) {
  if (!res.ok) {
    await res.body?.cancel();
    if (isDrive(url)) throw driveError();
    throw new ImageError(`画像を取得できませんでした（相手のサーバーの応答: ${res.status}）。URLが正しいか、ログインなしで見られるか確かめてください`);
  }
  const tooBig = () => new ImageError(`画像が大きすぎます（${SOURCE_MAX_BYTES / 1024 / 1024}MBまで）`);
  if (Number(res.headers.get('content-length')) > SOURCE_MAX_BYTES) { await res.body?.cancel(); throw tooBig(); }
  const chunks = []; let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SOURCE_MAX_BYTES) { await reader.cancel(); throw tooBig(); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.byteLength; }
  const kind = sniff(bytes);
  if (!kind.ok) {
    if (kind.name === 'HTML' && isDrive(url)) throw driveError();
    throw new ImageError(kind.name === 'HTML'
      ? '画像ではなくウェブページが返ってきました。画像そのもののURLを渡してください'
      : `この形式（${kind.name}）は使えません。JPEG・PNG・WebP の画像を渡してください`);
  }
  return { bytes, mime: kind.mime, hash: await sha256Hex(bytes) };
}

/** 形式は、名前や Content-Type ではなく中身で決める */
export function sniff(b) {
  const at = (o, s) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ok: true, mime: 'image/jpeg' };
  if (at(0, '\x89PNG\r\n\x1a\n')) return { ok: true, mime: 'image/png' };
  if (at(0, 'RIFF') && at(8, 'WEBP')) return { ok: true, mime: 'image/webp' };
  if (!b.length) return { ok: false, name: '空のファイル' };
  if (at(0, 'GIF8')) return { ok: false, name: 'GIF' };
  if (at(0, '%PDF')) return { ok: false, name: 'PDF' };
  if (at(4, 'ftyp')) return { ok: false, name: 'HEIC・AVIF・動画など' };
  const head = new TextDecoder().decode(b.subarray(0, 1024)).toLowerCase();
  if (/<!doctype html|<html|<head|<body|<script/.test(head)) return { ok: false, name: 'HTML' };
  if (head.includes('<svg')) return { ok: false, name: 'SVG' };
  return { ok: false, name: '画像として読めないファイル' };
}

/* ---------- 接続先の確認 ---------- */

function parseUrl(s) {
  let u;
  try { u = new URL(String(s || '').trim()); } catch { throw new ImageError('画像のURLの形が正しくありません。https:// から始まるURLを渡してください'); }
  if (u.protocol !== 'https:') throw new ImageError('画像のURLは https:// から始まるものだけ使えます');
  if (u.username || u.password) throw new ImageError('ユーザー名やパスワードを含むURLは使えません');
  if (u.port) throw new ImageError('ポート番号つきのURLは使えません');
  return u;
}

const isDrive = u => /^(drive|docs)\.google\.com$|^drive\.usercontent\.google\.com$/.test(u.hostname);
const driveError = () => new ImageError('Googleドライブから画像を取得できませんでした。共有設定を確認してください（「リンクを知っている全員」が見られる状態にする）');

/** Google ドライブの共有リンクは、ファイルそのものを返すURLに直す */
export function toFetchUrl(u) {
  if (!/^(drive|docs)\.google\.com$/.test(u.hostname)) return u;
  if (/\/folders\//.test(u.pathname)) throw new ImageError('Googleドライブのフォルダのリンクです。画像ファイル1つの共有リンクを渡してください');
  const id = u.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([\w-]+)/)?.[1] || u.searchParams.get('id');
  if (!id || !/^[\w-]+$/.test(id)) return u;
  const d = new URL('https://drive.usercontent.google.com/download');
  d.searchParams.set('id', id);
  d.searchParams.set('export', 'download');
  d.searchParams.set('confirm', 't');
  const rk = u.searchParams.get('resourcekey');
  if (rk) d.searchParams.set('resourcekey', rk);
  return d;
}

const blocked = () => new ImageError('このURLの接続先は使えません。インターネットに公開されている画像のURLを渡してください');

async function assertPublicHost(url, f, signal) {
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  // IPアドレスの直接指定は、どれも受け付けない（127.1 や 0x7f000001 も URL の解釈で数字のIPになる）
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) throw blocked();
  if (!host.includes('.') || /\.(localhost|local|internal|intranet|lan|home|corp|arpa|test|invalid|onion)$/.test(host)) throw blocked();
  // 普通の名前でも、社内や自分自身のIPを指していることがあるので、名前解決の結果も確かめる
  const answers = (await Promise.all(['A', 'AAAA'].map(async type => {
    const r = await f(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal });
    if (!r.ok) throw new Error('dns ' + r.status);
    return (await r.json()).Answer || [];
  }))).flat().filter(a => a.type === 1 || a.type === 28).map(a => a.data);
  if (!answers.length) throw new ImageError('画像のURLのサーバーが見つかりませんでした。URLが正しいか確かめてください');
  if (answers.some(isPrivateIp)) throw blocked();
}

export function isPrivateIp(ip) {
  if (ip.includes(':')) {
    const s = ip.toLowerCase();
    const m = s.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPrivateIp(m[1]);
    return !/^[23]/.test(s) || s.startsWith('2001:db8') || s.startsWith('2002:');   // 公開されているのは 2000::/3 だけ
  }
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
