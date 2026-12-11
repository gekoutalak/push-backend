// Offline test harness: the actual index.js runs with fake Express, Firestore,
// authentication, Google JWT and FCM. No real network, keys or server startup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

function harness({enabled=true,wrongProject=false,emulator=false,broken=false,disabled=false,locked=false,missing=false,conflict=false}={}) {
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
  users.roster = {recordType:'athlete_roster',role:'Αθλήτρια',normalizedRole:'athlete',status:'active',mainCategory:'Κ15'};
  users.unlinked = {...users.roster};
  tokens.login = {androidTokens:['linked-android'],webTokens:['linked-web']};
  tokens.roster = {token:'wrong-roster-token'};
  tokens.unlinked = {token:'wrong-unlinked-token'};
  const accounts = {login:{athleteId:'roster',status:'active'}};
  const links = {roster:{uid:broken?'wrong':'login'}};
  const locks = locked ? {login:{status:'processing'}} : {};
  if(conflict) users.login={role:'Αθλητής',mainCategory:'Κ15'};
  const doc = (id, value) => ({ id, exists: value !== undefined, data: () => value });
  const collection = name => {
    const data = name === 'users' ? users : name === 'deviceTokens' ? tokens : name==='athlete_accounts'?accounts:name==='athlete_account_links'?links:name==='account_deletion_requests'?locks:{};
    return { doc: id => ({ get: async () => doc(id, data[id]) }), get: async () => ({ docs: Object.entries(data).map(([id, value]) => doc(id, value)) }) };
  };
  const app = { use() {}, get() {}, post(url, ...handlers) { routes.set(url, handlers); }, listen() {} };
  const mocks = {
    express: () => app,
    'body-parser': { json: () => () => {} },
    'firebase-admin': { credential: { cert: () => ({}) }, initializeApp() {}, firestore: () => ({ collection,runTransaction: async fn=>fn({get:ref=>ref.get()}) }), auth: () => ({ getUser:async uid=>{if(missing)throw Object.assign(Error('missing'),{code:'auth/user-not-found'});return {uid,disabled,emailVerified:true};}, verifyIdToken: async token => { if (token === 'invalid-token') throw Error('Invalid token'); return { uid: token }; } }) },
    googleapis: { google: { auth: { JWT: class { async authorize() { return { access_token: 'fake' }; } } } } },
    'node-fetch': async (_url, options) => { sent.push(JSON.parse(options.body).message); return { ok: true, status: 200, json: async () => ({}) }; },
  };
  vm.runInNewContext(source, {
    require: name => { if(name==='./athlete_push_identity.cjs')return require('../athlete_push_identity.cjs'); if (!Object.hasOwn(mocks, name)) throw Error('Unexpected import: ' + name); return mocks[name]; },
    process: { env: { SERVICE_ACCOUNT_KEY: JSON.stringify({ project_id: wrongProject?'offline':'apsionikoskarlovasiou-fecff', client_email: 'offline', private_key: 'offline' }), ...(enabled?{IONIKOS_LINKED_IDENTITY_ENABLED:'true'}:{}), ...(emulator?{FIRESTORE_EMULATOR_HOST:'127.0.0.1:8180'}:{}) } },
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


const specific=(h,userIds)=>h.invoke('/send-notification-users',{title:'Test',body:'Test',userIds,data:{type:'match_availability',matchId:'match-1'}},'staff');
test('linked mode category routes by roster, not login; excludes roster device tokens',async()=>{
 const r=await broad(harness(),['Αθλητής'],['Κ15']);assert.equal(r.code,200);assert.deepEqual(ids(r),['linked-android','linked-web','u15-android']);
});
test('linked mode wrong category never gets linked tokens',async()=>{assert.deepEqual(ids(await broad(harness(),['Αθλητής'],['Κ16'])),['u16-android']);});
test('specific roster and login aliases deduplicate and preserve deep link',async()=>{
 const r=await specific(harness(),['roster','login','roster']);assert.equal(r.code,200);assert.deepEqual(ids(r),['linked-android','linked-web']);for(const m of r.sent)assert.equal(m.webpush.fcm_options.link,'https://apsionikoskarlovasiou-fecff.web.app/?pushType=match_availability&matchId=match-1');
});
test('unlinked roster never receives push even with old token document',async()=>{assert.deepEqual(ids(await specific(harness(),['unlinked'])),[]);});
for(const option of ['broken','disabled','locked','missing','conflict'])test('linked '+option+' denied in both routes',async()=>{
 const r=await broad(harness({[option]:true}),['Αθλητής'],['Κ15']);assert.equal(r.code,200);assert.ok(!ids(r).some(x=>x.startsWith('linked-')||x.startsWith('wrong-')));
 assert.deepEqual(ids(await specific(harness({[option]:true}),['roster','login'])),[]);
});
test('linked mode keeps parent and legacy category targeting',async()=>{assert.deepEqual(ids(await broad(harness(),['Αθλητής','Γονέας'],['Κ16'])),['parent-android','u16-android']);});
test('missing release flag does not send linked login notifications',async()=>{const r=await specific(harness({enabled:false}),['login']);assert.deepEqual(ids(r),[]);});

test('wrong project cannot enable linked push',async()=>{assert.deepEqual(ids(await specific(harness({wrongProject:true}),['login'])),[]);});
test('emulator cannot enable production linked push',async()=>{assert.deepEqual(ids(await specific(harness({emulator:true}),['login'])),[]);});
