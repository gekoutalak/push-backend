'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {handleAthleteApproval}=require('../athlete_approval_route.cjs');
async function run(body,opts={}){
 const calls=[];let code,value;
 const service={approveNew:async args=>{calls.push(['new',args]);if(opts.fail)throw opts.fail;return {status:'created',athleteId:'member'};},approveExisting:async args=>{calls.push(['existing',args]);return {status:'bound',athleteId:args.athleteId};}};
 const res={status(n){code=n;return this;},json(v){value=v;return this;}};
 await handleAthleteApproval({body,authUser:opts.actor??{uid:'admin',role:'admin'}},res,{enabled:opts.enabled??true,projectId:opts.project??'apsionikoskarlovasiou-fecff',service});
 return {code,value,calls};
}
test('staged endpoint and wrong project do not call approval',async()=>{for(const opts of [{enabled:false},{project:'other'}]){const r=await run({uid:'login',mode:'new'},opts);assert.equal(r.code,503);assert.deepEqual(r.calls,[]);}});
test('non-approver refused',async()=>{for(const role of ['coach','athlete','parent','visitor']){const r=await run({uid:'login',mode:'new'},{actor:{uid:'actor',role}});assert.equal(r.code,403);assert.deepEqual(r.calls,[]);}});
test('reject malformed or forged approval payload',async()=>{for(const b of [null,[],{uid:'admin',mode:'new'},{uid:'login',mode:'new',athleteId:'member'},{uid:'login',mode:'existing',athleteId:'login'},{uid:'a/b',mode:'new'},{uid:'login',mode:'new',actorUid:'fake'}]){const r=await run(b);assert.equal(r.code,400);assert.deepEqual(r.calls,[]);}});
test('new and existing approval forward authoritative actor only',async()=>{const r=await run({uid:'login',mode:'new'});assert.equal(r.code,200);assert.deepEqual(r.calls,[['new',{uid:'login',actorUid:'admin'}]]);const e=await run({uid:'login',mode:'existing',athleteId:'member'},{actor:{uid:'eforos',role:'eforos'}});assert.equal(e.code,200);assert.deepEqual(e.calls,[['existing',{uid:'login',athleteId:'member',actorUid:'eforos'}]]);});
test('errors do not expose raw exception data',async()=>{const r=await run({uid:'login',mode:'new'},{fail:Object.assign(Error('private data'),{httpStatus:409})});assert.equal(r.code,409);assert.equal(JSON.stringify(r.value).includes('private data'),false);});
