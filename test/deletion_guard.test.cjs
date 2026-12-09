// Execute the actual Express handlers against a local, transactional fake.
// This is an offline behavior test, not a Firestore emulator integration test.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname,'..','index.js'),'utf8');
const dateMillis = Date.UTC(2026,11,7,16,30);
const timestamp = (ms = dateMillis) => ({toMillis: () => ms});
function fixture(extra = {}, options = {}) {
  const data = new Map(Object.entries({
    'users/admin':{role:'Διαχειριστής',status:'active'},
    'users/coach':{role:'Προπονητής',status:'active'},
    'users/athlete':{role:'Αθλητής',status:'active'},
    'users/pending':{role:'Προπονητής',status:'pending'},
    'users/conflict':{role:'Αθλητής',normalizedRole:'admin',status:'active'},
    'users/target':{role:'Γονέας',status:'active'},
    'users/parent':{role:'Γονέας',linkedAthletes:['target'],children:['target']},
    'deviceTokens/target':{token:'fake'},
    'trainings/t1':{category:'Κ18',dateTime:timestamp()},
    'trainings/t2':{category:'Κ18',dateTime:timestamp(dateMillis+86400000)},
    'matches/m1':{category:'Κ20',date:timestamp()},
    ...extra,
  }));
  const routes = new Map();
  const deletedAuth = [];
  const authData = new Map([['target',{email:'target@example.test'}]]);
  let counter = 0;
  const collection = p => ({kind:'query',path:p, doc:id => ref(`${p}/${id || `new-${++counter}`}`),limit(n){return {...this,limitCount:n};}});
  const ref = p => ({kind:'doc',path:p,id:p.split('/').at(-1),collection:n=>collection(`${p}/${n}`),get:async()=>snapshot(p)});
  const snapshot = p => ({id:p.split('/').at(-1),ref:ref(p),exists:data.has(p),data:()=>data.get(p)});
  function read(q) {
    if(q.kind==='doc') return snapshot(q.path);
    let keys = [...data.keys()].filter(p=>q.kind==='group' ? p.split('/').at(-2)===q.path : p.startsWith(`${q.path}/`) && p.split('/').length===q.path.split('/').length+1);
    if(q.limitCount) keys=keys.slice(0,q.limitCount);
    const docs=keys.map(snapshot);
    return {docs,empty:docs.length===0};
  }
  const db = {collection,collectionGroup:n=>({kind:'group',path:n,limit(limitCount){return {...this,limitCount};}}),async runTransaction(fn){
    const writes=[];
    const tx={get:async q=>read(q),delete:r=>writes.push(()=>data.delete(r.path)),set:(r,d)=>writes.push(()=>data.set(r.path,d)),update:(r,d)=>writes.push(()=>data.set(r.path,{...data.get(r.path),...d}))};
    const result=await fn(tx);
    if(options.transactionFailure) throw Error('Simulated transaction commit failure');
    for(const write of writes) write();
    return result;
  }};
  const firestore=()=>db;
  firestore.FieldValue={serverTimestamp:()=>timestamp()};
  const app={use(){},get(){},post(url,...handlers){routes.set(url,handlers);},listen(){}};
  const mocks={'./account_deletion.cjs':require('../account_deletion.cjs'),express:()=>app,'body-parser':{json:()=>()=>{}},'firebase-admin':{credential:{cert:()=>({})},initializeApp(){},firestore,auth:()=>({verifyIdToken:async uid=>({uid}),getUser:async uid=>{if(!authData.has(uid)) throw Object.assign(Error('missing'),{code:'auth/user-not-found'});return authData.get(uid);},deleteUser:async uid=>{if(options.authFailure) throw Object.assign(Error('failed'),{code:'auth/internal-error'});if(!authData.has(uid)) throw Object.assign(Error('missing'),{code:'auth/user-not-found'});authData.delete(uid);deletedAuth.push(uid);}})},googleapis:{google:{}},'node-fetch':()=>{throw Error('Network forbidden');}};
  vm.runInNewContext(source,{require:n=>{if(!Object.hasOwn(mocks,n))throw Error(n);return mocks[n];},process:{env:{SERVICE_ACCOUNT_KEY:'{}',ACCOUNT_DELETION_ENABLED:options.disabled?'false':'true'}},console:{log(){},error(){}}});
  async function invoke(url,body,uid='admin'){
    const handlers=routes.get(url);let code=200,response,nextPromise;
    const req={body,headers:{authorization:`Bearer ${uid}`}};
    const res={status(n){code=n;return this;},json(v){response=v;return this;}};
    async function run(i){await handlers[i](req,res,()=>{nextPromise=run(i+1);return nextPromise;});}
    await run(0);if(nextPromise)await nextPromise;
    return {code,response};
  }
  return {data,deletedAuth,authData,invoke};
}
const record=(id,date=dateMillis,category='Κ18')=>({id,dateMillis:date,updatedAtMillis:null,createdAtMillis:null,category});
const schedule=(h,records,uid='admin',collection='trainings')=>h.invoke('/delete-schedule',{collection,records},uid);
test('safe training deletes through transaction and creates audit record',async()=>{
  const h=fixture();assert.equal((await schedule(h,[record('t1')],'coach')).code,200);
  assert.equal(h.data.has('trainings/t1'),false);assert.equal(h.data.has('trainings/t2'),true);
  assert.equal([...h.data.keys()].filter(k=>k.startsWith('audit_logs/')).length,1);
});
test('one linked training blocks entire selection and leaves all data',async()=>{
  const h=fixture({'attendance/a':{trainingId:'t1',athleteId:'athlete'}});
  assert.equal((await schedule(h,[record('t1'),record('t2',dateMillis+86400000)])).code,409);
  assert.equal(h.data.has('trainings/t1'),true);assert.equal(h.data.has('trainings/t2'),true);
  assert.equal([...h.data.keys()].filter(k=>k.startsWith('audit_logs/')).length,0);
});
test('legacy dated or undated records conservatively block deletion',async()=>{
  for(const entry of [{date:timestamp()},{}]){
    const h=fixture({'attendance_sessions/legacy':entry});
    assert.equal((await schedule(h,[record('t1')])).code,409);assert.equal(h.data.has('trainings/t1'),true);
  }
});
test('match with closed request or orphan response cannot be deleted',async()=>{
  for(const extra of [{'match_availability_requests/m1':{active:false}},{'match_availability_requests/m1/responses/athlete':{status:'yes'}}]){
    const h=fixture(extra);assert.equal((await schedule(h,[record('m1',dateMillis,'Κ20')],'admin','matches')).code,409);
    assert.equal(h.data.has('matches/m1'),true);
  }
});
test('stale selection and nonstaff or inactive/conflicting roles fail closed',async()=>{
  const h=fixture();assert.equal((await schedule(h,[record('t1',dateMillis-1)])).code,409);
  for(const uid of ['athlete','pending','conflict']) assert.equal((await schedule(h,[record('t1')],uid)).code,403);
  assert.equal(h.data.has('trainings/t1'),true);
});
test('user with payment, attendance, QR or orphan match response is protected',async()=>{
  for(const extra of [{'payments/p':{athleteIds:['target']}},{'attendance/a':{athleteId:'target'}},{'attendance_sessions/s':{eligibleAthleteIds:['target']}},{'match_availability_requests/m/responses/target':{status:'yes'}}]){
    const h=fixture(extra);assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);
    assert.equal(h.data.has('users/target'),true);assert.equal(h.deletedAuth.length,0);
  }
});
test('only admin deletes unlinked account, token and parent links',async()=>{
  const h=fixture();assert.equal((await h.invoke('/delete-user',{uid:'target'},'coach')).code,403);
  assert.equal((await h.invoke('/delete-user',{uid:'admin'})).code,400);
  assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);
  assert.equal(h.data.has('users/target'),false);assert.equal(h.data.has('deviceTokens/target'),false);
  assert.equal(h.data.get('users/parent').linkedAthletes.length,0);assert.equal(h.data.get('users/parent').children.length,0);
  assert.equal(h.deletedAuth.join(','),'target');
});
test('Auth partial failure is explicit, never reported as success',async()=>{
  const h=fixture({}, {authFailure:true});const result=await h.invoke('/delete-user',{uid:'target'});
  assert.equal(result.code,503);assert.equal(result.response.success,false);assert.equal(h.data.has('users/target'),false);
});

