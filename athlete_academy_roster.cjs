'use strict';
// Shared roster creation for local demo and staged production.
const {randomUUID}=require('node:crypto');
const {sameCandidate}=require('./athlete_approval.cjs');
const fail=(httpStatus)=>Object.assign(Error('Rejected'),{httpStatus});
const roles={admin:['admin','Διαχειριστής'],eforos:['eforos','Έφορος'],coach:['coach','Προπονητής']};
function staffRole(data){
  if(!data || data.status!=='active' || data.recordType==='athlete_roster') return '';
  return Object.keys(roles).find(r=>data.normalizedRole===r&&roles[r].includes(data.role))||'';
}
function validateManual(body,now=new Date()){
  if(!body || typeof body!=='object' || Array.isArray(body) ||
    Object.keys(body).some(k=>!['firstName','lastName','birthDate','parentPhone'].includes(k)))throw fail(400);
  function string(v,max,required){if(typeof v!=='string'||v.trim().length>max||(required&&!v.trim())||/[\u0000-\u001f]/.test(v))throw fail(400);return v.trim();}
  const date=string(body.birthDate,10,true);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw fail(400);
  const birth=new Date(date+'T12:00:00Z');
  if(!Number.isFinite(birth.getTime()) || birth.toISOString().slice(0,10)!==date || birth.getUTCFullYear()<1900)throw fail(400);
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Athens',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  if(date>today)throw fail(400);
  return {firstName:string(body.firstName,120,true),lastName:string(body.lastName,120,true),parentPhone:string(body.parentPhone,40,false),birth};
}
async function assertStaffActor(db,tx,uid,allowed){
    const user=await tx.get(db.collection('users').doc(uid));
    const [account,reverse,lock]=await Promise.all([tx.get(db.collection('athlete_accounts').doc(uid)),tx.get(db.collection('athlete_account_links').doc(uid)),tx.get(db.collection('account_deletion_requests').doc(uid))]);
    const role=staffRole(user.data());
    if(!allowed.includes(role)||account.exists||reverse.exists||(lock.exists&&!['pending','in_review','rejected'].includes(lock.data()?.status)))throw fail(403);
  }

function makeAcademyService({db,auth,Timestamp,serverTimestamp,newId=()=>`athlete_${randomUUID()}`}){
  return async function manual(body,uid){
    const data=validateManual(body);
    await db.runTransaction(tx=>assertStaffActor(db,tx,uid,['admin','eforos','coach']));
    const athleteId=newId();
    if(typeof athleteId!=='string'||!/^athlete_[A-Za-z0-9_-]{1,110}$/.test(athleteId)||athleteId===uid)throw fail(409);
    try{await auth.getUser(athleteId);throw fail(409);}catch(e){if(e.code!=='auth/user-not-found')throw e;}
    return db.runTransaction(async tx=>{
      await assertStaffActor(db,tx,uid,['admin','eforos','coach']);
      const ref=db.collection('users').doc(athleteId);
      const [existing,account,reverse,lock,users]=await Promise.all([tx.get(ref),tx.get(db.collection('athlete_accounts').doc(athleteId)),tx.get(db.collection('athlete_account_links').doc(athleteId)),tx.get(db.collection('account_deletion_requests').doc(athleteId)),tx.get(db.collection('users').limit(1501))]);
      const roster={recordType:'athlete_roster',role:'Αθλητής',normalizedRole:'athlete',status:'active',firstName:data.firstName,lastName:data.lastName,parentPhone:data.parentPhone,birthDate:Timestamp.fromDate(data.birth),mainCategory:'Ακαδημίες',categories:['Ακαδημίες'],parentIds:[],isCloned:false,createdAt:serverTimestamp(),createdByUid:uid};
      if(existing.exists||account.exists||reverse.exists||lock.exists||users.docs.length>1500||users.docs.some(s=>sameCandidate(s.data(),roster)))throw fail(409);
      tx.set(ref,roster);return {status:'created',athleteId};
    });
  }
}
module.exports={staffRole,validateManual,assertStaffActor,makeAcademyService};
