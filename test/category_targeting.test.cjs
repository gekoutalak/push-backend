// Offline test harness: the actual index.js runs with fake Express, Firestore,
// authentication, Google JWT and FCM. No real network, keys or server startup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function harness() {
  const routes = new Map();
  const sent = [];
  const users = {
    u15: { role: 'Αθλητής', mainCategory: 'Κ15' },
    u16: { normalizedRole: 'athlete', categories: ['Κ16'] },
    u18a: { role: 'Αθλήτρια', categories: ['Κ18'], teamGroups: { 'Κ18': 'A' } },
    u18b: { role: 'Αθλητής', mainCategory: 'Κ18', teamGroups: { 'Κ18': 'B' } },
    u20: { normalizedRole: 'athlete', category: 'Κ20' },
    old: { role: 'Αθλητής', categories: ['Παγκορασίδες'] },
    women: { role: 'Αθλητής', categories: ['ΓΥΝΑΙΚΩΝ'] },
    parent: { role: 'Γονέας' },
    staff: { role: 'Διαχειριστής' },
    coach: { role: 'Προπονητής' },
    eforos: { normalizedRole: 'eforos' },
    pending: { normalizedRole: 'pending', role: 'Διαχειριστής' },
    visitor: { role: 'Επισκέπτης' },
  };
  const tokens = Object.fromEntries(Object.keys(users).map(uid => [uid, { token: `${uid}-android` }]));
  tokens.u18b = { token: 'u18b-android', androidTokens: ['u18b-android'], webTokens: ['u18b-web'] };
  const doc = (id, value) => ({ id, exists: value !== undefined, data: () => value });
  const collection = name => {
    const data = name === 'users' ? users : name === 'deviceTokens' ? tokens : {};
    return { doc: id => ({ get: async () => doc(id, data[id]) }), get: async () => ({ docs: Object.entries(data).map(([id, value]) => doc(id, value)) }) };
  };
  const app = { use() {}, get() {}, post(url, ...handlers) { routes.set(url, handlers); }, listen() {} };
  const mocks = {
    express: () => app,
    'body-parser': { json: () => () => {} },
    'firebase-admin': { credential: { cert: () => ({}) }, initializeApp() {}, firestore: () => ({ collection }), auth: () => ({ verifyIdToken: async token => { if (token === 'invalid-token') throw Error('Invalid token'); return { uid: token }; } }) },
    googleapis: { google: { auth: { JWT: class { async authorize() { return { access_token: 'fake' }; } } } } },
    'node-fetch': async (_url, options) => { sent.push(JSON.parse(options.body).message); return { ok: true, status: 200, json: async () => ({}) }; },
  };
  vm.runInNewContext(source, {
    require: name => { if (!Object.hasOwn(mocks, name)) throw Error('Unexpected import: ' + name); return mocks[name]; },
    process: { env: { SERVICE_ACCOUNT_KEY: JSON.stringify({ project_id: 'offline', client_email: 'offline', private_key: 'offline' }) } },
    console: { log() {}, error() {} },
  });
  async function invoke(url, body, uid) {
    const handlers = routes.get(url);
    const req = { body, headers: uid ? { authorization: 'Bearer ' + uid } : {} };
    let nextPromise;
    let code = 200;
    let response;
    const res = { status(n) { code = n; return this; }, json(value) { response = value; return this; } };
    async function run(i) {
      await handlers[i](req, res, () => { nextPromise = run(i + 1); return nextPromise; });
    }
    await run(0);
    if (nextPromise) await nextPromise;
    return { code, response, sent };
  }
  return { invoke };
}
const broad = (h, roles, categories) => h.invoke('/send-notification', { title: 'Test', body: 'Test', roles, categories }, 'staff');
const ids = result => result.sent.map(m => m.token).sort();

