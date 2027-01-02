// ローカル検証: wrangler dev を起動し、使い捨て鍵で一通り確認する。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const allowedSk = generateSecretKey();
const allowedPk = getPublicKey(allowedSk);
const outsiderSk = generateSecretKey();

const results = [];
const check = (name, cond, extra = '') => {
  results.push([name, !!cond, extra]);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

// 前回実行のローカルDBが残ると件数チェックがずれるので、毎回まっさらな状態で起動する
const stateDir = mkdtempSync(join(tmpdir(), 'uro-relay-verify-'));
const proc = spawn('./node_modules/.bin/wrangler',
  ['dev', '--port', String(PORT), '--persist-to', stateDir,
   '--var', `ALLOWED_PUBKEYS:${allowedPk}`],
  { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
proc.stdout.on('data', (d) => { log += d; });
proc.stderr.on('data', (d) => { log += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/');
      if (r.ok) return true;
    } catch { /* not yet */ }
    await sleep(1000);
  }
  return false;
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const queue = [];
    const waiters = [];
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else queue.push(msg);
    };
    ws.onerror = reject;
    ws.onopen = () => resolve({
      ws,
      send: (arr) => ws.send(JSON.stringify(arr)),
      waitFor: (pred, timeout = 5000) => new Promise((res, rej) => {
        const i = queue.findIndex(pred);
        if (i >= 0) return res(queue.splice(i, 1)[0]);
        const w = { pred, resolve: res };
        waiters.push(w);
        setTimeout(() => {
          const j = waiters.indexOf(w);
          if (j >= 0) { waiters.splice(j, 1); rej(new Error('timeout')); }
        }, timeout);
      }),
      collectUntilEose: async function (subId) {
        const events = [];
        for (;;) {
          const msg = await this.waitFor(
            (m) => (m[0] === 'EVENT' && m[1] === subId) || (m[0] === 'EOSE' && m[1] === subId));
          if (msg[0] === 'EOSE') return events;
          events.push(msg[2]);
        }
      },
    });
  });
}

const now = () => Math.floor(Date.now() / 1000);

