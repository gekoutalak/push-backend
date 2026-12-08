const {test} = require('node:test');
const assert = require('node:assert/strict');
const {makeWorkflow,matches} = require('../account_deletion.cjs');
function fixture(extra={}, opts={}) {
  const data = new Map(Object.entries({
    'users/admin':{role:'admin',status:'active'},
    'users/otheradmin':{role:'admin',status:'active'},
    'users/target':{role:'parent',firstName:'Test',lastName:'Member',email:'target@example.test'},
    'users/child':{role:'athlete',parentIds:['target','different']},
    'deviceTokens/target':{token:'fake'},'user_presence/target':{androidLastSeen:1},
    'account_deletion_requests/target':{status:'in_review',email:'target@example.test',createdAt:1},
    ...extra,
  }));
  const authData = new Map([['target',{email:'target@example.test'}]]);
  const ref = path => ({path,id:path.split('/').at(-1),kind:'doc'});
  const query = (path,kind) => ({path,kind,doc:id=>ref(`${path}/${id}`),limit:n=>({...query(path,kind),n})});
  const snapshot = path => ({id:path.split('/').at(-1),ref:ref(path),exists:data.has(path),data:()=>data.get(path)});
  function read(r) {
    if(r.kind==='doc') return snapshot(r.path);
    const keys = [...data.keys()].filter(p=>r.kind==='group' ? p.split('/').at(-2)===r.path : p.split('/').slice(0,-1).join('/')===r.path);
    return {docs:keys.slice(0,r.n).map(snapshot)};
  }
  const db = {collection:n=>query(n,'collection'),collectionGroup:n=>query(n,'group'),async runTransaction(fn){
    const writes=[];
    const tx={get:async r=>read(r),set:(r,d)=>writes.push(()=>data.set(r.path,d)),update:(r,d)=>writes.push(()=>data.set(r.path,{...data.get(r.path),...d})),delete:r=>writes.push(()=>data.delete(r.path))};
    const result=await fn(tx); if(opts.failCommit) throw Error('commit failure'); for(const w of writes) w(); return result;
  }};
  const auth = {async getUser(uid){if(!authData.has(uid)) throw Object.assign(Error('missing'),{code:'auth/user-not-found'});return authData.get(uid);},async deleteUser(uid){if(opts.failAuth) throw Error('auth failure');authData.delete(uid);}};
  const flow = makeWorkflow({db,auth,serverTimestamp:()=>2,assertActor:async(tx,uid)=>{const a=await tx.get(ref(`users/${uid}`));if(a.data()?.role!=='admin'||a.data()?.status!=='active') throw Object.assign(Error('denied'),{httpStatus:403});}});
  return {data,authData,flow,opts};
}
const reject = (promise,code)=>assert.rejects(promise,e=>e.httpStatus===code);
test('inspect is read-only and counts parent links',async()=>{const h=fixture();assert.deepEqual(await h.flow.inspect('target','admin'),{status:'in_review',blocks:{},parentLinks:1});assert.equal(h.data.has('users/target'),true);});
test('non-admin and self cannot inspect or execute',async()=>{const h=fixture();for(const action of ['inspect','execute','confirmNotice']) {await reject(h.flow[action]('target','child'),403);await reject(h.flow[action]('target','target'),400);}assert.equal(h.authData.has('target'),true);});
test('pending request cannot execute',async()=>{const h=fixture({'account_deletion_requests/target':{status:'pending',email:'target@example.test'}});await reject(h.flow.execute('target','admin'),409);});
test('linked history blocks deletion even if inspect was previously clear',async()=>{const h=fixture();await h.flow.inspect('target','admin');h.data.set('attendance/a_target',{athleteId:'target'});await reject(h.flow.execute('target','admin'),409);assert.equal(h.authData.has('target'),true);assert.equal(h.data.has('users/target'),true);});
test('all known linked data including audit copies and private QR block deletion',async()=>{for(const [p,d] of Object.entries({'payments/p':{familyKey:'parent_target'},'income/i':{name:'Test Member'},'audit_logs/a':{before:{email:'target@example.test'}},'attendance_sessions/s/private/qr':{eligibleAthletes:[{uid:'target'}]},'match_availability_requests/m/responses/target':{status:'yes'},'notifications/n':{createdByUid:'target'}})){const h=fixture({[p]:d});const result=await h.flow.inspect('target','admin');assert.ok(Object.keys(result.blocks).length,p);await reject(h.flow.execute('target','admin'),409);}});
test('athlete roster is protected even with no historical records',async()=>{const h=fixture({'users/target':{role:'Αθλητής'}});assert.equal((await h.flow.inspect('target','admin')).blocks.athlete_roster,1);await reject(h.flow.execute('target','admin'),409);});
test('safe deletion leaves child and financial data of unrelated user intact',async()=>{const h=fixture({'payments/unrelated':{athleteId:'child',amount:20}});assert.deepEqual(await h.flow.execute('target','admin'),{status:'awaiting_notice'});assert.equal(h.authData.has('target'),false);assert.equal(h.data.has('users/target'),false);assert.equal(h.data.has('deviceTokens/target'),false);assert.equal(h.data.has('user_presence/target'),false);assert.deepEqual(h.data.get('users/child').parentIds,['different']);assert.equal(h.data.get('payments/unrelated').amount,20);});
test('notification confirmation is not allowed before deletion',async()=>{const h=fixture();await reject(h.flow.confirmNotice('target','admin'),409);});
test('completion minimizes email and identity data only after notification confirmation',async()=>{const h=fixture();await h.flow.execute('target','admin');assert.equal(h.data.get('account_deletion_requests/target').email,'target@example.test');assert.deepEqual(await h.flow.confirmNotice('target','admin'),{status:'completed'});assert.deepEqual(h.data.get('account_deletion_requests/target'),{status:'completed',createdAt:1,completedAt:2,completedBy:'admin'});assert.deepEqual(await h.flow.execute('target','admin'),{status:'completed'});});
test('Auth failure is retryable and never reports completion',async()=>{const h=fixture({}, {failAuth:true});await reject(h.flow.execute('target','admin'),503);assert.equal(h.data.get('account_deletion_requests/target').status,'processing');assert.equal(h.authData.has('target'),true);h.opts.failAuth=false;assert.deepEqual(await h.flow.execute('target','admin'),{status:'awaiting_notice'});});
test('transaction failure does not delete Auth or profile',async()=>{const h=fixture({}, {failCommit:true});await assert.rejects(h.flow.execute('target','admin'));assert.equal(h.authData.has('target'),true);assert.equal(h.data.has('users/target'),true);});
test('changed email blocks destructive action',async()=>{const h=fixture();h.authData.set('target',{email:'new@example.test'});await reject(h.flow.execute('target','admin'),409);assert.equal(h.data.has('users/target'),true);});
test('external verified request can be entered, duplicates are idempotent',async()=>{const h=fixture();h.data.delete('account_deletion_requests/target');await reject(h.flow.registerExternal('target','admin','other@example.test'),409);await reject(h.flow.registerExternal('target','child','target@example.test'),403);assert.deepEqual(await h.flow.registerExternal('target','admin','target@example.test'),{status:'pending'});assert.equal(h.data.get('account_deletion_requests/target').source,'verified_external');assert.deepEqual(await h.flow.registerExternal('target','admin','target@example.test'),{status:'pending'});});
test('server rescan blocks notice if linked data reappears',async()=>{const h=fixture();await h.flow.execute('target','admin');h.data.set('audit_logs/new',{before:{email:'target@example.test'}});await reject(h.flow.confirmNotice('target','admin'),409);assert.equal(h.data.get('account_deletion_requests/target').status,'awaiting_notice');});
test('unknown nested data detects long uid in text and email',()=>{assert.equal(matches({x:['record abcdefghijklmnopqrst text']},{uid:'abcdefghijklmnopqrst',email:'',names:[]}),true);assert.equal(matches({x:'Name <TEST@EXAMPLE.TEST>'},{uid:'abc',email:'test@example.test',names:[]}),true);});