test('Greek athlete role and K15 never select K16 or legacy category', async () => {
  const r = await broad(harness(), ['Αθλητής'], ['Κ15']);
  assert.equal(r.code, 200); assert.deepEqual(ids(r), ['u15-android']);
});
test('K16 and legacy membership stay distinct', async () => {
  assert.deepEqual(ids(await broad(harness(), ['Αθλητής'], ['Κ16'])), ['u16-android']);
  assert.deepEqual(ids(await broad(harness(), ['Αθλητής'], ['Παγκορασίδες'])), ['old-android']);
});
test('New K20 and women labels use explicit memberships', async () => {
  assert.deepEqual(ids(await broad(harness(), ['Αθλητής'], ['Κ20', 'ΓΥΝΑΙΚΩΝ'])), ['u20-android', 'women-android']);
});
test('General K18 push includes both groups and deduplicates device tokens', async () => {
  assert.deepEqual(ids(await broad(harness(), ['Αθλητής'], [' Κ18 '])), ['u18a-android', 'u18b-android', 'u18b-web']);
});
test('Category filter does not restrict explicitly selected parents', async () => {
  assert.deepEqual(ids(await broad(harness(), ['Αθλητής', 'Γονέας'], ['Κ15'])), ['parent-android', 'u15-android']);
});
test('Empty selection explicitly targets all athletes', async () => {
  assert.equal((await broad(harness(), ['Αθλητής'], [])).response.matchedUsers, 7);
});
test('Invalid category filters do not become broadcasts', async () => {
  for (const bad of [[' '], [null], ['Κ15', ''], 'Κ15']) {
    const r = await broad(harness(), ['Αθλητής'], bad);
    assert.equal(r.code, 400); assert.equal(r.sent.length, 0);
  }
});
test('Specific match recipient IDs and Web deep link remain intact', async () => {
  const r = await harness().invoke('/send-notification-users', {
    title: 'Test', body: 'Test', userIds: ['u18b', 'u18b'], data: { type: 'match_availability', matchId: 'match-1' },
  }, 'staff');
  assert.equal(r.code, 200); assert.deepEqual(ids(r), ['u18b-android', 'u18b-web']);
  for (const m of r.sent) {
    assert.equal(m.data.matchId, 'match-1');
    assert.equal(m.webpush.fcm_options.link, 'https://apsionikoskarlovasiou-fecff.web.app/?pushType=match_availability&matchId=match-1');
  }
});
test('Specific-user endpoint still rejects a visitor', async () => {
  const r = await harness().invoke('/send-notification-users', { title: 'Test', body: 'Test', userIds: ['u15'] }, 'visitor');
  assert.equal(r.code, 403); assert.equal(r.sent.length, 0);
});


// General push now requires a Firebase identity and an authorized staff role.
const generalPayload = { title: 'Test', body: 'Test', roles: ['Αθλητής'], categories: ['Κ15'] };
test('General push rejects missing authentication', async () => {
  const r = await harness().invoke('/send-notification', generalPayload);
  assert.equal(r.code, 401); assert.equal(r.sent.length, 0);
});
test('General push rejects invalid Firebase token', async () => {
  const r = await harness().invoke('/send-notification', generalPayload, 'invalid-token');
  assert.equal(r.code, 401); assert.equal(r.sent.length, 0);
});
test('General push rejects a token without a user document', async () => {
  const r = await harness().invoke('/send-notification', generalPayload, 'missing');
  assert.equal(r.code, 403); assert.equal(r.sent.length, 0);
});
test('General push rejects athletes, parents, visitors and pending staff', async () => {
  for (const uid of ['u15', 'parent', 'visitor', 'pending']) {
    const r = await harness().invoke('/send-notification', generalPayload, uid);
    assert.equal(r.code, 403); assert.equal(r.sent.length, 0);
  }
});
test('General push allows admin, coach and eforos with correct targeting', async () => {
  for (const uid of ['staff', 'coach', 'eforos']) {
    const r = await harness().invoke('/send-notification', generalPayload, uid);
    assert.equal(r.code, 200); assert.deepEqual(ids(r), ['u15-android']);
  }
});
