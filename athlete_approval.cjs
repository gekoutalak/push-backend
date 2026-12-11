'use strict';
// 8B.2a internal approval contract. No route or client integration yet.
const {randomUUID}=require('node:crypto');
const {makeIdentityService,isRoster,validatePair,ACCOUNT,REVERSE,ROSTER,approvalMetadata}=require('./athlete_identity.cjs');
const fail=(httpStatus,message)=>Object.assign(new Error(message),{httpStatus});
const LIMIT=1500;
const id=v=>{if(typeof v!=='string'||!v||v.length>128||/[/\\\u0000-\u001f]/.test(v)||['.','..'].includes(v))throw fail(400,'Invalid identity ID');return v;};
const email=v=>typeof v==='string'?v.trim().toLowerCase():'';
const name=v=>typeof v==='string'?v.normalize('NFD').replace(/\p{M}/gu,'').trim().replace(/\s+/g,' ').toUpperCase():'';
const role=d=>['Αθλητής','Αθλήτρια','athlete'].includes(d?.role)||d?.normalizedRole==='athlete';
const formatter=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Athens',year:'numeric',month:'2-digit',day:'2-digit'});
function dateParts(date){if(!(date instanceof Date)||!Number.isFinite(date.getTime()))return null;const p=Object.fromEntries(formatter.formatToParts(date).map(x=>[x.type,x.value]));return {year:Number(p.year),month:Number(p.month),day:Number(p.day)};}
function birthParts(value){try{return dateParts(value?.toDate());}catch{return null;}}
function ageOn(b,asOf){return asOf.year-b.year-(asOf.month<b.month||(asOf.month===b.month&&asOf.day<b.day)?1:0);}
function category(age){return age<=12?'Ακαδημίες':age<=15?'Κ15':age<=16?'Κ16':age<=18?'Κ18':age<=20?'Κ20':'ΓΥΝΑΙΚΩΝ';}
function validText(value,max,required=false){if(typeof value!=='string'||value.trim().length>max||(required&&!value.trim())||/[\u0000-\u001f]/.test(value))throw fail(409,'Invalid pending registration data');return value.trim();}
function buildRoster(p,asOf,serverTimestamp){
  const b=birthParts(p.birthDate), now=dateParts(asOf);
  if(!b||!now)throw fail(409,'Valid birth date required');
  const age=ageOn(b,now);
  if(age<0||age>100)throw fail(409,'Invalid age');
  const mainCategory=category(age);
  return {recordType:ROSTER,role:'Αθλητής',normalizedRole:'athlete',status:'active',
    firstName:validText(p.firstName,120,true),lastName:validText(p.lastName,120,true),fatherName:validText(p.fatherName,120,true),birthDate:p.birthDate,
    // Preserve the registration contact phone for the member record, not the login email.
    phone:validText(p.phone??'',40),mainCategory,categories:[mainCategory],parentIds:[],isCloned:false,createdAt:serverTimestamp()};
}
function sameCandidate(a,b){
  if(!role(a)||name(a.firstName)!==name(b.firstName)||name(a.lastName)!==name(b.lastName))return false;
  const x=birthParts(a.birthDate),y=birthParts(b.birthDate);
  return !x||!y||(x.year===y.year&&x.month===y.month&&x.day===y.day);
}
function makeApprovalService({db,auth,assertActor,serverTimestamp,now=()=>new Date(),newId=()=>`athlete_${randomUUID()}`}){
  const identity=makeIdentityService({db,auth,assertActor,serverTimestamp});
  const doc=(collection,key)=>db.collection(collection).doc(key);
  async function approveNew({uid,actorUid}){
    id(uid);id(actorUid);if(uid===actorUid)throw fail(400,'Self approval denied');
    await db.runTransaction(tx=>assertActor(tx,actorUid));
    let login;try{login=await auth.getUser(uid);}catch(e){if(e.code==='auth/user-not-found')throw fail(409,'Login is missing');throw e;}
    if(login.uid!==uid||login.disabled||login.emailVerified!==true||!email(login.email))throw fail(409,'Verified login required');
    const athleteId=id(newId());if(athleteId===uid||athleteId===actorUid)throw fail(409,'Independent roster ID required');
    try{await auth.getUser(athleteId);throw fail(409,'Roster ID collision');}catch(e){if(e.code!=='auth/user-not-found')throw e;}
    const asOf=now();
    return db.runTransaction(async tx=>{
      await assertActor(tx,actorUid);
      const aRef=doc(ACCOUNT,uid),pRef=doc('users',uid),lRef=doc('account_deletion_requests',uid);
      const [a,p,l,reverseLogin]=await Promise.all([aRef,pRef,lRef,doc(REVERSE,uid)].map(r=>tx.get(r)));
      if(reverseLogin.exists)throw fail(409,'Login ID is already a roster ID');
      if(l.exists)throw fail(409,'Deletion request prevents approval');
      if(a.exists){
        const existing=id(a.data().athleteId);
        if(existing===uid||existing===actorUid||p.exists)throw fail(409,'Conflicting existing association');
        const [r,b,d]=await Promise.all([doc('users',existing),doc(REVERSE,existing),doc('account_deletion_requests',existing)].map(ref=>tx.get(ref)));
        if(!isRoster(r.data())||d.exists||!validatePair(a.data(),b.data(),uid,existing))throw fail(409,'Conflicting existing association');
        return {status:'already_bound',athleteId:existing};
      }
      if(!p.exists)throw fail(409,'Pending registration required');
      const data=p.data();
      if(data.role!=='pending'||data.normalizedRole!=='pending'||data.status!=='pending'||data.requestedRole!=='Αθλητής'||email(data.email)!==email(login.email))throw fail(409,'Pending athlete request does not match verified login');
      const roster=buildRoster(data,asOf,serverTimestamp);
      const rRef=doc('users',athleteId),bRef=doc(REVERSE,athleteId);
      const [r,b,d,otherAccount,users]=await Promise.all([tx.get(rRef),tx.get(bRef),tx.get(doc('account_deletion_requests',athleteId)),tx.get(doc(ACCOUNT,athleteId)),tx.get(db.collection('users').limit(LIMIT+1))]);
      if(r.exists||b.exists||d.exists||otherAccount.exists)throw fail(409,'Roster ID collision');
      if(users.docs.length>LIMIT)throw fail(409,'Manual review required: roster scan limit');
      if(users.docs.some(s=>s.id!==uid&&sameCandidate(s.data(),roster)))throw fail(409,'Possible existing athlete; select an existing roster after identity review');
      tx.set(rRef,{...roster,approvedAt:serverTimestamp(),approvedByUid:actorUid});tx.set(aRef,{athleteId,status:'active',linkedAt:serverTimestamp(),...approvalMetadata(data,actorUid,'new')});tx.set(bRef,{uid});tx.delete(pRef);
      return {status:'created',athleteId};
    });
  }
  return {approveNew,approveExisting:identity.bindExisting};
}
module.exports={makeApprovalService,buildRoster,sameCandidate};
