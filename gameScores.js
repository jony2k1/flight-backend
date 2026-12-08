// gameScores.js — the pure rules of the Cabin Games weekly leaderboards (no network, easy to test).
// Every game has its OWN board (their points are on different scales). A week runs Monday 00:00 UTC to the next Monday.
// A player's weekly total in a game is the sum of their BEST score on each level of that game that week: replaying a level
// can only raise that level's best, so grinding one easy level cannot win.
const crypto = require("crypto");

const GAMES = ["gtg", "pm", "sky"];   // Gate to Gate, Plane Match, Sky Quest
const GAME_NAMES = { gtg: "Gate to Gate", pm: "Plane Match", sky: "Sky Quest" };

// ── anti-cheat rules ───────────────────────────────────────────────────────────────────────────────────────────────
// 1. only real levels; 2. whole positive points; 3. never above the highest score the level can produce;
// 4. never faster than the level can be flown (client sends runMs, the time the attempt took);
// 5. Plane Match is recomputed on the server from moves and mistakes (the client's points are ignored);
// 6. at most 60 submissions an hour per player and 200 per IP; 7. signed-in accounts only (no anonymous guests);
// 8. three rejected submissions (too high / too fast / impossible) hide the player: their scores are accepted silently but never shown.
const CAPS = {
  gtg: { 1: 6000, 2: 6000, 3: 6000, 4: 6000, 5: 6000 },
  pm: { 1: 840, 2: 980, 3: 1120 },
  sky: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 1, 5000])),
};
const MIN_RUN_MS = {   // the quickest honest run (take-off to touchdown for Gate to Gate)
  gtg: { 1: 60000, 2: 70000, 3: 90000, 4: 100000, 5: 100000 },
  pm: { 1: 6000, 2: 8000, 3: 10000 },
  sky: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 1, 30000])),
};
const PM_LEVELS = { 1: { pairs: 6, lives: 6, three: 8, two: 11 }, 2: { pairs: 8, lives: 7, three: 11, two: 15 }, 3: { pairs: 10, lives: 8, three: 14, two: 19 } };
const pmPoints = (lv, moves, lives) => { const c = PM_LEVELS[lv], stars = moves <= c.three ? 3 : moves <= c.two ? 2 : 1; return c.pairs * 50 + lives * 40 + stars * 100; };

const capFor = (game, level) => (CAPS[game] && CAPS[game][level]) || null;

function validateScore(b) {
  const game = String(b.game), lv = Number(b.level);
  const cap = capFor(game, lv); if (!cap) return { ok: false, reason: "unknown_level" };
  const runMs = Number(b.runMs);
  if (!Number.isFinite(runMs) || runMs <= 0) return { ok: false, reason: "bad_run", strike: true };
  if (runMs < MIN_RUN_MS[game][lv]) return { ok: false, reason: "too_fast", strike: true };
  let pts = Number(b.points);
  if (game === "pm") {   // the server decides the points
    const moves = Number(b.moves), lives = Number(b.lives), c = PM_LEVELS[lv];
    if (!Number.isInteger(moves) || !Number.isInteger(lives) || moves < c.pairs || lives < 1 || lives > c.lives) return { ok: false, reason: "impossible", strike: true };
    if (c.lives - lives !== moves - c.pairs) return { ok: false, reason: "impossible", strike: true };   // every wrong pair costs one life
    pts = pmPoints(lv, moves, lives);
  }
  if (!Number.isFinite(pts) || pts <= 0 || !Number.isInteger(pts)) return { ok: false, reason: "bad_points" };
  if (pts > cap) return { ok: false, reason: "too_high", strike: true };
  return { ok: true, key: `${game}-${lv}`, game, points: pts };
}

const DAY = 86400000;
function weekKey(d = new Date()) {   // the Monday (UTC) that starts the week, as YYYY-MM-DD
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * DAY).toISOString().slice(0, 10);
}
const prevWeekKey = (wk) => new Date(Date.parse(wk + "T00:00:00Z") - 7 * DAY).toISOString().slice(0, 10);
const weekEndsAt = (wk) => new Date(Date.parse(wk + "T00:00:00Z") + 7 * DAY).toISOString();

