/**
 * Claude 連携（/mcp）の許可のしくみ。OAuth 2.1 + PKCE。「銀幕一座 経理」アプリの MCP と同じ流れ。
 *
 * 違いは本人確認だけ。HP には LINE ログインがないので、人ごとの合言葉で確かめる。
 *   Secret MCP_USERS … 「名前:合言葉」を1行に1人（または , 区切り）。合言葉は12文字以上
 *     - 人を足す … 行を足す
 *     - 人を外す・接続を切る … 行を消す、または合言葉を変える（その人の接続はその場で使えなくなる）
 * トークンはハッシュだけを McpStore（Durable Object の SQLite）に置く。
 */
import { DurableObject } from 'cloudflare:workers';

const ACCESS_MS = 3600e3;               // アクセストークン 1 時間
const REFRESH_MS = 180 * 86400e3;       // 使われないまま 180 日で切れる
const CODE_MS = 600e3;
const REUSE_GRACE_MS = 60e3;            // 通信の失敗でやり直したとき、1つ前の更新トークンを許す時間
const TRY_WINDOW_MS = 15 * 60e3, TRY_PER_IP = 5, TRY_ALL = 60;   // 合言葉の総当たり対策
const PASS_MIN = 12;
const SCOPES = ['read', 'write'];
export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, accept',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
  'access-control-max-age': '86400'
};

export const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...headers }
});
export const mcpStore = env => env.MCP_STORE.get(env.MCP_STORE.idFromName('main'));
export const canWrite = grant => scopeList(grant.scope).includes('write');
const scopeList = s => String(s || '').split(/\s+/).filter(x => SCOPES.includes(x));

