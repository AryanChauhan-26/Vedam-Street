"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_KEY_PATH = path.resolve(__dirname, "..", "serviceAccountKey.json");

let adminApp = null;
let firestoreDb = null;

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  const credPath =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    DEFAULT_KEY_PATH;
  if (credPath && fs.existsSync(credPath)) {
    return JSON.parse(fs.readFileSync(credPath, "utf8"));
  }
  return null;
}

function getFirebaseAdmin() {
  if (adminApp && firestoreDb) return { app: adminApp, db: firestoreDb };
  let appMod;
  let firestoreMod;
  try {
    appMod = require("firebase-admin/app");
    firestoreMod = require("firebase-admin/firestore");
  } catch (_) {
    return { app: null, db: null, reason: "firebase-admin package is not installed yet." };
  }

  const serviceAccount = loadServiceAccount();
  if (!serviceAccount) {
    return {
      app: null,
      db: null,
      reason: "No Firebase service account configured (set FIREBASE_SERVICE_ACCOUNT_PATH, FIREBASE_SERVICE_ACCOUNT_JSON, or place serviceAccountKey.json in repo root)."
    };
  }

  adminApp = appMod.getApps().length
    ? appMod.getApp()
    : appMod.initializeApp({
        credential: appMod.cert(serviceAccount)
      });
  firestoreDb = firestoreMod.getFirestore(adminApp);
  return { app: adminApp, db: firestoreDb };
}

function getFirestoreDb() {
  const { db, reason } = getFirebaseAdmin();
  if (!db) {
    throw new Error(`Firestore unavailable: ${reason || "unknown error"}`);
  }
  return db;
}

function isFirebaseConfigured() {
  return Boolean(getFirebaseAdmin().db);
}

module.exports = {
  getFirebaseAdmin,
  getFirestoreDb,
  isFirebaseConfigured
};
