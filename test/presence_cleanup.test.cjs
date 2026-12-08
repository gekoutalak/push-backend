'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cleanupPresence, handlePresenceCleanup, RETENTION_MS, MAX_PER_FIELD } = require('../presence_cleanup.cjs');
class Timestamp {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
  static fromMillis(ms) { return new Timestamp(ms); }
}
const DELETE = Symbol('delete field');
const FieldValue = { delete: () => DELETE };
const nowMs = Date.now();
const cutoff = nowMs - RETENTION_MS;
const old = Timestamp.fromMillis(cutoff - 1000);
const exact = Timestamp.fromMillis(cutoff);
const fresh = Timestamp.fromMillis(nowMs - 1000);
function fixture(initial, beforeRead) {
  const data = new Map(Object.entries(initial));
  let writes = 0;
  const ref = id => ({ id });
  const db = {
    collection(name) {
      assert.equal(name, 'user_presence');
      return { where(field, op, time) {
        assert.ok(['androidLastSeen', 'webLastSeen'].includes(field));
        assert.equal(op, '<=');
        return { limit(n) { return { async get() {
          return { docs: [...data.entries()].filter(([id, value]) => value[field] instanceof Timestamp &&
            value[field].toMillis() <= time.toMillis()).slice(0, n).map(([id]) => ({ id, ref: ref(id) })) };
        } }; } };
      } };
    },
    async runTransaction(fn) {
      const changes = [];
      const result = await fn({
        async get(r) { if (beforeRead) beforeRead(data, r.id); return { exists: data.has(r.id), data: () => data.get(r.id) }; },
        delete(r) { changes.push(() => { data.delete(r.id); writes++; }); },
        update(r, patch) { changes.push(() => { const next = { ...data.get(r.id) }; for (const [k,v] of Object.entries(patch)) {
          assert.equal(v, DELETE); delete next[k]; } data.set(r.id, next); writes++; }); },
      });
      for (const apply of changes) apply();
      return result;
    },
  };
  return { data, db, get writes() { return writes; }, run(dryRun = false) { return cleanupPresence({ db, Timestamp, FieldValue, nowMs, dryRun }); } };
}
test('removes expired Android only and preserves fresh Web', async () => {
  const h = fixture({ a: { androidLastSeen: old, webLastSeen: fresh } });
  assert.deepEqual(await h.run(), { dryRun:false, candidates:1, androidFields:1, webFields:0, documents:0, skipped:0, mayHaveMore:false });
  assert.deepEqual(h.data.get('a'), { webLastSeen:fresh });
});
test('removes expired Web only and preserves fresh Android', async () => {
  const h = fixture({ a: { androidLastSeen:fresh, webLastSeen:old } });
  await h.run(); assert.deepEqual(h.data.get('a'), { androidLastSeen:fresh });
});
test('deletes document when both fields expired, including exact 30 days', async () => {
  const h = fixture({ a: { androidLastSeen:old, webLastSeen:exact } });
  const r = await h.run(); assert.equal(r.documents,1); assert.equal(r.androidFields,1); assert.equal(r.webFields,1); assert.equal(h.data.has('a'),false); assert.equal(h.writes,1);
});
test('deletes lone expired timestamp; does not touch fresh or missing fields', async () => {
  const h = fixture({ a:{androidLastSeen:old}, b:{webLastSeen:fresh}, c:{} });
  await h.run(); assert.equal(h.data.has('a'),false); assert.deepEqual(h.data.get('b'),{webLastSeen:fresh}); assert.deepEqual(h.data.get('c'),{});
});
test('preserves unknown fields and malformed timestamps', async () => {
  const h = fixture({ a:{androidLastSeen:old,webLastSeen:'unexpected',other:42} });
  await h.run(); assert.deepEqual(h.data.get('a'),{webLastSeen:'unexpected',other:42});
});
test('fresh heartbeat after query is preserved by transactional re-read', async () => {
  const h = fixture({ a:{androidLastSeen:old,webLastSeen:old} }, (data,id)=>data.set(id,{androidLastSeen:fresh,webLastSeen:old}));
  const r = await h.run(); assert.equal(r.androidFields,0); assert.equal(r.webFields,1); assert.deepEqual(h.data.get('a'),{androidLastSeen:fresh});
});
test('already removed document is skipped, never recreated', async () => {
  const h = fixture({ a:{webLastSeen:old} }, (data,id)=>data.delete(id));
  assert.equal((await h.run()).skipped,1); assert.equal(h.writes,0);
});
test('dry run counts intended removals without writes', async () => {
  const h = fixture({ a:{androidLastSeen:old,webLastSeen:old} });
  assert.equal((await h.run(true)).documents,1); assert.equal(h.writes,0); assert.equal(h.data.has('a'),true);
});
test('repeat is idempotent', async () => {
  const h = fixture({ a:{androidLastSeen:old} }); await h.run(); assert.equal((await h.run()).candidates,0); assert.equal(h.writes,1);
});
test('bounded candidate batch reports backlog', async () => {
  const h = fixture(Object.fromEntries(Array.from({length:MAX_PER_FIELD+1},(_,i)=>[`a${i}`,{webLastSeen:old}])));
  const r = await h.run(); assert.equal(r.mayHaveMore,true); assert.equal(r.documents,MAX_PER_FIELD); assert.equal(h.data.size,1);
  assert.equal((await h.run()).documents,1);
});
test('transaction failure propagates for a later retry', async () => {
  const h = fixture({ a:{androidLastSeen:old} }); h.db.runTransaction = async()=>{ throw Error('simulated failure'); };
  await assert.rejects(h.run(), /simulated failure/); assert.equal(h.writes,0);
});
const secret = 'a'.repeat(64);
async function invoke(h, opts={}, body={}, header=`Bearer ${secret}`) {
  let code, json;
  const res = { setHeader(){}, status(n){ code=n; return this; }, json(v){ json=v; return this; } };
  await handlePresenceCleanup({headers:{authorization:header},body},res,{db:h.db,Timestamp,FieldValue,secret,enabled:'true',allowDelete:'true',projectId:'apsionikoskarlovasiou-fecff',...opts});
  return { code,json };
}
test('endpoint refuses disabled, misconfigured or wrong project', async () => {
  const h = fixture({ a:{androidLastSeen:old} });
  for(const opts of [{enabled:undefined},{secret:''},{projectId:'demo-ionikos-final'}]) assert.equal((await invoke(h,opts,{dryRun:false})).code,503);
  assert.equal(h.writes,0);
});
test('endpoint refuses invalid token before any deletion', async () => {
  const h = fixture({ a:{androidLastSeen:old} });
  for(const header of ['', 'Bearer '+ 'b'.repeat(64), 'Bearer short']) assert.equal((await invoke(h,{}, {dryRun:false},header)).code,401);
  assert.equal(h.writes,0);
});
test('endpoint defaults to dry run and rejects arbitrary options', async () => {
  const h = fixture({ a:{androidLastSeen:old} });
  assert.equal((await invoke(h)).json.dryRun,true);
  for(const body of [{collection:'users'}, {dryRun:'false'},null,[]]) assert.equal((await invoke(h,{},body)).code,400);
  assert.equal(h.writes,0);
});
test('endpoint requires explicit deletion switch and request', async () => {
  const h = fixture({ a:{androidLastSeen:old} });
  assert.equal((await invoke(h,{allowDelete:undefined},{dryRun:false})).code,403); assert.equal(h.writes,0);
  const r=await invoke(h,{}, {dryRun:false}); assert.equal(r.code,200); assert.equal(r.json.documents,1); assert.equal(h.data.has('a'),false);
});