// ── nicknames ──────────────────────────────────────────────────────────────────────────────────────────────────────
// Everyone starts as "Captain-A3F2"; a player may pick their own (3-16 letters, digits, spaces, . _ -). Abuse is stopped by
// (a) a blocklist (English and Hinglish) checked after undoing look-alikes (0→o, 1→i, @→a, $→s ...) and stripping separators and repeats,
// (b) no contact details or links, (c) no impersonation of staff, (d) one change a day, (e) reports plus a hide switch (see index.js).
// LONG_BAD: distinctive words, blocked anywhere inside the name. SHORT_BAD: words that sit inside innocent names (Essex, Nazir, grape,
// Shitij, Hancock, cockpit), so they are blocked only when they are a whole word of the name.
const LONG_BAD = ["fuck", "bitch", "cunt", "nigg", "faggot", "rapist", "hitler", "pussy", "whore", "asshole", "bastard", "bullshit", "shithead", "shitface",
  "madarchod", "behenchod", "bhenchod", "betichod", "bhosd", "chutiya", "chutia", "gandu", "haramzad"];
const SHORT_BAD = new Set(["shit", "shitty", "rape", "nazi", "porn", "slut", "dick", "cock", "penis", "vagina", "anal", "boob", "boobs", "retard", "sex", "sexy", "xxx", "wtf", "stfu", "kys",
  "mc", "bc", "bkl", "bsdk", "mkc", "lund", "lun", "gand", "gaand", "chut", "chod", "chodu", "lauda", "lawda", "randi", "harami", "kamina", "kamine", "chakka", "hijra", "kutta", "kutti", "saala", "suar", "jhaant", "tatti"]);
const RESERVED = /(admin|flownto|moderator|support|official|staff|owner|developer)/;
const LEET = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", 9: "g", "@": "a", $: "s", "!": "i", "|": "i", "+": "t" };
function normalise(s) { return String(s).toLowerCase().replace(/[0134578 9@$!|+]/g, (c) => LEET[c] || c).replace(/v/g, "u").replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1"); }   // v→u catches "fvck"
const SHORT_SET = new Set([...SHORT_BAD].map((w) => normalise(w)));
function isAbusive(raw, extra = []) {   // extra: words the owner added at run time (see /games/admin/block)
  const flat = normalise(raw), more = extra.map(normalise).filter(Boolean);
  if (more.some((w) => (w.length >= 4 ? flat.includes(w) : false))) return true;
  if (LONG_BAD.some((w) => flat.includes(normalise(w)))) return true;
  const tokens = String(raw).toLowerCase().split(/[\s._-]+/).map(normalise).filter(Boolean);
  if (tokens.some((t) => SHORT_SET.has(t) || more.includes(t)) || SHORT_SET.has(flat) || more.includes(flat)) return true;   // whole words, also when spelled out with dots ("b.c.")
  return false;
}
function cleanNickname(s, extra = []) {   // 3-14 characters: letters, up to 3 digits, spaces and underscores; no symbols, no long runs of one character
  const n = String(s || "").replace(/[^\p{L}\p{N} _]/gu, "").replace(/\s+/g, " ").trim().slice(0, 14);
  if (n.length < 3 || (n.match(/\p{L}/gu) || []).length < 2) return null;
  if ((n.match(/\p{N}/gu) || []).length > 3) return null;   // no phone numbers, no long numbers
  if (/(.)\1{3,}/u.test(n) || /(www|http|\.com|\.in|\.net)/i.test(String(s))) return null;   // "aaaaaa", links
  if (RESERVED.test(normalise(n)) || isAbusive(n, extra) || isAbusive(String(s), extra)) return null;   // the raw text too: symbols such as @ are stripped from the clean one
  return n;
}
const cleanCountry = (c) => { const x = String(c || "").toUpperCase(); return /^[A-Z]{2}$/.test(x) && x !== "XX" ? x : null; };   // ISO 3166 two-letter code; only the flag is ever shown
const defaultNickname = (uid) => "Captain-" + crypto.createHash("sha1").update(String(uid)).digest("hex").slice(0, 4).toUpperCase();

const totalOf = (levels, game) => Object.entries(levels || {}).reduce((a, [k, v]) => a + (!game || k.startsWith(game + "-") ? Number(v) || 0 : 0), 0);

const hits = new Map(), ipHits = new Map();
function limiter(map, id, max, now = Date.now()) { const arr = (map.get(id) || []).filter((t) => now - t < 3600000); if (arr.length >= max) { map.set(id, arr); return false; } arr.push(now); map.set(id, arr); return true; }
const rateOk = (uid, now) => limiter(hits, uid, 60, now);
const ipRateOk = (ip, now) => limiter(ipHits, String(ip || "?"), 200, now);

module.exports = { cleanCountry, GAMES, GAME_NAMES, CAPS, MIN_RUN_MS, PM_LEVELS, pmPoints, capFor, validateScore, weekKey, prevWeekKey, weekEndsAt, cleanNickname, isAbusive, defaultNickname, totalOf, rateOk, ipRateOk };
