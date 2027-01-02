import { verifyEvent } from 'nostr-tools/pure';

const DEFAULT_ALLOWED = [];
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;

const isReplaceable = (k) => k === 0 || k === 3 || (k >= 10000 && k < 20000);
const isEphemeral = (k) => k >= 20000 && k < 30000;
const isAddressable = (k) => k >= 30000 && k < 40000;
const dTag = (ev) => (ev.tags.find((t) => t[0] === 'd') || [])[1] || '';

const searchTerms = (f) => typeof f?.search === 'string'
  ? f.search.split(/\s+/).filter(Boolean) : [];

function matchFilter(ev, f) {
  if (!f || typeof f !== 'object') return false;
  if (Array.isArray(f.ids) && !f.ids.some((v) => ev.id.startsWith(String(v)))) return false;
  if (Array.isArray(f.authors) && !f.authors.some((v) => ev.pubkey.startsWith(String(v)))) return false;
  if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
  if (typeof f.since === 'number' && ev.created_at < f.since) return false;
  if (typeof f.until === 'number' && ev.created_at > f.until) return false;
  for (const term of searchTerms(f)) {
    if (!ev.content.toLowerCase().includes(term.toLowerCase())) return false;
  }
  for (const [key, vals] of Object.entries(f)) {
    if (!key.startsWith('#') || !Array.isArray(vals)) continue;
    const name = key.slice(1);
    const have = ev.tags.filter((t) => t[0] === name).map((t) => t[1]);
    if (!vals.some((v) => have.includes(String(v)))) return false;
  }
  return true;
}

