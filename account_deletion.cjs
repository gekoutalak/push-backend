'use strict';
// Shared guard for account requests and direct administrator deletion.
// An independent athlete login may be detached. Roster and historical records
// remain protected; any unexpected reference requires manual review.
const REQUESTS = 'account_deletion_requests';
const LIMIT = 1500;
const COLLECTIONS = ['users','attendance','payments','income','attendance_sessions','trainings',
  'matches','match_availability_requests','notifications','notificationsToSend',
  'push_notifications_history','audit_logs','training_templates','sponsors'];
const LINK_KEYS = ['parentIds','children','linkedAthletes'];
const locked = new Set(['processing','awaiting_notice','completed']);
const error = (httpStatus,message) => Object.assign(new Error(message), {httpStatus});
const norm = v => typeof v === 'string' ? v.trim().toLowerCase() : '';
function identifiers(uid, profile, email) {
  const names = [profile.fullName, `${profile.firstName || ''} ${profile.lastName || ''}`].map(norm).filter(Boolean);
  return {uid, email: norm(email), names};
}
function matches(value, ids, depth = 0) {
  if (depth > 30) return true; // unusual nested data: fail closed
  if (typeof value === 'string') {
    const v = norm(value);
    return value === ids.uid || value === `athlete_${ids.uid}` || value === `parent_${ids.uid}` ||
      value.endsWith(`_${ids.uid}`) || (ids.uid.length >= 20 && value.includes(ids.uid)) || (ids.email && v.includes(ids.email)) || ids.names.includes(v);
  }
  if (Array.isArray(value)) return value.some(item => matches(item, ids, depth+1));
  if (value && typeof value === 'object') {
    if (typeof value.path === 'string' && typeof value.id === 'string') return value.id === ids.uid;
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
    return Object.entries(value).some(([k,v]) => k === ids.uid || matches(v, ids, depth+1));
  }
  return false;
}
function parentLinkPlan(data, uid) {
  const rest = {...data}; const update = {};
  for (const key of LINK_KEYS) {
    if (Array.isArray(data[key]) && data[key].includes(uid)) {
      update[key] = data[key].filter(id => id !== uid);
      rest[key] = update[key];
    }
  }
  return {rest, update};
}
// Read both mapping collections transactionally, including orphan/conflicting
// mappings. Never infer a member from a name or from a client-supplied ID.
async function mappingPlan(tx, db, uid, allowDetach, profileExists) {
  const [accounts, reverse] = await Promise.all(['athlete_accounts','athlete_account_links'].map(name=>tx.get(db.collection(name).limit(LIMIT+1))));
  if (accounts.docs.length > LIMIT || reverse.docs.length > LIMIT) throw error(409,'Υπέρβαση ορίου συνδέσεων. Απαιτείται χειροκίνητος έλεγχος.');
  const a = accounts.docs.find(doc=>doc.id===uid);
  const ids = {uid,email:'',names:[]};
  const referenced = [...accounts.docs,...reverse.docs].filter(doc=>doc.id===uid || matches(doc.data(),ids));
  if (!a) return {detach:[],blocked:referenced.length>0};
  const member = a.data().athleteId;
  if (!allowDetach || profileExists || typeof member!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(member) || member===uid) return {detach:[],blocked:true};
  const b = reverse.docs.find(doc=>doc.id===member);
  const roster = await tx.get(db.collection('users').doc(member));
  const d = roster.data() || {};
  if (!b || b.data().uid!==uid || Object.keys(b.data()).some(k=>k!=='uid') || a.data().status!=='active' ||
      !roster.exists || d.recordType!=='athlete_roster' || d.normalizedRole!=='athlete' || !['athlete','Αθλητής','Αθλήτρια'].includes(d.role) ||
      accounts.docs.some(doc=>doc.id!==uid && doc.data().athleteId===member) ||
      referenced.some(doc=>doc.ref.path!==a.ref.path && doc.ref.path!==b.ref.path)) return {detach:[],blocked:true};
  return {detach:[a.ref,b.ref],blocked:false};
}
async function scan(tx, db, uid, profile, email, {allowDetach=false,profileExists=false}={}) {
  const ids = identifiers(uid, profile, email);
  const blocks = {}, links = [];
  const mapping = await mappingPlan(tx,db,uid,allowDetach,profileExists);
  if (mapping.blocked) blocks.athlete_identity = 1;
  // An athlete profile is also the club roster, even without historical rows.
  if (['Αθλητής','Αθλήτρια','athlete'].includes(profile.role) || profile.normalizedRole === 'athlete') blocks.athlete_roster = 1;
  const queries = COLLECTIONS.map(name => [name, db.collection(name)]);
  queries.push(['responses',db.collectionGroup('responses')],['private',db.collectionGroup('private')]);
  for (const [name, query] of queries) {
    const snapshot = await tx.get(query.limit(LIMIT+1));
    if (snapshot.docs.length > LIMIT) throw error(409, `Απαιτείται χειροκίνητος έλεγχος: υπέρβαση ορίου ${name}.`);
    for (const doc of snapshot.docs) {
      if (name === 'users' && doc.id === uid) continue;
      let data = doc.data();
      if (name === 'users') {
        const plan = parentLinkPlan(data,uid);
        data = plan.rest;
        if (Object.keys(plan.update).length) links.push({ref:doc.ref, update:plan.update});
      }
      if (doc.id === uid || doc.id.endsWith(`_${uid}`) || matches(data,ids)) blocks[name] = (blocks[name] || 0)+1;
    }
  }
  if (links.length > 440) throw error(409,'Πάρα πολλές συνδέσεις. Απαιτείται χειροκίνητος έλεγχος.');
  if (mapping.detach.length && links.length) blocks.athlete_identity = 1;
  return {blocks, links, detach:mapping.detach};
}
function checkTarget(uid, actorUid) {
  if (typeof uid !== 'string' || !uid || uid.length > 128 || /[/\u0000-\u001f]/.test(uid) || uid === '.' || uid === '..' || uid === actorUid) {
    throw error(400,'Μη έγκυρος χρήστης ή δικό σας αίτημα.');
  }
}
async function authRecord(auth,uid) {
  try { return await auth.getUser(uid); }
  catch (e) { if(e.code === 'auth/user-not-found') return null; throw e; }
}
function makeWorkflow({db, auth, assertActor, serverTimestamp}) {
  const ref = uid => db.collection(REQUESTS).doc(uid);
  const profileRef = uid => db.collection('users').doc(uid);
  async function getRequest(tx, uid, actorUid) {
    await assertActor(tx,actorUid);
    const request = await tx.get(ref(uid));
    if (!request.exists) throw error(404,'Το αίτημα δεν βρέθηκε.');
    return request.data();
  }
  async function inspect(uid,actorUid) {
    checkTarget(uid,actorUid);
    return db.runTransaction(async tx => {
      const request = await getRequest(tx,uid,actorUid);
      if (locked.has(request.status)) return {status:request.status, blocks:{}, parentLinks:0};
      if(request.status !== 'in_review') throw error(409,'Ξεκινήστε πρώτα την εξέταση.');
      const profile = await tx.get(profileRef(uid));
      const plan = await scan(tx,db,uid,profile.data() || {},request.email,{allowDetach:true,profileExists:profile.exists});
      return {status:request.status, blocks:plan.blocks,parentLinks:plan.links.length};
    });
  }
  async function execute(uid,actorUid) {
    checkTarget(uid,actorUid);
    // Authorize before any Auth inspection. Never accept an email or role from the client.
    const state = await db.runTransaction(tx=>getRequest(tx,uid,actorUid));
    if (state.status === 'awaiting_notice' || state.status === 'completed') return {status:state.status};
    if (!['in_review','processing'].includes(state.status)) throw error(409,'Ξεκινήστε πρώτα την εξέταση.');
    const existingAuth = await authRecord(auth,uid);
    if (existingAuth && norm(existingAuth.email) !== norm(state.email)) {
      throw error(409,'Το email του λογαριασμού άλλαξε. Απαιτείται επιβεβαίωση ταυτότητας.');
    }
    const prepared = await db.runTransaction(async tx => {
      const request = await getRequest(tx,uid,actorUid);
      if (request.status === 'awaiting_notice' || request.status === 'completed') return request.status;
      if (request.status === 'processing') return 'processing';
      if(request.status !== 'in_review' || request.email !== state.email) throw error(409,'Το αίτημα άλλαξε.');
      const profile = await tx.get(profileRef(uid));
      const plan = await scan(tx,db,uid,profile.data() || {},request.email,{allowDetach:true,profileExists:profile.exists});
      if (Object.keys(plan.blocks).length) throw error(409,'Υπάρχουν συνδεδεμένα δεδομένα. Δεν έγινε διαγραφή. Απαιτείται ειδικός χειρισμός.');
      for (const link of plan.links) tx.update(link.ref,link.update);
      for (const mapping of plan.detach) tx.delete(mapping);
      tx.delete(profileRef(uid));
      tx.delete(db.collection('deviceTokens').doc(uid));
      tx.delete(db.collection('user_presence').doc(uid));
      tx.update(ref(uid),{status:'processing',processingAt:serverTimestamp(),
        checkNames:identifiers(uid,profile.data() || {},request.email).names});
      return 'processing';
    });
    if (prepared !== 'processing') return {status:prepared};
    return finish(uid,actorUid);
  }
  // Direct admin removal is not a user request. A pending user request must
  // follow its own review/notice workflow; never overwrite it.
  async function deleteDirect(uid,actorUid) {
    checkTarget(uid,actorUid);
    await db.runTransaction(tx=>assertActor(tx,actorUid));
    const existingAuth = await authRecord(auth,uid);
    const prepared = await db.runTransaction(async tx=>{
      await assertActor(tx,actorUid);
      const existing = await tx.get(ref(uid));
      if (existing.exists) {
        const state = existing.data();
        if (state.source !== 'admin_direct' || !['processing','completed'].includes(state.status))
          throw error(409,'Υπάρχει αίτημα διαγραφής. Χρησιμοποιήστε την αντίστοιχη διαδικασία.');
        if (state.status === 'completed') {
          const records = await Promise.all([profileRef(uid),db.collection('deviceTokens').doc(uid),db.collection('user_presence').doc(uid)].map(r=>tx.get(r)));
          if (existingAuth || records.some(r=>r.exists) || (await mappingPlan(tx,db,uid,false,false)).blocked) throw error(409,'Βρέθηκαν ξανά στοιχεία λογαριασμού. Απαιτείται έλεγχος.');
        }
        return state.status;
      }
      const profile = await tx.get(profileRef(uid));
      const tokens = db.collection('deviceTokens').doc(uid);
      const presence = db.collection('user_presence').doc(uid);
      const disposable = await Promise.all([tokens,presence,db.collection('athlete_accounts').doc(uid)].map(r=>tx.get(r)));
      if (!profile.exists && !existingAuth && !disposable.some(r=>r.exists)) throw error(404,'Ο λογαριασμός δεν βρέθηκε.');
      const data = profile.data() || {};
      const email = existingAuth ? (existingAuth.email || '') : (typeof data.email === 'string' ? data.email : '');
      const plan = await scan(tx,db,uid,data,email,{allowDetach:true,profileExists:profile.exists});
      if (Object.keys(plan.blocks).length) throw error(409,'Υπάρχουν συνδεδεμένα δεδομένα ή μητρώο αθλητή. Δεν έγινε διαγραφή.');
      for (const link of plan.links) tx.update(link.ref,link.update);
      for (const mapping of plan.detach) tx.delete(mapping);
      tx.delete(profileRef(uid));
      tx.delete(tokens);
      tx.delete(presence);
      tx.set(ref(uid),{status:'processing',source:'admin_direct',email,createdAt:serverTimestamp(),
        processingAt:serverTimestamp(),recordedBy:actorUid,checkNames:identifiers(uid,data,email).names});
      return 'processing';
    });
    if (prepared !== 'processing') return {status:prepared};
    return finish(uid,actorUid);
  }
  async function finish(uid,actorUid) {
    // Reauthorize and recheck before retrying an Auth deletion. The rules
    // must already enforce the processing tombstone against stale clients.
    const state = await db.runTransaction(async tx=>{
      const request = await getRequest(tx,uid,actorUid);
      if (['awaiting_notice','completed'].includes(request.status)) return request;
      if (request.status !== 'processing') throw error(409,'Μη αναμενόμενη κατάσταση.');
      const records = await Promise.all([profileRef(uid),db.collection('deviceTokens').doc(uid),db.collection('user_presence').doc(uid)].map(r=>tx.get(r)));
      if (records.some(r=>r.exists)) throw error(409,'Βρέθηκαν ξανά στοιχεία λογαριασμού. Απαιτείται έλεγχος.');
      const plan = await scan(tx,db,uid,{fullName:request.checkNames?.[0],firstName:request.checkNames?.[1]},request.email);
      if (Object.keys(plan.blocks).length || plan.links.length) throw error(409,'Βρέθηκαν νέες συνδέσεις. Απαιτείται έλεγχος.');
      return request;
    });
    if (state.status !== 'processing') return {status:state.status};
    const currentAuth = await authRecord(auth,uid);
    if (currentAuth && norm(currentAuth.email) !== norm(state.email)) throw error(409,'Το email του λογαριασμού άλλαξε. Απαιτείται έλεγχος.');
    try { await auth.deleteUser(uid); }
    catch (e) { if (e.code !== 'auth/user-not-found') throw error(503,'Το προφίλ αφαιρέθηκε, η διαγραφή σύνδεσης εκκρεμεί. Επαναλάβετε με το ίδιο αίτημα.'); }
    if (await authRecord(auth,uid)) throw error(503,'Η διαγραφή σύνδεσης δεν επιβεβαιώθηκε.');
    return db.runTransaction(async tx => {
      const request = await getRequest(tx,uid,actorUid);
      if (['awaiting_notice','completed'].includes(request.status)) return {status:request.status};
      if (request.status !== 'processing') throw error(409,'Μη αναμενόμενη κατάσταση.');
      const records = await Promise.all([profileRef(uid),db.collection('deviceTokens').doc(uid),db.collection('user_presence').doc(uid)].map(r=>tx.get(r)));
      if (records.some(r=>r.exists)) throw error(409,'Βρέθηκαν ξανά στοιχεία λογαριασμού. Απαιτείται έλεγχος.');
      // Rescan by UID/email before marking the Auth step confirmed.
      const plan = await scan(tx,db,uid,{fullName:request.checkNames?.[0],
        firstName:request.checkNames?.[1]},request.email);
      if (Object.keys(plan.blocks).length || plan.links.length) throw error(409,'Βρέθηκαν νέες συνδέσεις. Απαιτείται έλεγχος.');
      if (request.source === 'admin_direct') {
        tx.set(ref(uid),{status:'completed',source:'admin_direct',createdAt:request.createdAt,
          completedAt:serverTimestamp(),completedBy:actorUid});
        return {status:'completed'};
      }
      tx.update(ref(uid),{status:'awaiting_notice',deletedAt:serverTimestamp()});
      return {status:'awaiting_notice'};
    });
  }
  async function confirmNotice(uid,actorUid) {
    checkTarget(uid,actorUid);
    const state = await db.runTransaction(tx=>getRequest(tx,uid,actorUid));
    if(state.status === 'completed') return {status:'completed'};
    if(state.status !== 'awaiting_notice') throw error(409,'Δεν έχει επιβεβαιωθεί η διαγραφή.');
    if(await authRecord(auth,uid)) throw error(409,'Ο λογαριασμός εξακολουθεί να υπάρχει.');
    return db.runTransaction(async tx => {
      const request = await getRequest(tx,uid,actorUid);
      if(request.status === 'completed') return {status:'completed'};
      if(request.status !== 'awaiting_notice') throw error(409,'Δεν έχει επιβεβαιωθεί η διαγραφή.');
      const records = await Promise.all([profileRef(uid),db.collection('deviceTokens').doc(uid),db.collection('user_presence').doc(uid)].map(r=>tx.get(r)));
      if (records.some(r=>r.exists)) throw error(409,'Βρέθηκαν ξανά στοιχεία λογαριασμού. Απαιτείται έλεγχος.');
      const plan = await scan(tx,db,uid,{fullName:request.checkNames?.[0],firstName:request.checkNames?.[1]},request.email);
      if (Object.keys(plan.blocks).length || plan.links.length) throw error(409,'Βρέθηκαν νέες συνδέσεις. Απαιτείται έλεγχος.');
      // Minimize the request, keep a UID tombstone to prevent recreation with stale tokens.
      tx.set(ref(uid),{status:'completed',createdAt:request.createdAt,completedAt:serverTimestamp(),completedBy:actorUid});
      return {status:'completed'};
    });
  }
  async function registerExternal(uid, actorUid, email) {
    checkTarget(uid,actorUid);
    if(typeof email !== 'string' || !email.trim() || email.length > 320) throw error(400,'Μη έγκυρο email.');
    await db.runTransaction(tx=>assertActor(tx,actorUid));
    const user = await authRecord(auth,uid);
    if(!user || norm(user.email) !== norm(email)) throw error(409,'Δεν επιβεβαιώθηκε αντιστοίχιση λογαριασμού και email.');
    return db.runTransaction(async tx=>{
      await assertActor(tx,actorUid);
      const existing = await tx.get(ref(uid));
      if(existing.exists) return {status:existing.data().status};
      tx.set(ref(uid),{status:'pending',email:user.email,createdAt:serverTimestamp(),source:'verified_external',recordedBy:actorUid});
      return {status:'pending'};
    });
  }
  return {inspect,execute,deleteDirect,confirmNotice,registerExternal};
}
module.exports = {makeWorkflow, matches, parentLinkPlan};
