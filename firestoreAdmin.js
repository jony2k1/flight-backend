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
const GS = require("./gameScores");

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


// ── Cabin Games: one weekly board per game, the last weeks' winners, the all-time best week ───────────────────────
// gameWeeks/{monday}/players/{uid} = { uid, nickname, levels:{ "gtg-5": 2160, ... }, t_gtg, t_pm, t_sky }   (one doc per player per week)
// gameHall/{monday}              = { week, top:{ gtg:[{rank,nickname,total}], pm:[...], sky:[...] }, players:{ gtg:n, ... } }   (written once, when the week is over)
// gamePlayers/{uid}              = { nickname, nickAt, strikes, hidden, best_gtg, bestWeek_gtg, ... }                         (nickname, all-time board, cheat strikes)
// gameReports/{auto}             = { nickname, by, at }
const fieldOf = (g) => "t_" + g;
let extraWords = { at: 0, words: [] };   // names the owner blocked later, kept in gameConfig/blocklist and cached for 5 minutes
async function getExtraBlocklist() {
  if (Date.now() - extraWords.at < 300000) return extraWords.words;
  try { const d = await getFirestore(getApp()).collection("gameConfig").doc("blocklist").get(); extraWords = { at: Date.now(), words: (d.exists && d.data().words) || [] }; } catch { extraWords.at = Date.now(); }
  return extraWords.words;
}
async function playerDoc(db, uid) {
  const ref = db.collection("gamePlayers").doc(uid), snap = await ref.get();
  if (snap.exists) return { ref, data: snap.data() };
  const data = { nickname: GS.defaultNickname(uid), strikes: 0, hidden: false };
  await ref.set(data); return { ref, data };
}
async function ensureWeekFinalized(db, week) {
  const hall = db.collection("gameHall").doc(week);
  if ((await hall.get()).exists) return;
  const col = db.collection("gameWeeks").doc(week).collection("players"), top = {}, players = {};
  for (const g of GS.GAMES) {
    const q = await col.where(fieldOf(g), ">", 0).orderBy(fieldOf(g), "desc").limit(5).get();
    top[g] = q.docs.map((d, i) => ({ rank: i + 1, uid: d.id, nickname: d.data().nickname, country: d.data().country || null, total: d.data()[fieldOf(g)] }));   // uid stays server-side (stripped in getHall) so Delete account can remove a past winner
    players[g] = q.empty ? 0 : (await col.where(fieldOf(g), ">", 0).count().get()).data().count;
  }
  if (!GS.GAMES.some((g) => top[g].length)) return;
  try { await hall.create({ week, top, players, finalizedAt: new Date().toISOString() }); } catch (e) { /* another request finished it first */ }
}
async function submitScore(idToken, body, ip) {
  const decoded = await verifyIdToken(idToken), uid = decoded.uid;
  if (decoded.firebase && decoded.firebase.sign_in_provider === "anonymous") return { ok: false, reason: "sign_in_required" };
  if (!GS.ipRateOk(ip) || !GS.rateOk(uid)) return { ok: false, reason: "slow_down" };
  const db = getFirestore(getApp()), me = await playerDoc(db, uid), v = GS.validateScore(body || {});
  if (!v.ok) {
    if (v.strike) { const strikes = (me.data.strikes || 0) + 1; await me.ref.set({ strikes, hidden: strikes >= 3 }, { merge: true }); console.log("[games] strike", uid, v.reason, strikes); }
    return { ok: false, reason: v.reason };
  }
  const week = GS.weekKey(); let nickname = me.data.nickname, country = me.data.country || null;
  const cWanted = GS.cleanCountry(body.country); if (cWanted && cWanted !== country) { country = cWanted; await me.ref.set({ country }, { merge: true }); }
  const wanted = body.nickname ? GS.cleanNickname(body.nickname, await getExtraBlocklist()) : null;
  if (wanted && wanted !== nickname && Date.now() - Date.parse(me.data.nickAt || 0) > 86400000) { nickname = wanted; await me.ref.set({ nickname, nickAt: new Date().toISOString() }, { merge: true }); }
  if (me.data.hidden) return { ok: true, week, improved: false, total: 0, rank: 0, nickname, country };   // shadow ban: accepted, never shown
  const ref = db.collection("gameWeeks").doc(week).collection("players").doc(uid);
  const r = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref), levels = snap.exists ? { ...(snap.data().levels || {}) } : {};
    const improved = v.points > (levels[v.key] || 0); if (improved) levels[v.key] = v.points;
    const doc = { uid, nickname, country, levels, updatedAt: new Date().toISOString() }; for (const g of GS.GAMES) doc[fieldOf(g)] = GS.totalOf(levels, g);
    tx.set(ref, doc); return { improved, total: doc[fieldOf(v.game)] };
  });
  if (r.total > (me.data["best_" + v.game] || 0)) await me.ref.set({ nickname, country, ["best_" + v.game]: r.total, ["bestWeek_" + v.game]: week }, { merge: true });
  const ahead = (await db.collection("gameWeeks").doc(week).collection("players").where(fieldOf(v.game), ">", r.total).count().get()).data().count;
  ensureWeekFinalized(db, GS.prevWeekKey(week)).catch(() => {});
  return { ok: true, game: v.game, week, improved: r.improved, total: r.total, rank: ahead + 1, nickname, country };
}
async function setNickname(idToken, nick, countryIn) {   // the player's profile: nickname (once a day) and/or the flag shown beside it
  const uid = (await verifyIdToken(idToken)).uid, db = getFirestore(getApp()), me = await playerDoc(db, uid), patch = {}, wk = {};
  const country = GS.cleanCountry(countryIn); if (country && country !== me.data.country) { patch.country = country; wk.country = country; }
  if (nick) {
    const nickname = GS.cleanNickname(nick, await getExtraBlocklist());
    if (!nickname) return { ok: false, reason: "bad_nickname" };
    if (nickname !== me.data.nickname) {
      if (Date.now() - Date.parse(me.data.nickAt || 0) < 86400000) return { ok: false, reason: "once_a_day" };
      patch.nickname = nickname; patch.nickAt = new Date().toISOString(); wk.nickname = nickname;
    }
  }
  if (Object.keys(patch).length) await me.ref.set(patch, { merge: true });
  if (Object.keys(wk).length) await db.collection("gameWeeks").doc(GS.weekKey()).collection("players").doc(uid).set(wk, { merge: true }).catch(() => {});
  return { ok: true, nickname: patch.nickname || me.data.nickname, country: patch.country || me.data.country || null };
}
async function getLeaderboard(idToken, game, limit = 50) {
  if (!GS.GAMES.includes(game)) return { ok: false, reason: "unknown_game" };
  const db = getFirestore(getApp()), week = GS.weekKey(), f = fieldOf(game); await ensureWeekFinalized(db, GS.prevWeekKey(week)).catch(() => {});
  const col = db.collection("gameWeeks").doc(week).collection("players"), top = await col.where(f, ">", 0).orderBy(f, "desc").limit(Math.min(100, limit)).get();
  let uid = null; if (idToken) { try { uid = (await verifyIdToken(idToken)).uid; } catch {} }
  const players = top.docs.map((d, i) => ({ rank: i + 1, nickname: d.data().nickname, country: d.data().country || null, total: d.data()[f], you: d.id === uid }));
  let me = players.find((p) => p.you) || null;
  if (uid && !me) { const m = await col.doc(uid).get(); if (m.exists && m.data()[f] > 0) { const ahead = (await col.where(f, ">", m.data()[f]).count().get()).data().count; me = { rank: ahead + 1, nickname: m.data().nickname, country: m.data().country || null, total: m.data()[f], you: true }; } }
  return { ok: true, game, name: GS.GAME_NAMES[game], week, endsAt: GS.weekEndsAt(week), players, me };
}
async function getHall(game) {
  if (!GS.GAMES.includes(game)) return { ok: false, reason: "unknown_game" };
  const db = getFirestore(getApp()), week = GS.weekKey(); await ensureWeekFinalized(db, GS.prevWeekKey(week)).catch(() => {});
  const weeks = (await db.collection("gameHall").orderBy("week", "desc").limit(4).get()).docs.map((d) => ({ week: d.data().week, players: (d.data().players || {})[game] || 0, top: ((d.data().top || {})[game] || []).map(({ uid, ...pub }) => pub) })).filter((w) => w.top.length);
  const bf = "best_" + game, all = (await db.collection("gamePlayers").where(bf, ">", 0).orderBy(bf, "desc").limit(10).get()).docs.map((d, i) => ({ rank: i + 1, nickname: d.data().nickname, country: d.data().country || null, total: d.data()[bf], week: d.data()["bestWeek_" + game] }));
  return { ok: true, game, name: GS.GAME_NAMES[game], weeks, allTime: all };
}
async function deleteAuthUser(idToken) {   // Delete account (Android): the app's own Firebase session is JS-only, so the login is removed here with the verified token (no "sign in again" sheet)
  const uid = (await verifyIdToken(idToken)).uid;
  await getAuth(getApp()).deleteUser(uid);
  return { ok: true };
}