export class Relay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, pubkey TEXT NOT NULL, created_at INTEGER NOT NULL,
      kind INTEGER NOT NULL, raw TEXT NOT NULL)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_events_kind_time ON events(kind, created_at DESC)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_events_pubkey_time ON events(pubkey, created_at DESC)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS event_tags (
      event_id TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tags ON event_tags(name, value)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tags_event ON event_tags(event_id)`);
    // NIP-50 簡易検索用 content 列（既存テーブルへの後付け）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS countries (
      country TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rejected (
      pubkey TEXT NOT NULL, kind INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL, PRIMARY KEY (pubkey, kind))`);
    // 購読フィルタはattachment（上限16KB）に収まらないことがある
    // （authors130人×複数フィルタ等）ためSQLiteに置く。attachmentには接続IDだけ。
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs (
      ws_id TEXT NOT NULL, sub_id TEXT NOT NULL, filters TEXT NOT NULL,
      PRIMARY KEY (ws_id, sub_id))`);
    this.subsCache = new Map();
    const cols = [...this.sql.exec(`PRAGMA table_info(events)`)].map((r) => r.name);
    if (!cols.includes('content')) {
      this.sql.exec(`ALTER TABLE events ADD COLUMN content TEXT NOT NULL DEFAULT ''`);
      this.sql.exec(`UPDATE events SET content = COALESCE(json_extract(raw, '$.content'), '')`);
    }
  }

  allowedPubkeys() {
    const raw = this.env.ALLOWED_PUBKEYS;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    }
    return DEFAULT_ALLOWED;
  }

  stats() {
    const total = [...this.sql.exec('SELECT COUNT(*) AS n FROM events')][0].n;
    const byKind = [...this.sql.exec(
      'SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY n DESC LIMIT 20')];
    const authors = [...this.sql.exec(
      'SELECT COUNT(DISTINCT pubkey) AS n FROM events')][0].n;
    const byAuthor = [...this.sql.exec(
      'SELECT pubkey, COUNT(*) AS n, MAX(created_at) AS last FROM events GROUP BY pubkey ORDER BY n DESC LIMIT 20')];
    const latest = [...this.sql.exec(
      'SELECT raw FROM events ORDER BY created_at DESC, id ASC LIMIT 10')]
      .map((r) => { const ev = JSON.parse(r.raw);
        return { id: ev.id, pubkey: ev.pubkey, kind: ev.kind,
                 created_at: ev.created_at, content: String(ev.content || '').slice(0, 140) }; });
    const connections = this.ctx.getWebSockets().length;
    const rejected = [...this.sql.exec(
      'SELECT pubkey, kind, n, last_at FROM rejected ORDER BY n DESC LIMIT 20')];
    const rejectedTotal = [...this.sql.exec(
      'SELECT COALESCE(SUM(n), 0) AS n FROM rejected')][0].n;
    const bytes = [...this.sql.exec(
      'SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM events')][0].n;
    const policy = {
      retentionDays: Number(this.env.RETENTION_DAYS) || null,
      maxEvents: Number(this.env.MAX_EVENTS) || null,
      maxBytes: Number(this.env.MAX_BYTES) || null,
      pruneKinds: this.env.PRUNE_KINDS || null,
    };
    const countries = [...this.sql.exec(
      'SELECT country, n, last_at FROM countries ORDER BY n DESC LIMIT 20')];
    return { total, authors, byKind, byAuthor, latest, connections, rejected, rejectedTotal, countries, bytes, policy };
  }

  async fetch(request) {
    if (new URL(request.url).pathname === '/stats') {
      return Response.json(this.stats(), { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('websocket only', { status: 426 });
    }
    const country = (request.headers.get('x-relay-country') || '??').slice(0, 2).toUpperCase();
    this.sql.exec(`INSERT INTO countries (country, n, last_at) VALUES (?, 1, ?)
      ON CONFLICT(country) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
      country, Math.floor(Date.now() / 1000));
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: crypto.randomUUID() });
    this.cleanupStaleSubs();
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, arr) {
    try { ws.send(JSON.stringify(arr)); } catch { /* closed */ }
  }

  wsId(ws) {
    return (ws.deserializeAttachment() || {}).id || null;
  }

  subsOf(ws) {
    const id = this.wsId(ws);
    if (!id) return (ws.deserializeAttachment() || {}).subs || {}; // 旧接続
    if (!this.subsCache.has(id)) {
      const subs = {};
      for (const r of this.sql.exec(
        'SELECT sub_id, filters FROM subs WHERE ws_id = ?', id)) {
        try { subs[r.sub_id] = JSON.parse(r.filters); } catch { /* skip */ }
      }
      this.subsCache.set(id, subs);
    }
    return this.subsCache.get(id);
  }

  setSubs(ws, subs) {
    const id = this.wsId(ws);
    if (!id) { // 旧接続: attachmentに収まらなければ諦める（EOSEは返す）
      try { ws.serializeAttachment({ subs }); } catch { /* too large */ }
      return;
    }
    this.sql.exec('DELETE FROM subs WHERE ws_id = ?', id);
    for (const [subId, filters] of Object.entries(subs)) {
      this.sql.exec('INSERT INTO subs (ws_id, sub_id, filters) VALUES (?, ?, ?)',
        id, subId, JSON.stringify(filters));
    }
    this.subsCache.set(id, subs);
  }

  cleanupStaleSubs() {
    const live = new Set(this.ctx.getWebSockets().map((ws) => this.wsId(ws)).filter(Boolean));
    for (const r of this.sql.exec('SELECT DISTINCT ws_id FROM subs')) {
      if (!live.has(r.ws_id)) {
        this.sql.exec('DELETE FROM subs WHERE ws_id = ?', r.ws_id);
        this.subsCache.delete(r.ws_id);
      }
    }
  }

  broadcast(ev) {
    for (const ws of this.ctx.getWebSockets()) {
      for (const [subId, filters] of Object.entries(this.subsOf(ws))) {
        if (filters.some((f) => matchFilter(ev, f))) this.send(ws, ['EVENT', subId, ev]);
      }
    }
  }

  deleteEvent(id) {
    this.sql.exec('DELETE FROM events WHERE id = ?', id);
    this.sql.exec('DELETE FROM event_tags WHERE event_id = ?', id);
  }

  store(ev) {
    this.sql.exec(
      'INSERT INTO events (id, pubkey, created_at, kind, raw, content) VALUES (?, ?, ?, ?, ?, ?)',
      ev.id, ev.pubkey, ev.created_at, ev.kind, JSON.stringify(ev), ev.content,
    );
    for (const t of ev.tags) {
      if (Array.isArray(t) && t.length >= 2 && typeof t[0] === 'string' && t[0].length === 1) {
        this.sql.exec('INSERT INTO event_tags (event_id, name, value) VALUES (?, ?, ?)',
          ev.id, t[0], String(t[1]));
      }
    }
  }

  // 保持ポリシー: RETENTION_DAYS（日数）/ MAX_EVENTS（件数）を環境変数で設定。
  // 未設定なら無制限。置換可能・アドレス可能イベントは消さない（プロフィール等を守る）。
  // PRUNE_KINDS: 先に捨てる kind の優先順（例 "7,9735,6"）。MAX_EVENTS 超過時に
  // この順で古いものから捨て、残りは古い順。
  prune() {
    const days = Number(this.env.RETENTION_DAYS);
    if (days > 0) {
      const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
      const old = [...this.sql.exec(
        `SELECT id FROM events WHERE created_at < ?
         AND NOT (kind IN (0, 3) OR (kind >= 10000 AND kind < 40000))`, cutoff)];
      for (const r of old) this.deleteEvent(r.id);
    }
    const max = Number(this.env.MAX_EVENTS);
    if (max > 0) {
      let total = [...this.sql.exec('SELECT COUNT(*) AS n FROM events')][0].n;
      if (total <= max) return;
      const prio = String(this.env.PRUNE_KINDS || '')
        .split(',').map((v) => Number(v.trim())).filter((v) => Number.isFinite(v));
      for (const kind of prio) {
        if (total <= max) break;
        const rows = [...this.sql.exec(
          `SELECT id FROM events WHERE kind = ?
           AND NOT (kind IN (0, 3) OR (kind >= 10000 AND kind < 40000))
           ORDER BY created_at ASC LIMIT ?`,
          kind, total - max)];
        for (const r of rows) { this.deleteEvent(r.id); total--; }
      }
      if (total > max) {
        const excess = [...this.sql.exec(
          `SELECT id FROM events
           WHERE NOT (kind IN (0, 3) OR (kind >= 10000 AND kind < 40000))
           ORDER BY created_at ASC LIMIT ?`, total - max)];
        for (const r of excess) this.deleteEvent(r.id);
      }
    }
    // MAX_BYTES: イベントJSON合計の上限（バイト）。SQLite実容量の近似。
    const maxBytes = Number(this.env.MAX_BYTES);
    if (maxBytes > 0) {
      let bytes = [...this.sql.exec(
        'SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM events')][0].n;
      if (bytes <= maxBytes) return;
      const prio = String(this.env.PRUNE_KINDS || '')
        .split(',').map((v) => Number(v.trim())).filter((v) => Number.isFinite(v));
      const dropOldest = (where, params) => {
        while (bytes > maxBytes) {
          const rows = [...this.sql.exec(
            `SELECT id, LENGTH(raw) AS len FROM events WHERE ${where}
             ORDER BY created_at ASC LIMIT 100`, ...params)];
          if (!rows.length) break;
          for (const r of rows) {
            if (bytes <= maxBytes) break;
            this.deleteEvent(r.id); bytes -= r.len;
          }
        }
      };
      for (const kind of prio) dropOldest(
        'kind = ? AND NOT (kind IN (0, 3) OR (kind >= 10000 AND kind < 40000))', [kind]);
      dropOldest('NOT (kind IN (0, 3) OR (kind >= 10000 AND kind < 40000))', []);
    }
  }

  handleEvent(ws, ev) {
    const ok = (accepted, msg = '') => this.send(ws, ['OK', ev?.id || '', accepted, msg]);
    if (!ev || typeof ev !== 'object' || typeof ev.id !== 'string' ||
        typeof ev.pubkey !== 'string' || typeof ev.sig !== 'string' ||
        typeof ev.kind !== 'number' || typeof ev.created_at !== 'number' ||
        typeof ev.content !== 'string' || !Array.isArray(ev.tags)) {
      return this.send(ws, ['NOTICE', 'invalid: malformed event']);
    }
    let valid = false;
    try { valid = verifyEvent(ev); } catch { valid = false; }
    if (!valid) return ok(false, 'invalid: signature verification failed');

    // 書き込み許可リスト。kind:9735 (Zapレシート) は受取人サーバーが書くため誰でも可。
    if (ev.kind !== 9735 && !this.allowedPubkeys().includes(ev.pubkey.toLowerCase())) {
      this.sql.exec(`INSERT INTO rejected (pubkey, kind, n, last_at) VALUES (?, ?, 1, ?)
        ON CONFLICT(pubkey, kind) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
        ev.pubkey.toLowerCase(), ev.kind, Math.floor(Date.now() / 1000));
      return ok(false, 'blocked: pubkey not in allowlist');
    }

    if (isEphemeral(ev.kind)) {
      this.broadcast(ev);
      return ok(true);
    }

    const dup = [...this.sql.exec('SELECT id FROM events WHERE id = ?', ev.id)];
    if (dup.length) return ok(true, 'duplicate: already have this event');

    if (isReplaceable(ev.kind) || isAddressable(ev.kind)) {
      const rows = [...this.sql.exec(
        'SELECT id, created_at, raw FROM events WHERE pubkey = ? AND kind = ?',
        ev.pubkey, ev.kind)];
      const rivals = rows.filter((r) =>
        !isAddressable(ev.kind) || dTag(JSON.parse(r.raw)) === dTag(ev));
      for (const r of rivals) {
        if (r.created_at > ev.created_at ||
            (r.created_at === ev.created_at && r.id < ev.id)) {
          return ok(true, 'duplicate: newer replaceable event exists');
        }
      }
      for (const r of rivals) this.deleteEvent(r.id);
    }

    if (ev.kind === 5) {
      for (const t of ev.tags) {
        if (t[0] === 'e' && typeof t[1] === 'string') {
          const rows = [...this.sql.exec(
            'SELECT id FROM events WHERE id = ? AND pubkey = ?', t[1], ev.pubkey)];
          for (const r of rows) this.deleteEvent(r.id);
        } else if (t[0] === 'a' && typeof t[1] === 'string') {
          const [kindStr, pubkey, ...rest] = t[1].split(':');
          if (pubkey === ev.pubkey) {
            const rows = [...this.sql.exec(
              'SELECT id, raw FROM events WHERE pubkey = ? AND kind = ?',
              ev.pubkey, Number(kindStr))];
            for (const r of rows) {
              if (dTag(JSON.parse(r.raw)) === rest.join(':')) this.deleteEvent(r.id);
            }
          }
        }
      }
    }

    this.store(ev);
    this.prune();
    this.broadcast(ev);
    return ok(true);
  }

  // DO SQLite のバインド変数上限は100。authors等が多いフィルタは
  // リストを分割して複数クエリに分け、マージする（上限超過だと例外で
  // EOSEが返らずクライアントが待ち続けるため）。
  estimateParams(f) {
    let n = 1; // LIMIT
    const prefixCount = (vals) => vals.reduce(
      (a, v) => a + (String(v).length >= 64 ? 1 : 2), 0);
    if (Array.isArray(f.ids)) n += prefixCount(f.ids);
    if (Array.isArray(f.authors)) n += prefixCount(f.authors);
    if (Array.isArray(f.kinds)) n += f.kinds.length;
    if (typeof f.since === 'number') n += 1;
    if (typeof f.until === 'number') n += 1;
    n += searchTerms(f).length;
    for (const [key, vals] of Object.entries(f)) {
      if (key.startsWith('#') && Array.isArray(vals) && vals.length) n += 1 + vals.length;
    }
    return n;
  }

  queryFilter(f) {
    if (this.estimateParams(f) > 90) {
      // 最も長いリストを半分に割って再帰（各次元とも和集合で等価）
      const lists = [];
      for (const key of ['authors', 'ids', 'kinds']) {
        if (Array.isArray(f[key]) && f[key].length >= 2) lists.push(key);
      }
      for (const [key, vals] of Object.entries(f)) {
        if (key.startsWith('#') && Array.isArray(vals) && vals.length >= 2) lists.push(key);
      }
      lists.sort((a, b) => f[b].length - f[a].length);
      if (lists.length) {
        const key = lists[0];
        const mid = Math.ceil(f[key].length / 2);
        const merged = new Map();
        for (const part of [f[key].slice(0, mid), f[key].slice(mid)]) {
          for (const ev of this.queryFilter({ ...f, [key]: part })) {
            if (!merged.has(ev.id)) merged.set(ev.id, ev);
          }
        }
        const limit = Math.min(
          typeof f.limit === 'number' && f.limit >= 0 ? f.limit : DEFAULT_LIMIT, MAX_LIMIT);
        return [...merged.values()]
          .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
          .slice(0, limit);
      }
    }
    return this.queryFilterOnce(f);
  }

  queryFilterOnce(f) {
    const where = [];
    const params = [];
    const prefixCond = (col, vals) => {
      const uniq = [...new Set(vals.map(String))];
      const full = uniq.filter((s) => s.length >= 64);
      const prefixes = uniq.filter((s) => s.length < 64);
      const parts = [];
      if (full.length) {
        parts.push(`${col} IN (${full.map(() => '?').join(',')})`);
        params.push(...full);
      }
      for (const s of prefixes) { parts.push(`substr(${col}, 1, ?) = ?`); params.push(s.length, s); }
      where.push(`(${parts.join(' OR ')})`);
    };
    if (Array.isArray(f.ids) && f.ids.length) prefixCond('id', f.ids);
    if (Array.isArray(f.authors) && f.authors.length) prefixCond('pubkey', f.authors);
    if (Array.isArray(f.kinds) && f.kinds.length) {
      where.push(`kind IN (${f.kinds.map(() => '?').join(',')})`);
      params.push(...f.kinds.map(Number));
    }
    if (typeof f.since === 'number') { where.push('created_at >= ?'); params.push(f.since); }
    if (typeof f.until === 'number') { where.push('created_at <= ?'); params.push(f.until); }
    for (const term of searchTerms(f)) {
      where.push('instr(lower(content), lower(?)) > 0');
      params.push(term);
    }
    for (const [key, vals] of Object.entries(f)) {
      if (!key.startsWith('#') || !Array.isArray(vals) || !vals.length) continue;
      where.push(`EXISTS (SELECT 1 FROM event_tags t WHERE t.event_id = events.id
        AND t.name = ? AND t.value IN (${vals.map(() => '?').join(',')}))`);
      params.push(key.slice(1), ...vals.map(String));
    }
    const limit = Math.min(
      typeof f.limit === 'number' && f.limit >= 0 ? f.limit : DEFAULT_LIMIT, MAX_LIMIT);
    const sql = `SELECT raw FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC, id ASC LIMIT ?`;
    return [...this.sql.exec(sql, ...params, limit)].map((r) => JSON.parse(r.raw));
  }

  handleReq(ws, subId, filters) {
    const subs = this.subsOf(ws);
    subs[subId] = filters;
    this.setSubs(ws, subs);
    const seen = new Set();
    const events = [];
    for (const f of filters) {
      try {
        for (const ev of this.queryFilter(f || {})) {
          if (!seen.has(ev.id)) { seen.add(ev.id); events.push(ev); }
        }
      } catch (e) {
        // クエリ失敗でもEOSEは必ず返す（クライアントを待ち続けさせない）
        this.send(ws, ['NOTICE', `error: ${e && e.message || e}`]);
      }
    }
    events.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    for (const ev of events) this.send(ws, ['EVENT', subId, ev]);
    this.send(ws, ['EOSE', subId]);
  }

  async webSocketMessage(ws, message) {
    let msg;
    try { msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); }
    catch { return this.send(ws, ['NOTICE', 'invalid: not JSON']); }
    if (!Array.isArray(msg) || typeof msg[0] !== 'string') {
      return this.send(ws, ['NOTICE', 'invalid: expected array']);
    }
    const [type, a, ...rest] = msg;
    try {
      if (type === 'EVENT') return this.handleEvent(ws, a);
      if (type === 'REQ') {
        if (typeof a !== 'string' || !rest.length) return this.send(ws, ['NOTICE', 'invalid: REQ needs sub id and filter']);
        return this.handleReq(ws, a, rest);
      }
      if (type === 'CLOSE') {
        const subs = this.subsOf(ws);
        delete subs[a];
        this.setSubs(ws, subs);
        return;
      }
    } catch (e) {
      return this.send(ws, ['NOTICE', `error: ${e && e.message || e}`]);
    }
    if (type === 'COUNT') return this.send(ws, ['NOTICE', 'unsupported: COUNT']);
    return this.send(ws, ['NOTICE', `unsupported: ${type}`]);
  }

  async webSocketClose(ws) {
    const id = this.wsId(ws);
    if (id) {
      this.sql.exec('DELETE FROM subs WHERE ws_id = ?', id);
      this.subsCache.delete(id);
    }
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}

const NIP11 = {
  name: 'uro-relay',
  description: 'Personal relay. Reading is open; writing is allowlist-only (Zap receipts excepted).',
  pubkey: '',
  supported_nips: [1, 9, 11, 33, 50],
  software: 'uro-relay',
  version: '0.4.6',
  limitation: {
    max_message_length: 131072,
    max_subscriptions: 20,
    max_limit: MAX_LIMIT,
    auth_required: false,
    payment_required: false,
  },
};

const NAMES = {};

const TOP_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>uro-relay</title>
<style>
:root{--bg:#f4f7f0;--panel:#ffffff;--text:#1f2a22;--muted:#6b7a6e;--border:#dde5da;--accent:#2f6b4f}
@media (prefers-color-scheme:dark){:root{--bg:#101511;--panel:#1a211c;--text:#e6ede7;--muted:#93a497;--border:#2c362f;--accent:#7fc8a4}}
body{font-family:sans-serif;max-width:62rem;margin:0 auto;padding:1.2rem 1rem 2rem;line-height:1.6;background:var(--bg);color:var(--text)}
h1{margin:.2rem 0;font-size:1.4rem}
h2{font-size:1rem;margin:1.4rem 0 .4rem;padding-bottom:.25rem;border-bottom:2px solid var(--accent);display:inline-block}
.sub{color:var(--muted);margin-top:0;font-size:.92rem}
code{background:var(--panel);border:1px solid var(--border);border-radius:.4rem;padding:.05rem .4rem}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(6.5rem,1fr));gap:.6rem;margin:1rem 0}
.card{background:var(--panel);border:1px solid var(--border);border-radius:.8rem;padding:.55rem .9rem;color:var(--muted);font-size:.85rem}
.card b{font-size:1.45rem;display:block;color:var(--text);line-height:1.25}
table{border-collapse:collapse;margin:.2rem 0 .6rem;background:var(--panel);border:1px solid var(--border);border-radius:.8rem;overflow:hidden}
td,th{border-bottom:1px solid var(--border);padding:.3rem .9rem;text-align:left}
tr:last-child td{border-bottom:none}
.latest{background:var(--panel);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:.5rem;padding:.45rem .8rem;margin:.45rem 0;word-break:break-word}
.latest .body{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.meta{color:var(--muted);font-size:.82em}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 1.6rem;align-items:start}
@media (max-width:640px){.grid{grid-template-columns:1fr}}
table{width:100%}
td:last-child{text-align:right}
td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
a{color:var(--accent)}
</style></head>
<body>
<h1>uro-relay</h1>
<p class="sub">個人リレー。読み取りは誰でもできます。書き込みは許可リスト制です（Zapレシート kind:9735 を除く）。<br>
WebSocket: このページと同じホスト</p>
<div class="cards">
<div class="card">イベント<b id="total">-</b></div>
<div class="card">接続中<b id="conn">-</b></div>
<div class="card">書き手<b id="authors">-</b></div>
<div class="card">書込拒否<b id="rejected">-</b></div>
<div class="card">容量<b id="bytes">-</b></div>
</div>
<p class="sub" id="policy"></p>
<div class="grid">
<section><h2>kind別（上位20）</h2><table id="kinds"></table></section>
<section><h2>書き手別（上位20）</h2><table id="who"></table></section>
<section><h2>接続元（国別・累計・上位20）</h2><table id="countries"></table></section>
<section><h2>書込拒否（許可外・上位20）</h2><table id="rej"></table></section>
</div>
<h2>最新イベント（10件）</h2><div id="latest"></div>
<p class="sub">uro-relay v0.4.6（オープンソース）: <a href="https://github.com/betonetojp/uro-relay" target="_blank" rel="noopener">github.com/betonetojp/uro-relay</a> · <span id="asof"></span></p>
<script>
const NAMES = ${JSON.stringify(NAMES)};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const name = (pk) => NAMES[pk] || pk.slice(0, 8) + '…';
const num = (n) => Number(n || 0).toLocaleString('ja-JP');
const KIND_NAMES = {0:'プロフィール',1:'テキストノート',3:'フォローリスト',5:'削除',6:'リポスト',7:'リアクション',42:'チャンネル投稿',9735:'Zapレシート',10002:'リレーリスト',30023:'長文記事',30078:'アプリデータ'};
const kindLabel = (k) => 'kind:' + k + (KIND_NAMES[k] ? '（' + KIND_NAMES[k] + '）' : '');
const region = (() => { try { return new Intl.DisplayNames(['ja'], {type:'region'}); } catch { return null; } })();
const countryName = (c) => { try { return (region && region.of(c)) || c; } catch { return c; } };
const shortDate = (sec) => { const d = new Date(sec * 1000);
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
fetch('/stats').then((r) => r.json()).then((d) => {
  document.getElementById('total').textContent = num(d.total);
  document.getElementById('conn').textContent = num(d.connections);
  document.getElementById('authors').textContent = num(d.authors ?? d.byAuthor.length);
  document.getElementById('rejected').textContent = num(d.rejectedTotal);
  const fmt = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' :
    n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? (n / 1e3).toFixed(1) + ' KB' : n + ' B';
  document.getElementById('bytes').textContent = fmt(d.bytes || 0);
  document.getElementById('asof').textContent = new Date().toLocaleTimeString('ja-JP', {hour:'2-digit', minute:'2-digit'}) + '時点';
  const pol = d.policy || {};
  const parts = [];
  if (pol.retentionDays) parts.push(pol.retentionDays + '日保持');
  if (pol.maxEvents) parts.push(pol.maxEvents + '件まで');
  if (pol.maxBytes) parts.push(fmt(pol.maxBytes) + 'まで');
  if (pol.pruneKinds) parts.push('優先削除 kind:' + pol.pruneKinds);
  document.getElementById('policy').textContent =
    '保持ポリシー: ' + (parts.length ? parts.join(' / ') : '無制限');
  document.getElementById('countries').innerHTML = (d.countries || []).map((c) =>
    '<tr><td>' + esc(countryName(c.country)) + '</td><td class="num">' + num(c.n) + '回</td></tr>').join('') ||
    '<tr><td>まだありません</td></tr>';
  document.getElementById('rej').innerHTML = (d.rejected || []).map((r) =>
    '<tr><td>' + esc(name(r.pubkey)) + '</td><td>' + esc(kindLabel(r.kind)) + '</td><td class="num">' + num(r.n) + '回</td><td class="num">' +
    shortDate(r.last_at) + '</td></tr>').join('') ||
    '<tr><td>まだありません</td></tr>';
  document.getElementById('kinds').innerHTML =
    d.byKind.map((r) => '<tr><td>' + esc(kindLabel(r.kind)) + '</td><td class="num">' + num(r.n) + '</td></tr>').join('');
  document.getElementById('who').innerHTML =
    d.byAuthor.map((r) => '<tr><td>' + esc(name(r.pubkey)) + '</td><td class="num">' + num(r.n) + '</td></tr>').join('');
  document.getElementById('latest').innerHTML = d.latest.map((ev) =>
    '<div class="latest"><div class="body">' + esc(ev.content) + '</div>' +
    '<div class="meta">' + esc(name(ev.pubkey)) + ' · ' + esc(kindLabel(ev.kind)) + ' · ' + shortDate(ev.created_at) + '</div></div>').join('');
}).catch(() => { document.getElementById('total').textContent = '取得失敗'; });
</script>
</body></html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.get('Upgrade') === 'websocket') {
      const stub = env.RELAY.get(env.RELAY.idFromName('main'));
      const req = new Request(request);
      req.headers.set('x-relay-country', (request.cf && request.cf.country) || '??');
      return stub.fetch(req);
    }
    if ((request.headers.get('Accept') || '').includes('application/nostr+json')) {
      return Response.json(NIP11, {
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }
    if (url.pathname === '/stats') {
      const stub = env.RELAY.get(env.RELAY.idFromName('main'));
      return stub.fetch(request);
    }
    if (url.pathname === '/') {
      return new Response(TOP_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response('not found', { status: 404 });
  },
};
