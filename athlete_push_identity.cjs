'use strict';
const {isRoster,validatePair,ACCOUNT,REVERSE,ROSTER}=require('./athlete_identity.cjs');
const validId = v => typeof v==='string' && v.length>0 && v.length<=128 && !/[/\\\u0000-\u001f]/.test(v) && !['.','..'].includes(v);
const open = d => !d || ['pending','in_review','rejected'].includes(d.status);
// Read-only routing. A broken mapping never falls back to a legacy identity.
function makePushResolver({db,auth,approvedRole}) {
  const read=(tx,c,k)=>tx.get(db.collection(c).doc(k));
  async function byLogin(tx,uid) {
    if(!validId(uid)) return null;
    const [a,p,l]=await Promise.all([read(tx,ACCOUNT,uid),read(tx,'users',uid),read(tx,'account_deletion_requests',uid)]);
    if(!open(l.data())) return null;
    if(!a.exists) {
      const data=p.data();
      if(!p.exists || data?.recordType===ROSTER || !approvedRole(data)) return null;
      return {uid,athleteId:uid,data,linked:false};
    }
    const athleteId=a.data()?.athleteId;
    if(!validId(athleteId)||athleteId===uid||p.exists) return null;
    const [b,r,t]=await Promise.all([read(tx,REVERSE,athleteId),read(tx,'users',athleteId),read(tx,'account_deletion_requests',athleteId)]);
    if(t.exists||!isRoster(r.data())||!validatePair(a.data(),b.data(),uid,athleteId)) return null;
    return {uid,athleteId,data:r.data(),linked:true};
  }
  async function verified(result) {
    if(!result || !result.linked) return result;
    try {
      const u=await auth.getUser(result.uid);
      return u.uid===result.uid && !u.disabled && u.emailVerified===true ? result : null;
    } catch(e) {if(e.code==='auth/user-not-found') return null;throw e;}
  }
  async function forLogin(uid) {return verified(await db.runTransaction(tx=>byLogin(tx,uid)));}
  async function forRecipient(key) {
    if(!validId(key)) return null;
    const result=await db.runTransaction(async tx=>{
      const roster=await read(tx,'users',key);
      if(roster.data()?.recordType!==ROSTER) return byLogin(tx,key);
      if(!isRoster(roster.data())) return null;
      const reverse=await read(tx,REVERSE,key);
      const uid=reverse.data()?.uid;
      if(!validId(uid)||uid===key) return null;
      const resolved=await byLogin(tx,uid);
      return resolved?.linked && resolved.athleteId===key ? resolved : null;
    });
    return verified(result);
  }
  return {forLogin,forRecipient};
}
module.exports={makePushResolver};