async function deleteGameData(idToken) {   // Delete account: remove everything the games hold about this player
  const uid = (await verifyIdToken(idToken)).uid, db = getFirestore(getApp());
  const me = await db.collection("gamePlayers").doc(uid).get(), nick = me.exists ? me.data().nickname : null;
  let weeks = 0, halls = 0, reports = 0;
  for (let wk = GS.weekKey(); wk >= "2026-11-23"; wk = GS.prevWeekKey(wk)) {   // the boards started in Dec 2026; one cheap delete per week
    const ref = db.collection("gameWeeks").doc(wk).collection("players").doc(uid);
    if ((await ref.get()).exists) { await ref.delete(); weeks++; }
  }
  const hall = await db.collection("gameHall").orderBy("week", "desc").limit(8).get();   // past winners list: drop this player's row, ranks close up
  for (const d of hall.docs) {
    const top = d.data().top || {}; let changed = false;
    for (const g of Object.keys(top)) {
      const keep = top[g].filter((e) => e.uid ? e.uid !== uid : !(nick && e.nickname === nick));   // old rows without a uid: match the name
      if (keep.length !== top[g].length) { top[g] = keep.map((e, i) => ({ ...e, rank: i + 1 })); changed = true; halls++; }
    }
    if (changed) await d.ref.set({ top }, { merge: true });
  }
  const rep = await db.collection("gameReports").where("by", "==", uid).get(); for (const d of rep.docs) { await d.ref.delete(); reports++; }
  if (me.exists) await me.ref.delete();
  return { ok: true, weeks, halls, reports, profile: me.exists };
}

