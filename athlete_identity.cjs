'use strict';
// Package 8B.1: internal contract only. NOT connected to HTTP routes or clients.
// Roster records remain users/{athleteId}; athlete login UIDs are independent.
const ACCOUNT = 'athlete_accounts';
const REVERSE = 'athlete_account_links';
const LOCK = 'account_deletion_requests';
const ROSTER = 'athlete_roster';
const fail = (status, message) => Object.assign(new Error(message), {httpStatus:status});
function id(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || /[/\\\u0000-\u001f]/.test(value) || ['.','..'].includes(value)) throw fail(400,'Invalid identity ID');
  return value;
}
function isRoster(data) {
  return data?.recordType === ROSTER && ['Αθλητής','Αθλήτρια','athlete'].includes(data.role) && data.normalizedRole === 'athlete' && data.status === 'active';
}
function isPending(data) {
  return data?.status === 'pending' && data.role === 'pending' && data.normalizedRole === 'pending' && data.requestedRole === 'Αθλητής';
}
const sameEmail = (a,b) => typeof a === 'string' && typeof b === 'string' && a.trim().length > 0 && a.trim().toLowerCase() === b.trim().toLowerCase();
const locked = data => ['processing','awaiting_notice','completed'].includes(data?.status);
function refs(db,uid,athleteId) {
  return {account:db.collection(ACCOUNT).doc(id(uid)),reverse:db.collection(REVERSE).doc(id(athleteId)),roster:db.collection('users').doc(athleteId),pending:db.collection('users').doc(uid),request:db.collection(LOCK).doc(uid),rosterRequest:db.collection(LOCK).doc(athleteId)};
}
function validatePair(account,reverse,uid,athleteId) {
  return account?.status === 'active' && account.athleteId === athleteId && reverse?.uid === uid;
}
// Approval metadata lives with the revocable login, not the permanent member.
// Missing legacy request timestamps remain unknown; never substitute approval time.
function approvalMetadata(pending, actorUid, mode) {
  const created = pending?.createdAt;
  let requestedAt = null;
  try { if (typeof created?.toDate === 'function' && Number.isFinite(created.toDate().getTime())) requestedAt = created; } catch (_) {}
  return {requestedAt, approvedByUid:actorUid, approvalMode:mode};
}
// All reads precede writes. Actor verification must read the authoritative
// staff profile inside this transaction. No public caller may supply it.
function makeIdentityService({db,auth,assertActor,serverTimestamp}) {
  async function bindExisting({uid,athleteId,actorUid}) {
    id(uid);id(athleteId);id(actorUid);
    if(uid === athleteId || uid === actorUid || athleteId === actorUid) throw fail(400,'IDs must be independent');
    // Authorize before examining Authentication. Recheck within write transaction.
    await db.runTransaction(tx=>assertActor(tx,actorUid));
    let login;
    try { login=await auth.getUser(uid); }
    catch(e){if(e.code==='auth/user-not-found') throw fail(409,'Login is missing');throw e;}
    if(login.uid!==uid || login.disabled || login.emailVerified!==true || !sameEmail(login.email,login.email)) throw fail(409,'Verified login required');
    try { await auth.getUser(athleteId); throw fail(409,'Roster ID is already a login UID'); }
    catch(e){if(e.code!=='auth/user-not-found') throw e;}
    return db.runTransaction(async tx=>{
      await assertActor(tx,actorUid);
      const r=refs(db,uid,athleteId);
      const [a,b,c,p,d,e]=await Promise.all(Object.values(r).map(x=>tx.get(x)));
      // Even pending deletion requests prevent a new association.
      if(d.exists || e.exists || !isRoster(c.data())) throw fail(409,'Roster or deletion state prevents binding');
      if(a.exists || b.exists) {
        if(a.exists && b.exists && !p.exists && validatePair(a.data(),b.data(),uid,athleteId)) return {status:'already_bound',athleteId};
        throw fail(409,'Conflicting existing association');
      }
      if(!p.exists || !isPending(p.data()) || !sameEmail(p.data().email,login.email)) throw fail(409,'Pending athlete request does not match verified login');
      // No automatic matching or copying of contact data from an account.
      tx.set(r.account,{athleteId,status:'active',linkedAt:serverTimestamp(),...approvalMetadata(p.data(),actorUid,'existing')});
      tx.set(r.reverse,{uid});
      tx.delete(r.pending);
      return {status:'bound',athleteId};
    });
  }
  async function resolve(uid) {
    id(uid);
    return db.runTransaction(async tx=>{
      const a=await tx.get(db.collection(ACCOUNT).doc(uid));
      if(!a.exists) return null;
      const athleteId=id(a.data().athleteId);
      if(uid===athleteId) throw fail(409,'Invalid association');
      const r=refs(db,uid,athleteId);
      const [b,c,p,d,e]=await Promise.all([r.reverse,r.roster,r.pending,r.request,r.rosterRequest].map(x=>tx.get(x)));
      if(p.exists || locked(d.data()) || e.exists || !isRoster(c.data()) || !validatePair(a.data(),b.data(),uid,athleteId)) throw fail(409,'Association is not usable');
      return {athleteId};
    });
  }
  return {bindExisting,resolve};
}
module.exports={makeIdentityService,isRoster,validatePair,ACCOUNT,REVERSE,ROSTER,approvalMetadata};
