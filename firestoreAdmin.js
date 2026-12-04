// firestoreAdmin.js — server-side Firestore writes via the Admin SDK.
//
// Why this exists: the direct client → Firestore write from the iOS app was
// found to silently never reach the server on the user's network (reads work
// fine, writes don't — confirmed via direct Firestore console queries after
// waiting well past any reasonable timeout, with no error anywhere). Rather
// than depend on that same network path, the client now sends the write to
// this backend over plain HTTPS (already proven reliable from that device)
// and the backend performs the actual Firestore write using this admin
// credential, which is unaffected by the client's network path entirely.
//
// firebase-admin v12+ uses a modular API (like the client SDK's v9+ style) —
// there is no `admin.credential`/`admin.firestore` namespace on the main
// package anymore, each service is its own subpath import.
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { parseServiceAccount } = require("./push");

let app = null;
function getApp() {
  if (app) return app;
  const sa = parseServiceAccount(process.env.FCM_SERVICE_ACCOUNT || "");
  if (!sa) return null;
  app = initializeApp({
    credential: cert({
      projectId: sa.project_id,
      clientEmail: sa.client_email,
      privateKey: sa.private_key,
    }),
  });
  return app;
}

const enabled = () => !!getApp();

async function verifyIdToken(idToken) {
  const a = getApp();
  if (!a) throw new Error("firestore admin not configured");
  return getAuth(a).verifyIdToken(idToken);
}

async function addFlight(idToken, flight) {
  const decoded = await verifyIdToken(idToken);
  const db = getFirestore(getApp());
  const payload = { ...flight, userId: decoded.uid, createdAt: Timestamp.now() };
  const ref = await db.collection("flights").add(payload);
  return { id: ref.id };
}

async function deleteFlight(idToken, firebaseId) {
  const decoded = await verifyIdToken(idToken);
  const db = getFirestore(getApp());
  const doc = await db.collection("flights").doc(firebaseId).get();
  if (!doc.exists) return { deleted: false, reason: "not_found" };
  if (doc.data()?.userId !== decoded.uid) return { deleted: false, reason: "not_owner" };
  await doc.ref.delete();
  return { deleted: true };
}

// Persistent flight-info backup (server-only collection). Survives Render restarts/redeploys.
async function cacheGet(key) {
  const a = getApp(); if (!a) return null;
  const d = await getFirestore(a).collection("flightInfoCache").doc(key).get();
  return d.exists ? d.data() : null;
}
async function cacheSet(key, data) {
  const a = getApp(); if (!a) return;
  await getFirestore(a).collection("flightInfoCache").doc(key).set({ json: JSON.stringify(data), ts: Date.now() });
}


// ── Price watches + price history (flight price tracking) ─────────────────────────────────────
// priceWatches/{uid_route}: who watches which route-month. priceHistory/{route-month-currency}: one document
// per route-month with a daily point map, shared by every watcher (the data is public fare data, not user data).
// Only the backend touches these collections (Admin SDK), the app reads them through /price-history.
const histKey = (w) => `${w.from}-${w.to}-${w.month}-${String(w.currency || "USD").toUpperCase()}`;

async function upsertWatch(idToken, w) {
  const decoded = await verifyIdToken(idToken);
  const db = getFirestore(getApp());
  const key = histKey(w);
  const id = `${decoded.uid}_${key}`;
  const ref = db.collection("priceWatches").doc(id);
  const snap = await ref.get();
  await ref.set({
    uid: decoded.uid, from: w.from, to: w.to, month: w.month, currency: String(w.currency || "USD").toUpperCase(),
    key, active: true, updatedAt: new Date().toISOString(),
    ...(snap.exists ? {} : { createdAt: new Date().toISOString() }),
  }, { merge: true });
  return { id, key };
}

async function deleteWatch(idToken, id) {
  const decoded = await verifyIdToken(idToken);
  const db = getFirestore(getApp());
  const ref = db.collection("priceWatches").doc(String(id));
  const d = await ref.get();
  if (!d.exists) return { deleted: false, reason: "not_found" };
  if (d.data()?.uid !== decoded.uid) return { deleted: false, reason: "not_owner" };
  await ref.delete();
  return { deleted: true };
}

async function listUserWatches(idToken) {
  const decoded = await verifyIdToken(idToken);
  const db = getFirestore(getApp());
  const snap = await db.collection("priceWatches").where("uid", "==", decoded.uid).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Distinct route-months that at least one user watches (what the scheduled job has to snapshot).
async function listActiveWatchKeys() {
  const db = getFirestore(getApp());
  const snap = await db.collection("priceWatches").where("active", "==", true).get();
  const out = new Map();
  snap.docs.forEach((d) => { const w = d.data(); if (w.key && !out.has(w.key)) out.set(w.key, { from: w.from, to: w.to, month: w.month, currency: w.currency }); });
  return [...out.values()];
}

// One point per UTC day: keeps the day's lowest minimum, the latest per-date prices and a sample counter.
async function appendPricePoint(w, day, point) {
  const db = getFirestore(getApp());
  const ref = db.collection("priceHistory").doc(histKey(w));
  const snap = await ref.get();
  const prev = snap.exists ? (snap.data().points || {})[day] : null;
  const merged = prev
    ? { ...point, min: Math.min(prev.min, point.min), samples: (prev.samples || 1) + 1, firstAt: prev.firstAt || prev.takenAt }
    : { ...point, samples: 1, firstAt: point.takenAt };
  await ref.set({ from: w.from, to: w.to, month: w.month, currency: String(w.currency || "USD").toUpperCase(), updatedAt: new Date().toISOString(), points: { [day]: merged } }, { merge: true });
  return merged;
}

async function getPriceHistory(w) {
  const db = getFirestore(getApp());
  const snap = await db.collection("priceHistory").doc(histKey(w)).get();
  if (!snap.exists) return [];
  const pts = snap.data().points || {};
  return Object.keys(pts).sort().map((day) => ({ day, ...pts[day] }));
}

module.exports = { enabled, addFlight, deleteFlight, cacheGet, cacheSet, histKey, upsertWatch, deleteWatch, listUserWatches, listActiveWatchKeys, appendPricePoint, getPriceHistory };