export async function handleAuth(req, env, url) {
  const p = url.pathname, m = req.method;
  if (p === '/oauth/authorize') {
    if (m === 'GET') return authorizePage(env, url);
    if (m === 'POST') return authorizeDecide(req, env, url);
    return new Response('Method Not Allowed', { status: 405 });
  }
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (m === 'GET' && /^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(p)) {
    return reply({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin], scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: '銀幕一楼とTIMECAFE HP' });
  }
  if (m === 'GET' && /^\/\.well-known\/oauth-authorization-server(\/mcp)?$/.test(p)) {
    return reply({
      issuer: url.origin, authorization_endpoint: `${url.origin}/oauth/authorize`, token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`, revocation_endpoint: `${url.origin}/oauth/revoke`,
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'], scopes_supported: SCOPES
    });
  }
  if (p === '/oauth/register' && m === 'POST') return register(req, env);
  if (p === '/oauth/token' && m === 'POST') return token(req, env);
  if (p === '/oauth/revoke' && m === 'POST') return revoke(req, env);
  return reply({ error: 'not_found' }, 404);
}

/** Bearer トークンを確かめる。{ grant, user } か { missing } か { invalid } */
export async function bearer(req, env) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return { missing: true };
  const grant = await mcpStore(env).byAccess(await hash(m[1]));
  if (!grant || !(await stillAllowed(env, grant))) return { invalid: true };
  return { grant, user: grant.user };
}

/* ---------- 使える人 ---------- */

function users(env) {
  return String(env.MCP_USERS || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean).map(s => {
    const i = s.search(/[:：]/);
    return i > 0 ? { name: s.slice(0, i).trim(), pass: s.slice(i + 1).trim() } : { name: '', pass: '' };
  }).filter(u => u.name && u.pass.length >= PASS_MIN);
}
/** 合言葉の指紋。合言葉が変わると、前の合言葉で許可した接続と合わなくなる */
const passPrint = (env, name, pass) => hmac(env.SESSION_SECRET, `mcp:${name}:${pass}`);
async function findUser(env, pass) {
  let hit = null;
  for (const u of users(env)) {
    const fp = await passPrint(env, u.name, u.pass);
    if (fp === await passPrint(env, u.name, pass) && !hit) hit = { name: u.name, fp };
  }
  return hit;
}
/** 許可したあとに外された人・合言葉が変わった人は、その場で使えなくする */
async function stillAllowed(env, grant) {
  const u = users(env).find(x => x.name === grant.user);
  return !!u && (await passPrint(env, u.name, u.pass)) === grant.pass_fp;
}

/* ---------- 小道具 ---------- */

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const hash = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(String(s))));
const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
async function challengeOf(verifier) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oauthErr = (status, error, description, headers = {}) => reply({ error, error_description: description }, status, headers);

/** 許可の戻り先は Claude（claude.ai / claude.com）か、自分の PC（Claude Code など）だけ */
function okRedirect(u) {
  if (typeof u !== 'string' || u.length > 400) return false;
  let x; try { x = new URL(u); } catch { return false; }
  if (x.hash || x.username || x.password) return false;
  if (x.protocol === 'https:') return ['claude.ai', 'claude.com'].includes(x.host);
  return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
}

/* ---------- つなぎに来たアプリの登録（RFC 7591） ---------- */

async function register(req, env) {
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== 'object') return oauthErr(400, 'invalid_client_metadata', 'JSON で送ってください');
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 8 || !uris.every(okRedirect)) return oauthErr(400, 'invalid_redirect_uri', 'redirect_uris は Claude（claude.ai）か localhost のものだけ使えます');
  const method = ['none', 'client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'client_secret_basic';
  const id = `gh_${randomHex(16)}`;
  const secret = method === 'none' ? null : `gh_cs_${randomHex(32)}`;
  const name = typeof b.client_name === 'string' ? b.client_name.trim().slice(0, 80) : '';
  const ok = await mcpStore(env).addClient({ id, name, uris, secretHash: secret ? await hash(secret) : null });
  if (!ok) return oauthErr(429, 'temporarily_unavailable', '登録が多すぎます。時間をおいてください');
  return reply({
    client_id: id, client_name: name || undefined, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: method, client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {})
  }, 201);
}

/* ---------- 許可の画面 ---------- */

const PAGE_CSS = `*{box-sizing:border-box}body{margin:0;background:#F4EDDD;color:#26201A;font-family:'Hiragino Kaku Gothic ProN',sans-serif;font-size:15px;line-height:1.7}
header{background:#241012;color:#F4EDDD;padding:14px 20px;border-bottom:3px double #B98F24;letter-spacing:.1em;font-weight:700}
main{max-width:480px;margin:0 auto;padding:24px 16px;display:flex;flex-direction:column;gap:14px}h1{margin:0;font-size:1.15rem}p{margin:0}ul{margin:0;padding-left:20px}
.muted,ul{color:#7C7263;font-size:.82rem}.ng{background:#f7e2e2;color:#8c2b2b;padding:10px 14px;border-radius:4px}
.card{background:#fff;border:1px solid #D8CCB2;border-radius:6px;padding:14px 16px}form{display:flex;flex-direction:column;gap:10px}label{font-size:.8rem;font-weight:700}
input,button{width:100%;padding:12px;border-radius:4px;font:inherit;font-size:16px;border:1px solid #D8CCB2;background:#fff;color:#26201A}button{cursor:pointer;border-color:#26201A}
button.main{background:#7C2128;border-color:#7C2128;color:#fff;font-weight:700}`;
function page(title, body, status = 200) {
  return new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head><body><header>銀幕一楼とTIMECAFE HP</header><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`, {
    status, headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`
    }
  });
}
const stop = (msg, status = 400) => page('つなげません', `<p class="ng">${escapeHtml(msg)}</p><p class="muted">Claude の側から、もう一度つないでください。</p>`, status);
function backTo(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.href, 'cache-control': 'no-store' } });
}

const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

/** 許可の要求を確かめる。{ stop } は戻り先を信用できないので画面で止める。{ back } は相手に理由を返す */
async function checkAuthorize(env, url, q) {
  if (!users(env).length) return { stop: 'まだ準備ができていません（合言葉が設定されていないか、12文字より短いです）。' };
  const client = await mcpStore(env).getClient(q.client_id);
  if (!client) return { stop: 'つなぎに来たアプリが登録されていません（登録が古くなった可能性があります）。' };
  if (!client.uris.includes(q.redirect_uri) || !okRedirect(q.redirect_uri)) return { stop: '戻り先が、登録されたものと違います。' };
  const back = (error, error_description) => ({ back: backTo(q.redirect_uri, { error, error_description, state: q.state }) });
  if (q.response_type !== 'code') return back('unsupported_response_type', 'response_type=code only');
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) return back('invalid_request', 'PKCE (code_challenge, S256) is required');
  if (q.resource) {
    let ok = false; try { ok = new URL(q.resource).origin === url.origin; } catch { /* 形が違う */ }
    if (!ok) return back('invalid_target', 'unknown resource');
  }
  const asked = scopeList(q.scope);
  return { client, allowWrite: !asked.length || asked.includes('write') };
}

async function authorizePage(env, url) {
  const q = Object.fromEntries(FIELDS.map(k => [k, url.searchParams.get(k) || '']));
  const chk = await checkAuthorize(env, url, q);
  if (chk.stop) return stop(chk.stop);
  if (chk.back) return chk.back;
  return consent(q, chk);
}
function consent(q, chk, error = '', status = 200) {
  const hidden = FIELDS.map(k => `<input type="hidden" name="${k}" value="${escapeHtml(q[k])}">`).join('');
  return page('Claude とつなぐ', `
    ${error ? `<p class="ng">${escapeHtml(error)}</p>` : ''}
    <div class="card"><b>${escapeHtml(chk.client.name || '（名前なし）')}</b><br><span class="muted">戻り先: ${escapeHtml(new URL(q.redirect_uri).host)}</span></div>
    <p>このアプリが、HP の公演スケジュールを使えるようにします。</p>
    <ul><li>見られるもの: 登録済みの公演（<b>解禁前の公演も含みます</b>）</li>${chk.allowWrite ? '<li>登録・修正もできるようにした場合: 公演の追加・修正、フライヤー画像の追加・取り外し</li>' : ''}<li>公演の削除とニュースの操作は、つないでもできません</li></ul>
    <form method="post" action="/oauth/authorize">${hidden}
      <label for="pass">合言葉（Claude 連携用）</label><input type="password" id="pass" name="pass" autocomplete="current-password" autofocus>
      ${chk.allowWrite ? '<button class="main" name="decision" value="write">登録・修正もできるように許可する</button>' : ''}
      <button ${chk.allowWrite ? '' : 'class="main" '}name="decision" value="read">見るだけで許可する</button>
      <button name="decision" value="deny">やめる</button>
    </form>
    <p class="muted">自分で Claude からつなごうとしたときだけ、許可してください。</p>`, status);
}

async function authorizeDecide(req, env, url) {
  // 自分の画面のボタンから来たものだけ受ける（ブラウザによっては同じ画面からでも 'null' になる。合言葉が要るのでそれは通す）
  const origin = req.headers.get('origin');
  if (origin && origin !== 'null' && origin !== url.origin) return stop('この画面からやり直してください。', 403);
  const form = await req.formData().catch(() => null);
  if (!form) return stop('送信の形式が違います。');
  const q = Object.fromEntries(FIELDS.map(k => [k, String(form.get(k) || '')]));
  const chk = await checkAuthorize(env, url, q);
  if (chk.stop) return stop(chk.stop);
  if (chk.back) return chk.back;
  const decision = String(form.get('decision') || '');
  if (decision !== 'read' && !(decision === 'write' && chk.allowWrite)) return backTo(q.redirect_uri, { error: 'access_denied', error_description: 'The user denied the request', state: q.state });
  const store = mcpStore(env), ip = req.headers.get('cf-connecting-ip') || 'local';
  if (!(await store.tryPass(ip))) return consent(q, chk, '間違いが続いたため、しばらく受け付けません。15分ほどおいてやり直してください。', 429);
  const user = await findUser(env, String(form.get('pass') || '').trim());
  if (!user) return consent(q, chk, '合言葉が違います。', 401);
  await store.clearTries(ip);
  const code = randomHex(32);
  await store.addCode({ hash: await hash(code), clientId: chk.client.id, user: user.name, passFp: user.fp, redirectUri: q.redirect_uri, challenge: q.code_challenge, scope: decision === 'write' ? 'read write' : 'read' });
  return backTo(q.redirect_uri, { code, state: q.state });
}

/* ---------- トークン ---------- */

async function readForm(req) {
  try {
    if ((req.headers.get('content-type') || '').includes('application/json')) return (await req.json()) || {};
    return Object.fromEntries(new URLSearchParams(await req.text()));
  } catch { return {}; }
}
async function clientOf(req, env, b) {
  let id = b.client_id, secret = b.client_secret;
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get('authorization') || '');
  if (basic) { try { const [u, ...rest] = atob(basic[1]).split(':'); id = decodeURIComponent(u); secret = decodeURIComponent(rest.join(':')); } catch { /* 形が違う */ } }
  const client = await mcpStore(env).getClient(String(id || ''));
  if (!client) return null;
  if (client.secretHash && (await hash(secret || '')) !== client.secretHash) return null;
  return client;
}
async function newTokens() {
  const access = `gh_at_${randomHex(32)}`, refresh = `gh_rt_${randomHex(32)}`;
  return { access, refresh, hashes: { access: await hash(access), refresh: await hash(refresh) } };
}
const tokenReply = (t, scope) => reply({ access_token: t.access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: t.refresh, scope });

async function token(req, env) {
  const b = await readForm(req), store = mcpStore(env);
  const client = await clientOf(req, env, b);
  if (!client) return oauthErr(401, 'invalid_client', 'unknown client', { 'www-authenticate': 'Basic realm="oauth"' });
  if (b.grant_type === 'authorization_code') {
    const row = b.code ? await store.takeCode(await hash(b.code)) : null;   // 1回きり。取り出すと同時に消える
    if (!row || row.client_id !== client.id) return oauthErr(400, 'invalid_grant', 'code is invalid or expired');
    if (b.redirect_uri && b.redirect_uri !== row.redirect_uri) return oauthErr(400, 'invalid_grant', 'redirect_uri mismatch');
    if (!b.code_verifier || (await challengeOf(String(b.code_verifier))) !== row.challenge) return oauthErr(400, 'invalid_grant', 'PKCE verification failed');
    if (!(await stillAllowed(env, row))) return oauthErr(400, 'invalid_grant', 'user is not active');
    const t = await newTokens();
    await store.addGrant({ clientId: client.id, user: row.user, passFp: row.pass_fp, scope: row.scope, ...t.hashes });
    return tokenReply(t, row.scope);
  }
  if (b.grant_type === 'refresh_token') {
    const t = await newTokens();
    const g = b.refresh_token ? await store.rotate(client.id, await hash(b.refresh_token), t.hashes) : null;
    if (!g) return oauthErr(400, 'invalid_grant', 'refresh token is invalid or expired');
    if (!(await stillAllowed(env, g))) { await store.revokeGrant(g.id); return oauthErr(400, 'invalid_grant', 'user is not active'); }
    return tokenReply(t, g.scope);
  }
  return oauthErr(400, 'unsupported_grant_type', 'authorization_code or refresh_token');
}

/** 相手の側から接続を切る（RFC 7009）。知らないトークンでも 200 を返す */
async function revoke(req, env) {
  const b = await readForm(req);
  const client = await clientOf(req, env, b);
  if (client && b.token) await mcpStore(env).revokeToken(client.id, await hash(b.token));
  return reply({});
}

/* ---------- 保存場所 ---------- */

export class McpStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, name TEXT, uris TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user TEXT NOT NULL, pass_fp TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, user TEXT NOT NULL, pass_fp TEXT NOT NULL, scope TEXT NOT NULL,
        access_hash TEXT, access_expires_at INTEGER, refresh_hash TEXT, prev_refresh_hash TEXT, rotated_at INTEGER, refresh_expires_at INTEGER, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tries (ip TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user TEXT NOT NULL, tool TEXT NOT NULL, event_id TEXT, title TEXT, fields TEXT);
    `);
  }
  one(q, ...b) { return this.sql.exec(q, ...b).toArray()[0] || null; }

  addClient({ id, name, uris, secretHash }) {
    const now = Date.now();
    // 使われなかった登録は1日で片付ける。だれでも登録できる入口なので、たまり過ぎたら止める
    this.sql.exec('DELETE FROM grants WHERE refresh_expires_at < ?', now);
    this.sql.exec('DELETE FROM codes WHERE expires_at < ?', now);
    this.sql.exec('DELETE FROM clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM grants)', now - 86400e3);
    if (this.one('SELECT COUNT(*) AS n FROM clients').n >= 300) return false;
    this.sql.exec('INSERT INTO clients (id, name, uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)', id, name, JSON.stringify(uris), secretHash, now);
    return true;
  }
  getClient(id) {
    const c = this.one('SELECT * FROM clients WHERE id = ?', String(id || ''));
    return c && { id: c.id, name: c.name, uris: JSON.parse(c.uris), secretHash: c.secret_hash };
  }

  /** 合言葉を試してよいか。試すたびに数え、合っていたら clearTries で消す */
  tryPass(ip) {
    const now = Date.now();
    this.sql.exec('DELETE FROM tries WHERE at < ?', now - TRY_WINDOW_MS);
    if (this.one('SELECT COUNT(*) AS n FROM tries WHERE ip = ?', ip).n >= TRY_PER_IP) return false;
    if (this.one('SELECT COUNT(*) AS n FROM tries').n >= TRY_ALL) return false;
    this.sql.exec('INSERT INTO tries (ip, at) VALUES (?, ?)', ip, now);
    return true;
  }
  clearTries(ip) { this.sql.exec('DELETE FROM tries WHERE ip = ?', ip); }

  addCode(c) {
    this.sql.exec('INSERT INTO codes (hash, client_id, user, pass_fp, redirect_uri, challenge, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      c.hash, c.clientId, c.user, c.passFp, c.redirectUri, c.challenge, c.scope, Date.now() + CODE_MS);
  }
  takeCode(h) {
    const row = this.one('DELETE FROM codes WHERE hash = ? RETURNING *', h);
    return row && row.expires_at > Date.now() ? row : null;
  }

  addGrant(g) {
    const now = Date.now();
    this.sql.exec('INSERT INTO grants (client_id, user, pass_fp, scope, access_hash, access_expires_at, refresh_hash, rotated_at, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      g.clientId, g.user, g.passFp, g.scope, g.access, now + ACCESS_MS, g.refresh, now, now + REFRESH_MS, now);
  }
  rotate(clientId, presented, next) {
    const now = Date.now();
    let g = this.one('SELECT * FROM grants WHERE refresh_hash = ?', presented);
    if (!g) {
      // 1つ前の更新トークンが来た。直後のやり直しなら通す。時間がたっていたら、盗まれた疑いがあるので接続ごと切る
      const old = this.one('SELECT * FROM grants WHERE prev_refresh_hash = ?', presented);
      if (old && old.rotated_at >= now - REUSE_GRACE_MS) g = old;
      else if (old) this.revokeGrant(old.id);
    }
    if (!g || g.client_id !== clientId || g.refresh_expires_at <= now) return null;
    this.sql.exec('UPDATE grants SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, prev_refresh_hash = ?, rotated_at = ?, refresh_expires_at = ? WHERE id = ?',
      next.access, now + ACCESS_MS, next.refresh, presented, now, now + REFRESH_MS, g.id);
    return g;
  }
  byAccess(h) { return this.one('SELECT id, user, pass_fp, scope FROM grants WHERE access_hash = ? AND access_expires_at > ?', h, Date.now()); }
  revokeGrant(id) { this.sql.exec('DELETE FROM grants WHERE id = ?', id); }
  revokeToken(clientId, h) { this.sql.exec('DELETE FROM grants WHERE client_id = ? AND (access_hash = ? OR refresh_hash = ?)', clientId, h, h); }

  addLog({ user, tool, eventId, title, fields }) {
    this.sql.exec('INSERT INTO log (at, user, tool, event_id, title, fields) VALUES (?, ?, ?, ?, ?, ?)', Date.now(), user, tool, eventId, title, fields.join(','));
    this.sql.exec('DELETE FROM log WHERE id <= (SELECT MAX(id) FROM log) - 2000');
  }
  recentLog(n = 200) {
    return this.sql.exec('SELECT * FROM log ORDER BY id DESC LIMIT ?', n).toArray().map(r => ({
      at: new Date(r.at).toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }), user: r.user, tool: r.tool, event_id: r.event_id, title: r.title, fields: r.fields ? r.fields.split(',') : []
    }));
  }
}