// Package 4: presence is disposable, not protected historical attendance.
test('account deletion removes only the target presence on both platforms',async()=>{
  const h=fixture({
    'user_presence/target':{androidLastSeen:timestamp(),webLastSeen:timestamp()},
    'user_presence/athlete':{androidLastSeen:timestamp()},
    'user_presence/admin':{webLastSeen:timestamp()},
  });
  const other=h.data.get('user_presence/athlete');
  const actor=h.data.get('user_presence/admin');
  assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);
  assert.equal(h.data.has('user_presence/target'),false);
  assert.equal(h.data.has('users/target'),false);
  assert.equal(h.data.has('deviceTokens/target'),false);
  assert.equal(h.data.get('user_presence/athlete'),other);
  assert.equal(h.data.get('user_presence/admin'),actor);
  assert.equal(h.deletedAuth.join(','),'target');
});
test('protected history and unauthorized deletion preserve presence',async()=>{
  const h=fixture({'user_presence/target':{webLastSeen:timestamp()},'payments/p':{athleteId:'target'}});
  const before=h.data.get('user_presence/target');
  assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);
  assert.equal(h.data.get('user_presence/target'),before);
  assert.equal(h.data.has('users/target'),true);
  assert.equal(h.data.has('deviceTokens/target'),true);
  const clean=fixture({'user_presence/target':before});
  assert.equal((await clean.invoke('/delete-user',{uid:'target'},'coach')).code,403);
  assert.equal(clean.data.get('user_presence/target'),before);
  assert.equal(clean.data.has('users/target'),true);
  assert.equal(clean.deletedAuth.length,0);
  assert.equal(h.deletedAuth.length,0);
});
test('Firestore transaction failure leaves presence and account intact',async()=>{
  const h=fixture({'user_presence/target':{androidLastSeen:timestamp()}},{transactionFailure:true});
  const before=h.data.get('user_presence/target');
  assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,500);
  assert.equal(h.data.get('user_presence/target'),before);
  assert.equal(h.data.has('users/target'),true);
  assert.equal(h.data.has('deviceTokens/target'),true);
  assert.equal(h.deletedAuth.length,0);
});
test('Auth partial failure removes presence but still reports failure',async()=>{
  const h=fixture({'user_presence/target':{webLastSeen:timestamp()}},{authFailure:true});
  const result=await h.invoke('/delete-user',{uid:'target'});
  assert.equal(result.code,503);
  assert.equal(result.response.success,false);
  assert.equal(h.data.has('user_presence/target'),false);
  assert.equal(h.data.has('users/target'),false);
  assert.equal(h.deletedAuth.length,0);
});
test('retry can clean orphan presence even if user profile is already missing',async()=>{
  const h=fixture({'user_presence/target':{webLastSeen:timestamp()}});
  h.data.delete('users/target');
  assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);
  assert.equal(h.data.has('user_presence/target'),false);
  assert.equal(h.deletedAuth.join(','),'target');
});

