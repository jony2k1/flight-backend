// ── Flightradar24 API (paid). OFF unless FR24_LIVE=on; actual take-off / landing times additionally need FR24_TIMES=on ──────
// Their terms (June 2026) shape this file:
//  · never used to fill gaps in another live source for the same request: a request asking for FR24 gets FR24 positions or none
//  · nothing is written to disk or Firestore: everything lives in memory
//  · "Flightradar24" travels with the data (liveFeed) so the app can credit it
//  · FR24_TIMES lays their times over another provider's answer, which needs their written yes first
// Credits: full position 8 per flight (it also carries where the aircraft is going and its ETA), summary 2, full flown track 40, an empty answer 1. Explorer allows 10 requests a minute.
// To spend few credits one position is reused and the app estimates in between: a new one every FR24_CRUISE_MIN (15) minutes in
// cruise, every 3 minutes while climbing, descending or near arrival, every 45 s in the last 12 minutes (about 50 credits more per
// flight that somebody watches landing; not once 70 % of the day's credits are gone).
// Everybody (not only the test phone) gets it when FR24_PUBLIC=on: then each phone may follow FR24_USER_LIMIT (5) different flights a day,
// the flown path is left out once half of the day's credits are gone, and above any limit the ordinary sources answer as before.
const BASE = "https://fr24api.flightradar24.com/api";
const BUSY_TTL = 3 * 60000, FINAL_TTL = 45000, MISS_TTL = 3 * 60000, FAIL_TTL = 30000, PER_MINUTE = 8;
const MIN = 60000;
const ms = (s) => { const t = Date.parse(String(s || "").replace(" ", "T")); return Number.isFinite(t) ? t : null; };
const LIVE_KEYS = ["liveIcao24", "liveCallSign", "liveLat", "liveLng", "liveAltFt", "liveAltMeters", "liveOnGround", "liveSpeedKph", "liveSpeedMs",
  "liveHeading", "liveVerticalRate", "liveOatC", "liveLastContact", "liveFeed", "liveAgeSec", "liveDestIata", "liveEta", "liveStopIata", "liveStopEtaUtc", "_openskyRejected"];

