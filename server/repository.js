"use strict";

/**
 * Asynchronous Cloud Firestore repository layer.
 * Single source of truth for all runtime persistence:
 *   - meta/{config|tournament|secrets}
 *   - students/{studentId}
 *   - studentAuth/{studentId}
 *   - rollIndex/{rollNormalized}
 *   - trades/{tradeId}
 *   - results/{resultId}
 *
 * Never exposes password hashes or token hashes in student profile documents.
 * Supports dependency injection via setDbForTests() for isolated unit tests.
 */

const { getFirestoreDb } = require("./firebase");

const COLLECTIONS = {
  META: "meta",
  STUDENTS: "students",
  AUTH: "studentAuth",
  ROLL_INDEX: "rollIndex",
  TRADES: "trades",
  RESULTS: "results"
};

let overrideDb = null;

function db() {
  return overrideDb || getFirestoreDb();
}

function setDbForTests(fakeDb) {
  overrideDb = fakeDb || null;
}

function stripSecrets(student) {
  if (!student || typeof student !== "object") return student;
  const copy = { ...student };
  delete copy.password;
  delete copy.tempPassword;
  delete copy.passwordHash;
  delete copy.password_hash;
  delete copy.tokenHash;
  delete copy.token_hash;
  return copy;
}

function safeDocId(value) {
  return String(value || "").replace(/[/\\]/g, "_");
}

function runTransaction(fn) {
  return db().runTransaction(fn);
}

// ---------- Meta ----------

async function getMeta(key) {
  const snap = await db().collection(COLLECTIONS.META).doc(String(key)).get();
  return snap.exists ? snap.data() : null;
}

async function setMeta(key, value) {
  await db().collection(COLLECTIONS.META).doc(String(key)).set(value, { merge: false });
}

async function mergeMeta(key, value) {
  await db().collection(COLLECTIONS.META).doc(String(key)).set(value, { merge: true });
}

async function getSecret(key) {
  const data = await getMeta("secrets");
  return data && typeof data[key] === "string" ? data[key] : null;
}

async function setSecret(key, value) {
  await mergeMeta("secrets", { [key]: String(value), updatedAt: Date.now() });
}

// ---------- Students ----------

async function getStudent(id) {
  if (!id) return null;
  const snap = await db().collection(COLLECTIONS.STUDENTS).doc(String(id)).get();
  return snap.exists ? stripSecrets({ id: snap.id, ...snap.data() }) : null;
}

async function listStudents() {
  const snap = await db().collection(COLLECTIONS.STUDENTS).get();
  return snap.docs
    .map((doc) => stripSecrets({ id: doc.id, ...doc.data() }))
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
}

async function saveStudent(student) {
  const clean = stripSecrets(student);
  clean.updatedAt = Date.now();
  await db().collection(COLLECTIONS.STUDENTS).doc(String(clean.id)).set(clean, { merge: false });
  return clean;
}

async function countStudents() {
  const list = await listStudents();
  return list.length;
}

// ---------- Auth & Roll Index ----------

