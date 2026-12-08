'use strict';

const { timingSafeEqual } = require('node:crypto');
const FIELDS = Object.freeze(['androidLastSeen', 'webLastSeen']);
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_FIELD = 100;
const PROJECT = 'apsionikoskarlovasiou-fecff';

// Only the two presence timestamps are eligible for removal. No client
// parameters can select a collection, timestamp, retention period or user.
async function cleanupPresence({ db, Timestamp, FieldValue, dryRun = true, nowMs = Date.now() }) {
  if (typeof dryRun !== 'boolean' || !Number.isSafeInteger(nowMs)) {
    throw new TypeError('Invalid cleanup options');
  }
  const cutoffMs = nowMs - RETENTION_MS;
  const cutoff = Timestamp.fromMillis(cutoffMs);
  const collection = db.collection('user_presence');
  const candidates = new Map();
  let mayHaveMore = false;
  for (const field of FIELDS) {
    const result = await collection.where(field, '<=', cutoff).limit(MAX_PER_FIELD + 1).get();
    if (result.docs.length > MAX_PER_FIELD) mayHaveMore = true;
    for (const doc of result.docs.slice(0, MAX_PER_FIELD)) candidates.set(doc.id, doc.ref);
  }
  const counts = { dryRun, candidates: candidates.size, androidFields: 0, webFields: 0,
    documents: 0, skipped: 0, mayHaveMore };
  const refs = [...candidates.values()];
  async function processRef(ref) {
    // Re-read inside the transaction: a fresh heartbeat after the query must
    // never be erased. The SDK retries on concurrent changes to the document.
    return db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { fields: [], deleted: false };
      const data = snap.data();
      const fields = FIELDS.filter(field => data[field] instanceof Timestamp &&
        data[field].toMillis() <= cutoffMs);
      if (!fields.length) return { fields, deleted: false };
      // Delete the whole document only if every existing field is expired.
      // Preserve unexpected fields rather than deleting unrelated data.
      const deleted = Object.keys(data).every(key => fields.includes(key));
      if (!dryRun) {
        if (deleted) tx.delete(ref);
        else tx.update(ref, Object.fromEntries(fields.map(field => [field, FieldValue.delete()])));
      }
      return { fields, deleted };
    });
  }
  // Bounded parallelism: at most 8 transactions at a time; each user is
  // independent. A failed run can be retried safely, including partial runs.
  for (let i = 0; i < refs.length; i += 8) {
    const settled = await Promise.allSettled(refs.slice(i, i + 8).map(processRef));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      const { fields, deleted } = result.value;
      if (fields.includes('androidLastSeen')) counts.androidFields++;
      if (fields.includes('webLastSeen')) counts.webFields++;
      if (deleted) counts.documents++;
      if (!fields.length) counts.skipped++;
    }
  }
  return counts;
}

function authorized(header, secret) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) return false;
  if (typeof header !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
  return timingSafeEqual(Buffer.from(header.slice(7), 'ascii'), Buffer.from(secret, 'ascii'));
}

async function handlePresenceCleanup(req, res, options) {
  const { db, Timestamp, FieldValue, secret, enabled, allowDelete, projectId } = options;
  res.setHeader('Cache-Control', 'no-store');
  // Disabled by default, including dry runs. No new Firebase credentials.
  if (enabled !== 'true' || projectId !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST ||
      typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) {
    return res.status(503).json({ success: false, error: 'Cleanup unavailable' });
  }
  if (!authorized(req.headers.authorization, secret)) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const body = req.body === undefined ? {} : req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => key !== 'dryRun') ||
      (Object.hasOwn(body, 'dryRun') && typeof body.dryRun !== 'boolean')) {
    return res.status(400).json({ success: false, error: 'Invalid options' });
  }
  const dryRun = body.dryRun !== false;
  if (!dryRun && allowDelete !== 'true') {
    return res.status(403).json({ success: false, error: 'Deletion disabled' });
  }
  try {
    const result = await cleanupPresence({ db, Timestamp, FieldValue, dryRun });
    return res.status(200).json({ success: true, ...result });
  } catch (_) {
    // Never log tokens, document IDs, data or raw exception messages.
    console.error('Presence cleanup failed; a retry is safe.');
    return res.status(500).json({ success: false, error: 'Cleanup failed; retry required' });
  }
}

module.exports = { cleanupPresence, handlePresenceCleanup, RETENTION_MS, MAX_PER_FIELD };
