'use strict';
const {makeApprovalService}=require('./athlete_approval.cjs');
const {handleAthleteApproval}=require('./athlete_approval_route.cjs');
const {staffRole,assertStaffActor,makeAcademyService}=require('./athlete_academy_roster.cjs');
const PROJECT='apsionikoskarlovasiou-fecff';
const ORIGINS=new Set([`https://${PROJECT}.web.app`,`https://${PROJECT}.firebaseapp.com`]);
// No environment setting can activate a hard-disabled release.
function makeProductionHandler({enabled,projectId,db,auth,Timestamp,serverTimestamp,env=process.env}){
  return async function handler(kind,req,res){
    const reply=(status)=>res.status(status).json({success:false});
    if(enabled!==true||projectId!==PROJECT||env.FIRESTORE_EMULATOR_HOST||env.FIREBASE_AUTH_EMULATOR_HOST)return reply(503);
    if(!['approval','academy'].includes(kind))return reply(404);
    if(req.headers.origin!==undefined&&!ORIGINS.has(req.headers.origin))return reply(403);
    const header=req.headers.authorization;
    if(typeof header!=='string'||!/^Bearer [A-Za-z0-9_.-]{1,16384}$/.test(header))return reply(401);
    let decoded;
    try{decoded=await auth.verifyIdToken(header.slice(7),true);}catch{return reply(401);}
    if(typeof decoded.uid!=='string'||! /^[A-Za-z0-9_-]{1,128}$/.test(decoded.uid)||decoded.email_verified!==true||decoded.firebase?.sign_in_provider==='anonymous')return reply(403);
    const allowed=kind==='approval'?['admin','eforos']:['admin','eforos','coach'];
    try{
      const actor=await db.runTransaction(async tx=>{
        await assertStaffActor(db,tx,decoded.uid,allowed);
        const snap=await tx.get(db.collection('users').doc(decoded.uid));
        return {uid:decoded.uid,role:staffRole(snap.data())};
      });
      if(kind==='approval'){
        const service=makeApprovalService({db,auth,assertActor:(tx,uid)=>assertStaffActor(db,tx,uid,allowed),serverTimestamp});
        return await handleAthleteApproval({body:req.body,authUser:actor},res,{enabled:true,projectId,service});
      }
      const manual=makeAcademyService({db,auth,Timestamp,serverTimestamp});
      const result=await manual(req.body,actor.uid);
      return res.status(200).json({success:true,...result});
    }catch(e){return reply([400,403,409,503].includes(e?.httpStatus)?e.httpStatus:500);}
  };
}
module.exports={makeProductionHandler};
