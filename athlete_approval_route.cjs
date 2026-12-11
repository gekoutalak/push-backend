'use strict';
// Staged contract. The production integration passes enabled:false until all
// identity-aware access rules and client flows are ready.
const validId = v => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[/\\\u0000-\u001f]/.test(v) && !['.','..'].includes(v);
async function handleAthleteApproval(req,res,{enabled,projectId,service}) {
  const reply=(status,error)=>res.status(status).json({success:false,error});
  if(enabled!==true || projectId!=='apsionikoskarlovasiou-fecff') return reply(503,'Η νέα έγκριση δεν είναι ακόμη ενεργή.');
  const actor=req.authUser;
  if(!actor || !['admin','eforos'].includes(actor.role) || !validId(actor.uid)) return reply(403,'Δεν επιτρέπεται η έγκριση.');
  const b=req.body;
  if(!b || typeof b!=='object' || Array.isArray(b) || !validId(b.uid) || b.uid===actor.uid || !['new','existing'].includes(b.mode) ||
    Object.keys(b).some(k=>!['uid','mode','athleteId'].includes(k)) ||
    (b.mode==='new' && Object.hasOwn(b,'athleteId')) || (b.mode==='existing' && (!validId(b.athleteId) || b.athleteId===b.uid || b.athleteId===actor.uid))) return reply(400,'Μη έγκυρη επιλογή.');
  try {
    const result=b.mode==='new'?await service.approveNew({uid:b.uid,actorUid:actor.uid}):await service.approveExisting({uid:b.uid,athleteId:b.athleteId,actorUid:actor.uid});
    if(!['created','bound','already_bound'].includes(result?.status)||!validId(result.athleteId)) return reply(500,'Η έγκριση δεν επιβεβαιώθηκε.');
    return res.status(200).json({success:true,status:result.status,athleteId:result.athleteId});
  } catch(e) {
    const status=[400,403,409,503].includes(e?.httpStatus)?e.httpStatus:500;
    return reply(status,status===409?'Η έγκριση δεν επιτρέπεται: ελέγξτε την ταυτότητα, το email, τυχόν υπάρχουσα καρτέλα ή αίτημα διαγραφής.':status===403?'Δεν επιτρέπεται η έγκριση.':'Η έγκριση δεν επιβεβαιώθηκε.');
  }
}
module.exports={handleAthleteApproval};