// Direct endpoint must never bypass the common guard or request tombstone.
test('direct deletion disabled until rules are ready',async()=>{
  const h=fixture({}, {disabled:true}); assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,503); assert.ok(h.data.has('users/target'));assert.ok(h.authData.has('target'));
});
test('direct deletion protects athlete roster without history',async()=>{
  const h=fixture({'users/target':{role:'Αθλητής',status:'active'}}); assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);assert.ok(h.data.has('users/target'));assert.ok(h.authData.has('target'));
});
test('direct deletion preserves an existing user request',async()=>{
  for(const status of ['pending','in_review','processing','awaiting_notice','completed']){
    const request={status,email:'target@example.test'}; const h=fixture({'account_deletion_requests/target':request});
    assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);assert.equal(h.data.get('account_deletion_requests/target'),request);assert.ok(h.authData.has('target'));
  }
});
test('direct deletion checks audit and private QR data',async()=>{
  for(const extra of [{'audit_logs/a':{before:{email:'target@example.test'}}},{'attendance_sessions/a/private/qr':{eligibleAthletes:['target']}}]){
    const h=fixture(extra);assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);assert.ok(h.authData.has('target'));
  }
});
test('direct deletion creates minimal completed tombstone and is idempotent',async()=>{
  const h=fixture();assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);const d=h.data.get('account_deletion_requests/target');assert.equal(d.status,'completed');assert.equal(d.source,'admin_direct');assert.equal(d.email,undefined);assert.equal(d.checkNames,undefined);assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);assert.equal(h.deletedAuth.length,1);
});
test('direct partial failure retains lock and can be retried',async()=>{
  const opts={authFailure:true};const h=fixture({},opts);assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,503);assert.equal(h.data.get('account_deletion_requests/target').status,'processing');opts.authFailure=false;assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,200);assert.equal(h.data.get('account_deletion_requests/target').status,'completed');
});
test('direct retry detects changed email and new linked history',async()=>{
  for(const changed of ['email','history']){const opts={authFailure:true};const h=fixture({},opts);assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,503);opts.authFailure=false;if(changed==='email')h.authData.set('target',{email:'changed@example.test'});else h.data.set('payments/new',{parentId:'target'});assert.equal((await h.invoke('/delete-user',{uid:'target'})).code,409);assert.ok(h.authData.has('target'));assert.equal(h.data.get('account_deletion_requests/target').status,'processing');}
});
