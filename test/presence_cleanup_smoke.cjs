'use strict';

// LOCAL ONLY. Never initialize against a production project.
const assert = require('node:assert/strict');
const PROJECT = 'demo-ionikos-cleanup';
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180' ||
    process.env.GCLOUD_PROJECT !== PROJECT) {
  console.error('STOP: expected local Firestore emulator and demo-ionikos-cleanup.');
  process.exit(1);
}
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { cleanupPresence, RETENTION_MS } = require('../presence_cleanup.cjs');
const app = initializeApp({ projectId: PROJECT }, 'local-presence-cleanup-smoke');
const db = getFirestore(app);
const nowMs = Date.now();
const old = Timestamp.fromMillis(nowMs - RETENTION_MS - 86400000);
const boundary = Timestamp.fromMillis(nowMs - RETENTION_MS);
const fresh = Timestamp.fromMillis(nowMs - 60000);
const presence = db.collection('user_presence');
const refs = {
  android: presence.doc('cleanup-smoke-old-android'),
  web: presence.doc('cleanup-smoke-old-web'),
  both: presence.doc('cleanup-smoke-both'),
  exact: presence.doc('cleanup-smoke-boundary'),
  fresh: presence.doc('cleanup-smoke-fresh'),
  other: presence.doc('cleanup-smoke-extra-field'),
  user: db.collection('users').doc('cleanup-smoke-user'),
  payment: db.collection('payments').doc('cleanup-smoke-payment'),
  attendance: db.collection('attendance').doc('cleanup-smoke-attendance'),
};
const seed = {
  android: { androidLastSeen: old, webLastSeen: fresh },
  web: { androidLastSeen: fresh, webLastSeen: old },
  both: { androidLastSeen: old, webLastSeen: old },
  exact: { androidLastSeen: boundary },
  fresh: { androidLastSeen: fresh, webLastSeen: fresh },
  other: { androidLastSeen: old, marker: 'preserve' },
  user: { marker: 'user must survive' },
  payment: { marker: 'payment must survive' },
  attendance: { marker: 'attendance must survive' },
};
const options = { db, Timestamp, FieldValue, nowMs };
async function read(key) { return (await refs[key].get()).data(); }
async function main() {
  // Refuse to run on a nonempty demo database, including leftovers from a failed run.
  const collections = await db.listCollections();
  for (const collection of collections) {
    if (!(await collection.limit(1).get()).empty) {
      throw new Error('STOP: demo database is not empty. Restart the emulator without importing data.');
    }
  }
  const batch = db.batch();
  for (const [key, ref] of Object.entries(refs)) batch.create(ref, seed[key]);
  await batch.commit();
  console.log('PASS: isolated demo records seeded');
  const dry = await cleanupPresence({ ...options, dryRun: true });
  assert.deepEqual(dry, { dryRun: true, candidates: 5, androidFields: 4, webFields: 2, documents: 2, skipped: 0, mayHaveMore: false });
  for (const key of Object.keys(refs)) assert.deepEqual(await read(key), seed[key]);
  console.log('PASS: dry run reports expected removals and changes nothing');
  const actual = await cleanupPresence({ ...options, dryRun: false });
  assert.deepEqual(actual, { ...dry, dryRun: false });
  assert.deepEqual(await read('android'), { webLastSeen: fresh });
  assert.deepEqual(await read('web'), { androidLastSeen: fresh });
  console.log('PASS: expired platform fields removed; fresh platform fields preserved');
  assert.equal((await refs.both.get()).exists, false);
  assert.equal((await refs.exact.get()).exists, false);
  console.log('PASS: both expired fields and exact 30-day boundary removed');
  assert.deepEqual(await read('fresh'), seed.fresh);
  assert.deepEqual(await read('other'), { marker: 'preserve' });
  console.log('PASS: recent timestamps and unexpected fields preserved');
  for (const key of ['user', 'payment', 'attendance']) assert.deepEqual(await read(key), seed[key]);
  console.log('PASS: unrelated user, payment and attendance records unchanged');
  const repeat = await cleanupPresence({ ...options, dryRun: false });
  assert.deepEqual(repeat, { dryRun: false, candidates: 0, androidFields: 0, webFields: 0, documents: 0, skipped: 0, mayHaveMore: false });
  console.log('PASS: second run is idempotent');
  const finish = db.batch();
  for (const ref of Object.values(refs)) finish.delete(ref);
  await finish.commit();
  console.log('PASS: 7/7 local cleanup checks; demo fixtures removed.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(async () => { await db.terminate(); await deleteApp(app); });