async function getStudentAuthById(id) {
  if (!id) return null;
  const snap = await db().collection(COLLECTIONS.AUTH).doc(String(id)).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

async function listStudentAuthMap() {
  const snap = await db().collection(COLLECTIONS.AUTH).get();
  const map = new Map();
  for (const doc of snap.docs) {
    map.set(doc.id, { id: doc.id, ...doc.data() });
  }
  return map;
}

async function getRollIndexEntry(rollNormalized) {
  if (!rollNormalized) return null;
  const snap = await db().collection(COLLECTIONS.ROLL_INDEX).doc(String(rollNormalized)).get();
  return snap.exists ? { rollNormalized: snap.id, ...snap.data() } : null;
}

async function getStudentAuthByRoll(rollNormalized) {
  const indexEntry = await getRollIndexEntry(rollNormalized);
  if (!indexEntry || !indexEntry.traderId) return null;
  const authDoc = await getStudentAuthById(indexEntry.traderId);
  if (!authDoc) {
    return {
      id: indexEntry.traderId,
      rollNormalized,
      passwordHash: null,
      mustChangePassword: false,
      disabled: false,
      tokenHash: null
    };
  }
  return {
    id: indexEntry.traderId,
    rollNormalized: authDoc.rollNormalized || rollNormalized,
    passwordHash: authDoc.passwordHash || null,
    mustChangePassword: Boolean(authDoc.mustChangePassword),
    disabled: Boolean(authDoc.disabled),
    tokenHash: authDoc.tokenHash !== undefined ? authDoc.tokenHash : null
  };
}

async function setStudentTokenHash(traderId, tokenHash) {
  await db().collection(COLLECTIONS.AUTH).doc(String(traderId)).set(
    { tokenHash: tokenHash || null, updatedAt: Date.now() },
    { merge: true }
  );
}

async function clearStudentToken(traderId) {
  await setStudentTokenHash(traderId, null);
}

async function createStudentWithAuth(student, authRecord) {
  const rollNormalized = String(student.rollNormalized || "").trim();
  const studentRef = db().collection(COLLECTIONS.STUDENTS).doc(String(student.id));
  const authRef = db().collection(COLLECTIONS.AUTH).doc(String(student.id));
  const rollRef = db().collection(COLLECTIONS.ROLL_INDEX).doc(rollNormalized);

  return runTransaction(async (tx) => {
    const existingRoll = await tx.get(rollRef);
    if (existingRoll.exists) {
      const existingData = existingRoll.data() || {};
      throw new Error(`Roll number ${rollNormalized} is already assigned to ${existingData.name || existingData.traderId}.`);
    }
    const cleanStudent = stripSecrets({
      ...student,
      rollNormalized,
      updatedAt: Date.now()
    });
    tx.set(studentRef, cleanStudent);
    tx.set(rollRef, {
      traderId: cleanStudent.id,
      name: cleanStudent.name,
      updatedAt: Date.now()
    });
    tx.set(authRef, {
      rollNormalized,
      passwordHash: authRecord.passwordHash,
      mustChangePassword: Boolean(authRecord.mustChangePassword),
      disabled: Boolean(authRecord.disabled),
      tokenHash: null,
      updatedAt: Date.now()
    });
    return cleanStudent;
  });
}

async function updateStudentPassword(traderId, passwordHash, mustChangePassword, { clearToken = false } = {}) {
  const studentRef = db().collection(COLLECTIONS.STUDENTS).doc(String(traderId));
  const authRef = db().collection(COLLECTIONS.AUTH).doc(String(traderId));

  return runTransaction(async (tx) => {
    const studentSnap = await tx.get(studentRef);
    if (!studentSnap.exists) throw new Error("Student account not found.");
    const studentData = studentSnap.data() || {};
    const authPatch = {
      rollNormalized: studentData.rollNormalized || "",
      passwordHash,
      mustChangePassword: Boolean(mustChangePassword),
      updatedAt: Date.now()
    };
    if (clearToken) authPatch.tokenHash = null;
    tx.set(authRef, authPatch, { merge: true });
    tx.set(studentRef, {
      mustChangePassword: Boolean(mustChangePassword),
      hasPassword: true,
      updatedAt: Date.now()
    }, { merge: true });
    return stripSecrets({ id: studentRef.id, ...studentData, mustChangePassword: Boolean(mustChangePassword), hasPassword: true });
  });
}

async function updateStudentDisabled(traderId, disabled) {
  const flag = Boolean(disabled);
  const studentRef = db().collection(COLLECTIONS.STUDENTS).doc(String(traderId));
  const authRef = db().collection(COLLECTIONS.AUTH).doc(String(traderId));

  return runTransaction(async (tx) => {
    const studentSnap = await tx.get(studentRef);
    if (!studentSnap.exists) throw new Error("Student account not found.");
    const studentData = studentSnap.data() || {};
    const authPatch = { disabled: flag, updatedAt: Date.now() };
    if (flag) authPatch.tokenHash = null;
    tx.set(authRef, authPatch, { merge: true });
    tx.set(studentRef, { disabled: flag, updatedAt: Date.now() }, { merge: true });
    return stripSecrets({ id: studentRef.id, ...studentData, disabled: flag });
  });
}

// ---------- Trades ----------

async function getTrade(tradeId) {
  if (!tradeId) return null;
  const snap = await db().collection(COLLECTIONS.TRADES).doc(safeDocId(tradeId)).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

async function listTradesByStudent(traderId) {
  const snap = await db().collection(COLLECTIONS.TRADES).where("traderId", "==", String(traderId)).get();
  return snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
}

// ---------- Results ----------

async function listResults() {
  const snap = await db().collection(COLLECTIONS.RESULTS).get();
  return snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => Number(b.profitPct || 0) - Number(a.profitPct || 0));
}

async function saveResult(result) {
  const docId = safeDocId(result.id || `${result.name}:${result.team}:${result.roll || ""}`);
  await db().collection(COLLECTIONS.RESULTS).doc(docId).set({ ...result, id: docId }, { merge: false });
  return { ...result, id: docId };
}

async function saveResultsBatch(results) {
  if (!Array.isArray(results) || !results.length) return;
  const chunks = [];
  for (let i = 0; i < results.length; i += 400) chunks.push(results.slice(i, i + 400));
  for (const chunk of chunks) {
    const batch = db().batch();
    for (const r of chunk) {
      const docId = safeDocId(r.id || `${r.name}:${r.team}:${r.roll || ""}`);
      batch.set(db().collection(COLLECTIONS.RESULTS).doc(docId), { ...r, id: docId }, { merge: false });
    }
    await batch.commit();
  }
}

async function deleteCollectionDocs(collectionName) {
  const snap = await db().collection(collectionName).get();
  if (snap.empty) return 0;
  const chunks = [];
  for (let i = 0; i < snap.docs.length; i += 400) chunks.push(snap.docs.slice(i, i + 400));
  for (const chunk of chunks) {
    const batch = db().batch();
    for (const doc of chunk) batch.delete(doc.ref);
    await batch.commit();
  }
  return snap.size;
}

async function clearResults() {
  return deleteCollectionDocs(COLLECTIONS.RESULTS);
}

async function resetAllData() {
  await Promise.all([
    deleteCollectionDocs(COLLECTIONS.STUDENTS),
    deleteCollectionDocs(COLLECTIONS.AUTH),
    deleteCollectionDocs(COLLECTIONS.ROLL_INDEX),
    deleteCollectionDocs(COLLECTIONS.TRADES),
    deleteCollectionDocs(COLLECTIONS.RESULTS)
  ]);
}

function docRef(collectionName, id) {
  return db().collection(collectionName).doc(safeDocId(id));
}

async function batchCommit(operations) {
  if (!operations.length) return;
  const chunks = [];
  for (let i = 0; i < operations.length; i += 400) chunks.push(operations.slice(i, i + 400));
  for (const chunk of chunks) {
    const batch = db().batch();
    for (const op of chunk) {
      if (op.type === "set") batch.set(op.ref, op.data, op.options || {});
      else if (op.type === "delete") batch.delete(op.ref);
    }
    await batch.commit();
  }
}

module.exports = {
  COLLECTIONS,
  setDbForTests,
  stripSecrets,
  safeDocId,
  docRef,
  runTransaction,
  batchCommit,
  getMeta,
  setMeta,
  mergeMeta,
  getSecret,
  setSecret,
  getStudent,
  listStudents,
  saveStudent,
  countStudents,
  getStudentAuthById,
  listStudentAuthMap,
  getRollIndexEntry,
  getStudentAuthByRoll,
  setStudentTokenHash,
  clearStudentToken,
  createStudentWithAuth,
  updateStudentPassword,
  updateStudentDisabled,
  getTrade,
  listTradesByStudent,
  listResults,
  saveResult,
  saveResultsBatch,
  clearResults,
  resetAllData
};