function create({ axios, shiftIsoStr, log = console.log }) {
  const cache = new Map();
  const sent = [];
  const day = { key: "", credits: 0 };
  const stats = { calls: 0, hits: 0, empty: 0, errors: 0, skipped: 0 };
  const token = () => process.env.FR24_API_TOKEN || "";
  const liveOn = () => process.env.FR24_LIVE === "on" && !!token();
  const timesOn = () => liveOn() && process.env.FR24_TIMES === "on";
  const dailyCap = () => Number(process.env.FR24_DAILY_CAP) || 1500;
  const cruiseMs = () => (Number(process.env.FR24_CRUISE_MIN) || 15) * 60000;

  const publicOn = () => liveOn() && process.env.FR24_PUBLIC === "on";
  const userLimit = () => Number(process.env.FR24_USER_LIMIT) || 5;
  const users = { key: "", seen: new Map() };          // phone id -> flights asked for today
  // May this request use FR24? No phone id = the test phone (dev mode), as it always was.
  function allowed(user, flightNumber, path) {
    if (!liveOn()) return false;
    if (!user) return true;
    if (!publicOn()) return false;
    const today = new Date().toISOString().slice(0, 10), id = String(user).slice(0, 40), fn = clean(flightNumber);
    // today's credits are used up: this phone goes back to the normal path (a free live position) instead of getting nothing
    if (day.key === today && day.credits >= dailyCap()) return false;
    if (users.key !== today) { users.key = today; users.seen.clear(); }
    if (path && day.key === today && day.credits > dailyCap() / 2) return false;
    const mine = users.seen.get(id) || new Set();
    if (!mine.has(fn)) {
      if (!fn || mine.size >= userLimit() || users.seen.size > 20000) { stats.overLimit = (stats.overLimit || 0) + 1; return false; }
      mine.add(fn); users.seen.set(id, mine);
    }
    return true;
  }

  // how long one position may be reused before FR24 is asked again
  function liveTtl(fix, arrMs) {
    // the last ~12 minutes: the aircraft turns onto the runway, and 3 minutes in between showed it flying straight on
    const eta = ms(fix.liveEta) || arrMs, left = eta ? eta - Date.now() : Infinity;
    if (fix.liveAltFt < 12000 && left < 12 * 60000 && left > -10 * 60000 && day.credits < dailyCap() * 0.7) return FINAL_TTL;
    if (fix.liveAltFt < 28000 || Math.abs(fix.liveVerticalRate || 0) > 2.5) return BUSY_TTL;   // climbing / descending
    if (!arrMs) return cruiseMs();
    return Math.max(BUSY_TTL, Math.min(cruiseMs(), arrMs - Date.now() - 45 * 60000));          // the last 45 min count as descent
  }

  // rows, or null when we did not ask (limits) or the call failed
  async function get(path, perRow, timeout = 7000) {
    const now = Date.now(), today = new Date().toISOString().slice(0, 10);
    if (day.key !== today) { day.key = today; day.credits = 0; }
    while (sent.length && now - sent[0] > 60000) sent.shift();
    if (sent.length >= PER_MINUTE || day.credits >= dailyCap()) { stats.skipped++; return null; }
    sent.push(now); stats.calls++;
    try {
      const r = await axios.get(BASE + path, { timeout, headers: { Authorization: `Bearer ${token()}`, Accept: "application/json", "Accept-Version": "v1" } });
      const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.data) ? r.data.data : [];
      day.credits += rows.length ? rows.length * perRow : 1;
      if (rows.length) stats.hits++; else stats.empty++;
      return rows;
    } catch (e) { stats.errors++; log("FR24 error:", e?.response?.status || e.code || e.message); return null; }
  }

  // one upstream call per key per ttl, however many phones ask
  function shared(key, ttlFor, load) {
    const hit = cache.get(key);
    if (hit && Date.now() < hit.until) return hit.value;
    if (cache.size > 500) cache.clear();
    const entry = { until: Date.now() + 10000 };
    entry.value = load().then((v) => { entry.until = Date.now() + ttlFor(v); return v; });
    cache.set(key, entry);
    return entry.value;
  }

  const clean = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

  // Same field names as the adsb.lol / OpenSky helpers, so the app reads it the same way.
  function live(flightNumber, arrMs) {
    const fn = clean(flightNumber);
    if (!fn || !liveOn()) return Promise.resolve(null);
    return shared(`live:${fn}`, (v) => (v ? liveTtl(v, arrMs) : v === null ? MISS_TTL : FAIL_TTL), async () => {
      const rows = await get(`/live/flight-positions/full?flights=${fn}&limit=1`, 8);
      if (rows === null) return undefined;
      const a = rows.find((x) => x && x.lat != null && x.lon != null);
      if (!a) return null;
      const altFt = Number(a.alt) || 0, gs = Number.isFinite(+a.gspeed) ? +a.gspeed : null;
      return {
        liveIcao24: String(a.hex || "").toLowerCase(), liveCallSign: a.callsign || "",
        liveLat: +a.lat, liveLng: +a.lon,
        liveAltFt: altFt, liveAltMeters: Math.round(altFt / 3.281),
        liveOnGround: altFt <= 0,
        liveSpeedKph: gs != null ? Math.round(gs * 1.852) : null,
        liveSpeedMs: gs != null ? +(gs * 0.5144).toFixed(1) : null,
        liveHeading: Number.isFinite(+a.track) ? +a.track : null,
        liveVerticalRate: Number.isFinite(+a.vspeed) ? +(a.vspeed * 0.00508).toFixed(1) : null,
        liveLastContact: Math.floor((ms(a.timestamp) || Date.now()) / 1000),
        liveFeed: "Flightradar24",
        liveDestIata: a.dest_iata || "", liveEta: a.eta || "",
      };
    }).then((v) => v || null);
  }

  // Real take-off / landing of the leg scheduled at sd.
  function summary(flightNumber, sd) {
    const fn = clean(flightNumber);
    const iso = (t) => new Date(t).toISOString().slice(0, 19);
    return shared(`sum:${fn}:${iso(sd).slice(0, 10)}`, (v) => (v?.landed ? 6 * 60 * MIN : v === undefined ? FAIL_TTL : 10 * MIN), async () => {
      const rows = await get(`/flight-summary/light?flights=${fn}&flight_datetime_from=${iso(sd - 6 * 60 * MIN)}&flight_datetime_to=${iso(Math.min(Date.now(), sd + 18 * 60 * MIN))}`, 2);
      if (rows === null) return undefined;
      const near = rows.map((r) => ({ id: r.fr24_id, takeoff: ms(r.datetime_takeoff), landed: ms(r.datetime_landed), destIcao: r.dest_icao_actual || r.dest_icao || "" }))
        .filter((r) => r.takeoff && r.takeoff > sd - 2 * 60 * MIN && r.takeoff < sd + 12 * 60 * MIN)
        .sort((a, b) => Math.abs(a.takeoff - sd) - Math.abs(b.takeoff - sd));
      return near[0] || null;
    });
  }

  // Where the aircraft has really been since take-off, thinned for the phone: [[lat, lng, unix s, altitude ft, km/h], …]
  function track(flightNumber, sd) {
    const fn = clean(flightNumber);
    if (!fn || !liveOn() || !Number.isFinite(sd)) return Promise.resolve(null);
    const ttl = (v) => (v ? (v.landed ? 6 * 60 * MIN : 30 * MIN) : v === null ? MISS_TTL : FAIL_TTL);
    return shared(`trk:${fn}:${new Date(sd).toISOString().slice(0, 10)}`, ttl, async () => {
      const leg = await summary(fn, sd);
      if (leg === undefined) return undefined;
      if (!leg?.id) return null;                       // not taken off yet
      const rows = await get(`/flight-tracks?flight_id=${encodeURIComponent(leg.id)}`, 40, 15000);
      if (rows === null) return undefined;
      const flying = (rows[0]?.tracks || []).filter((p) => p && p.lat != null && p.lon != null && (p.alt > 0 || p.gspeed > 80));
      if (flying.length < 2) return null;
      // the newest point is also the best position there is: the app puts the aircraft there when it is newer than the live fix
      const p = flying[flying.length - 1];
      const last = { lat: +p.lat, lng: +p.lon, altFt: Number(p.alt) || 0, speedKph: Math.round((Number(p.gspeed) || 0) * 1.852), heading: Number.isFinite(+p.track) ? +p.track : null, atMs: ms(p.timestamp) };
      return { points: thin(flying), last, landed: !!leg.landed };
    }).then((v) => v || null);
  }

  // a point every ~1/300 of the way, plus every real turn
  function thin(pts) {
    const km = (a, b) => Math.hypot((a.lat - b.lat) * 111, (a.lon - b.lon) * 111 * Math.cos((a.lat * Math.PI) / 180));
    let total = 0;
    for (let i = 1; i < pts.length; i++) total += km(pts[i - 1], pts[i]);
    const step = Math.max(3, total / 300);
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const last = out[out.length - 1], d = km(last, pts[i]);
      const turned = Math.abs(((pts[i].track - last.track + 540) % 360) - 180) >= 6;
      if (d >= step || (turned && d >= 2)) out.push(pts[i]);
    }
    out.push(pts[pts.length - 1]);
    return out.map((p) => [+p.lat.toFixed(4), +p.lon.toFixed(4), Math.floor((ms(p.timestamp) || 0) / 1000), Math.max(0, Math.round(Number(p.alt) || 0)), Math.round((Number(p.gspeed) || 0) * 1.852)]);
  }

  const strip = (body) => { const out = { ...body }; for (const k of LIVE_KEYS) delete out[k]; return out; };

  // Gate times are what the schedule holds; FR24 gives runway times. Same allowances as the ADS-B tracker.
  const fmtU = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + "Z";
  const fmtL = (t, local, utc) => { const base = ms(utc); return local && base ? shiftIsoStr(local, Math.round((t - base) / MIN)) : fmtU(t); };
  function applyTimes(out, s) {
    // a flight with a stop on the way (CV7625 LUX-HAN-HKG): landing at the stop is not arriving
    const elsewhere = !!(s.destIcao && out.toIcao && s.destIcao !== out.toIcao);
    if (s.takeoff && !(out.actualDepUtc || out.actualDep)) { out.actualDepUtc = fmtU(s.takeoff); out.actualDep = fmtL(s.takeoff, out.scheduledDep, out.scheduledDepUtc); }
    if (s.landed && !elsewhere && !(out.actualArrUtc || out.actualArr)) {
      out.actualArrUtc = fmtU(s.landed); out.actualArr = fmtL(s.landed, out.scheduledArr, out.scheduledArrUtc);
      const sa = ms(out.scheduledArrUtc);
      if (sa) out.delayMinutes = Math.max(0, Math.round((s.landed + 6 * MIN - sa) / MIN));
    }
    if (s.landed && !elsewhere) { out.status = "Arrived"; delete out._noActualTimes; delete out._arrivalInferred; }
    else if (s.takeoff) out.status = "Active";
    out._actualFrom = "Flightradar24";
  }

  // The /flight-info answer for a phone that asked for FR24: every other source's position removed, FR24's put in.
  async function overlay(body) {
    if (!body || body.found === false || !body.flightNumber) return body;
    const out = strip(body);
    // _fr24 (the app then keeps the answer off the phone's storage) is set only when the answer really carries FR24 data
    const now = Date.now(), sd = ms(body.scheduledDepUtc), sa = Math.max(ms(body.scheduledArrUtc) || 0, ms(body.revisedArrUtc) || 0);
    if (!sd || /cancel/i.test(body.status || "")) return out;
    if (timesOn() && now > sd - 30 * MIN && now < sd + 30 * 60 * MIN && !(out.actualDepUtc && out.actualArrUtc)) {
      const s = await summary(body.flightNumber, sd);
      if (s) { applyTimes(out, s); out._fr24 = true; }
    }
    const landed = out.status === "Arrived" && !!(out.actualArrUtc || out.actualArr);
    if (!landed && now > sd - 60 * MIN && now < (sa || sd + 12 * 60 * MIN) + 3 * 60 * MIN) {
      const fix = await live(body.flightNumber, sa);
      if (fix) {
        const ageSec = Math.max(0, Math.floor(now / 1000) - fix.liveLastContact);
        if (ageSec <= 20 * 60 && !fix.liveOnGround && fix.liveSpeedKph >= 60) {
          Object.assign(out, fix, { liveAgeSec: ageSec, _fr24: true });
          const eta = ms(fix.liveEta);
          if (fix.liveDestIata && out.to && fix.liveDestIata !== out.to) {   // heading somewhere else first: say so, leave the final arrival alone
            out.liveStopIata = fix.liveDestIata; if (eta) out.liveStopEtaUtc = fmtU(eta);
          } else if (timesOn() && eta && !(out.actualArrUtc || out.actualArr)) {   // their ETA beats the timetable
            out.revisedArrUtc = fmtU(eta); out.revisedArr = fmtL(eta, out.scheduledArr, out.scheduledArrUtc);
          }
        }
      }
    }
    return out;
  }

  const status = () => ({ live: liveOn(), times: timesOn(), public: publicOn(), userLimit: userLimit(), usersToday: users.seen.size, creditsToday: day.credits, dailyCap: dailyCap(), ...stats });

  return { liveOn, allowed, live, summary, track, overlay, strip, status };
}

module.exports = { create };