async function addBlockedWord(word) {   // the owner's switch: block a word from now on AND clean out the players who already carry it
  const w = String(word || "").trim().toLowerCase().slice(0, 30); if (w.length < 2) return { ok: false, reason: "bad_word" };
  const db = getFirestore(getApp()), ref = db.collection("gameConfig").doc("blocklist"), cur = (await ref.get()).data()?.words || [];
  if (!cur.includes(w)) { cur.push(w); await ref.set({ words: cur, updatedAt: new Date().toISOString() }); }
  extraWords = { at: Date.now(), words: cur };
  let hidden = 0; const snap = await db.collection("gamePlayers").limit(2000).get();
  for (const d of snap.docs) { const n = d.data().nickname; if (n && GS.isAbusive(n, cur)) { await hideByNickname(n); hidden++; } }
  return { ok: true, word: w, words: cur.length, renamed: hidden };
}
async function listReports(limit = 50) {
  const q = await getFirestore(getApp()).collection("gameReports").orderBy("at", "desc").limit(limit).get();
  return { ok: true, reports: q.docs.map((d) => ({ nickname: d.data().nickname, at: d.data().at })) };
}
async function reportNickname(idToken, nickname) {
  const uid = (await verifyIdToken(idToken)).uid;
  await getFirestore(getApp()).collection("gameReports").add({ nickname: String(nickname || "").slice(0, 40), by: uid, at: new Date().toISOString() });
  return { ok: true };
}
async function hideByNickname(nickname) {   // the owner's switch: hide a player, give back the default name, zero this week's totals
  const db = getFirestore(getApp()), q = await db.collection("gamePlayers").where("nickname", "==", String(nickname)).limit(5).get(); let n = 0;
  for (const d of q.docs) {
    await d.ref.set({ hidden: true, nickname: GS.defaultNickname(d.id) }, { merge: true });
    const wk = db.collection("gameWeeks").doc(GS.weekKey()).collection("players").doc(d.id), z = { nickname: GS.defaultNickname(d.id) }; for (const g of GS.GAMES) z[fieldOf(g)] = 0;
    await wk.set(z, { merge: true }).catch(() => {}); n++;
  }
  return { ok: true, hidden: n };
}

module.exports = { submitScore, setNickname, deleteGameData, deleteAuthUser, getLeaderboard, getHall, reportNickname, hideByNickname, addBlockedWord, listReports, enabled, addFlight, deleteFlight, cacheGet, cacheSet, histKey, upsertWatch, deleteWatch, listUserWatches, listActiveWatchKeys, appendPricePoint, getPriceHistory };