try {
  check('wrangler dev 起動', await waitReady(), log.includes('Ready') ? '' : '');

  // NIP-11
  const nip11 = await (await fetch(BASE + '/', {
    headers: { Accept: 'application/nostr+json' },
  })).json();
  check('NIP-11 name', nip11.name === 'uro-relay', JSON.stringify(nip11.supported_nips));

  const a = await connect();
  const b = await connect();

  // 許可鍵で投稿 → OK
  const ev1 = finalizeEvent({
    kind: 1, created_at: now(), tags: [['t', 'proto-test']], content: 'hello relay',
  }, allowedSk);
  a.send(['EVENT', ev1]);
  const ok1 = await a.waitFor((m) => m[0] === 'OK' && m[1] === ev1.id);
  check('許可鍵の投稿がOK', ok1[2] === true, ok1[3] || '');

  // 別接続でREQ → イベント + EOSE（タグフィルタ）
  b.send(['REQ', 's1', { kinds: [1], '#t': ['proto-test'] }]);
  const got = await b.collectUntilEose('s1');
  check('別接続REQでイベント+EOSE', got.length === 1 && got[0].id === ev1.id);

  // ライブ配信: 購読中のbへ新規投稿が届く
  const ev2 = finalizeEvent({
    kind: 1, created_at: now(), tags: [['t', 'proto-test']], content: 'live',
  }, allowedSk);
  a.send(['EVENT', ev2]);
  const live = await b.waitFor((m) => m[0] === 'EVENT' && m[1] === 's1' && m[2].id === ev2.id);
  check('購読中へのライブ配信', !!live);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === ev2.id);

  // 許可外pubkeyは拒否
  const evOut = finalizeEvent({
    kind: 1, created_at: now(), tags: [], content: 'outsider',
  }, outsiderSk);
  a.send(['EVENT', evOut]);
  const okOut = await a.waitFor((m) => m[0] === 'OK' && m[1] === evOut.id);
  check('許可外pubkeyを拒否', okOut[2] === false, okOut[3]);

  // kind:9735 は許可外でも受付
  const evZap = finalizeEvent({
    kind: 9735, created_at: now(),
    tags: [['p', allowedPk], ['bolt11', 'lnbc1proto']], content: '',
  }, outsiderSk);
  a.send(['EVENT', evZap]);
  const okZap = await a.waitFor((m) => m[0] === 'OK' && m[1] === evZap.id);
  check('kind:9735は許可外でも受付', okZap[2] === true, okZap[3] || '');

  // 署名改ざんは拒否
  const evBad = { ...ev1, id: '0'.repeat(64), content: 'tampered' };
  a.send(['EVENT', evBad]);
  const okBad = await a.waitFor((m) => m[0] === 'OK' && m[1] === evBad.id);
  check('署名検証で改ざんを拒否', okBad[2] === false, okBad[3]);

  // ephemeral: 配信されるが保存されない
  b.send(['REQ', 's2', { kinds: [20777] }]);
  await b.collectUntilEose('s2');
  const evEph = finalizeEvent({
    kind: 20777, created_at: now(), tags: [], content: 'ephemeral',
  }, allowedSk);
  a.send(['EVENT', evEph]);
  const ephLive = await b.waitFor((m) => m[0] === 'EVENT' && m[1] === 's2');
  check('ephemeralがライブ配信される', ephLive[2].id === evEph.id);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === evEph.id);
  const c = await connect();
  c.send(['REQ', 's3', { kinds: [20777] }]);
  const ephStored = await c.collectUntilEose('s3');
  check('ephemeralが保存されていない', ephStored.length === 0);

  // replaceable: kind:0 は最新のみ
  const prof1 = finalizeEvent({ kind: 0, created_at: now() - 10, tags: [], content: '{"name":"old"}' }, allowedSk);
  const prof2 = finalizeEvent({ kind: 0, created_at: now(), tags: [], content: '{"name":"new"}' }, allowedSk);
  a.send(['EVENT', prof1]);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === prof1.id);
  a.send(['EVENT', prof2]);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === prof2.id);
  c.send(['REQ', 's4', { kinds: [0], authors: [allowedPk] }]);
  const profs = await c.collectUntilEose('s4');
  check('replaceableは最新のみ保持', profs.length === 1 && profs[0].id === prof2.id);

  // addressable: kind:30023 dタグ別
  const art1 = finalizeEvent({ kind: 30023, created_at: now() - 5, tags: [['d', 'x']], content: 'v1' }, allowedSk);
  const art2 = finalizeEvent({ kind: 30023, created_at: now(), tags: [['d', 'x']], content: 'v2' }, allowedSk);
  const art3 = finalizeEvent({ kind: 30023, created_at: now(), tags: [['d', 'y']], content: 'other' }, allowedSk);
  for (const ev of [art1, art2, art3]) {
    a.send(['EVENT', ev]);
    await a.waitFor((m) => m[0] === 'OK' && m[1] === ev.id);
  }
  c.send(['REQ', 's5', { kinds: [30023], authors: [allowedPk] }]);
  const arts = await c.collectUntilEose('s5');
  check('addressableはdタグごとに最新のみ',
    arts.length === 2 && arts.some((e) => e.id === art2.id) && arts.some((e) => e.id === art3.id));

  // kind:5 削除
  const del = finalizeEvent({ kind: 5, created_at: now(), tags: [['e', ev1.id]], content: '' }, allowedSk);
  a.send(['EVENT', del]);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === del.id);
  c.send(['REQ', 's6', { ids: [ev1.id] }]);
  const afterDel = await c.collectUntilEose('s6');
  check('kind:5で対象が消える', afterDel.length === 0);

  // since/limit
  c.send(['REQ', 's7', { kinds: [1], limit: 1 }]);
  const limited = await c.collectUntilEose('s7');
  check('limitが効く', limited.length === 1);

  // authorsが多いフィルタでもEOSEが返る（DO SQLiteのバインド上限100対策）
  const dummyPk = (i) => i.toString(16).padStart(64, '0');
  const manyAuthors = [allowedPk, ...Array.from({ length: 129 }, (_, i) => dummyPk(i + 1))];
  c.send(['REQ', 's8', { kinds: [1], authors: manyAuthors, limit: 100 }]);
  const manyGot = await c.collectUntilEose('s8');
  check('authors130人でもEOSE+イベント', manyGot.some((e) => e.id === ev2.id),
    `${manyGot.length}件`);
  c.send(['REQ', 's9', { ids: [ev2.id, ...Array.from({ length: 59 }, (_, i) => dummyPk(i + 1))] }]);
  const idsGot = await c.collectUntilEose('s9');
  check('ids60件でもEOSE+イベント', idsGot.length === 1 && idsGot[0].id === ev2.id);
  // 前方一致（短いauthors）も従来通り
  c.send(['REQ', 's10', { kinds: [1], authors: [allowedPk.slice(0, 8)] }]);
  const prefixGot = await c.collectUntilEose('s10');
  check('authors前方一致が効く', prefixGot.some((e) => e.id === ev2.id));
  // authors + #p 両方多い組み合わせ
  c.send(['REQ', 's11', {
    kinds: [9735], authors: [getPublicKey(outsiderSk), ...manyAuthors],
    '#p': [allowedPk, ...Array.from({ length: 99 }, (_, i) => dummyPk(i + 1))],
  }]);
  const comboGot = await c.collectUntilEose('s11');
  check('authors+#p両方多くてもEOSE', comboGot.some((e) => e.id === evZap.id),
    `${comboGot.length}件`);
  // ホーム相当: authors130 × 5フィルタ（attachment上限16KB超え）でもEOSE+ライブ配信
  c.send(['REQ', 'home', ...Array.from({ length: 5 },
    () => ({ kinds: [1], authors: manyAuthors, limit: 100 }))]);
  const homeGot = await c.collectUntilEose('home');
  check('authors130×5フィルタでもEOSE', homeGot.some((e) => e.id === ev2.id),
    `${homeGot.length}件`);
  const evLive2 = finalizeEvent({
    kind: 1, created_at: now(), tags: [], content: 'home live',
  }, allowedSk);
  a.send(['EVENT', evLive2]);
  const homeLive = await c.waitFor(
    (m) => m[0] === 'EVENT' && m[1] === 'home' && m[2].id === evLive2.id);
  check('大きい購読へのライブ配信', !!homeLive);
  await a.waitFor((m) => m[0] === 'OK' && m[1] === evLive2.id);

  a.ws.close(); b.ws.close(); c.ws.close();
} catch (e) {
  check('検証スクリプト完走', false, String(e && e.message || e));
  console.log(log.slice(-2000));
} finally {
  proc.kill('SIGTERM');
  rmSync(stateDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
