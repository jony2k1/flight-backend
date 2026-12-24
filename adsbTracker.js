// ── ADS-B flight tracker: real take-off / landing times for flights that no data source reports ───────────────────────────
// Air India Express / IndiGo etc. on domestic routes often come with NO actual or revised times (IX1097, IX1069, IX1280 on 21 Dec: Google
// said "arrived late", we said Arrived, delay 0). The free adsb.lol feed knows where the aircraft is, so for a flight someone is looking at,
// the backend watches the callsign: first airborne fix = take-off, vanishing / on the ground near the destination = landing.
// The measured times are laid over the /flight-info answer ONLY where the providers gave none. Fixes are shared by every phone that asks.
//
// Budget: adsb.lol allows 500 requests / day per IP without a key. This tracker stops at ADSB_TRACK_CAP (default 350, 800 with ADSBLOL_KEY),
// at most MAX_CALLS per flight, and only flights asked about inside their window are ever watched.
const KM = 6371;
const rad = (d) => (d * Math.PI) / 180;
function km(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * KM * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
const ms = (s) => { const t = Date.parse(String(s || "").replace(" ", "T")); return Number.isFinite(t) ? t : null; };
const MIN = 60000;
const TAXI_IN = 6 * MIN;                                // runway time → gate time, to compare with the airline's gate-based schedule
const BIG_AIRPORTS = new Set(["BOM", "DEL", "BLR", "HYD", "MAA", "CCU", "AMD", "DXB", "DOH", "LHR", "JFK", "SIN", "BKK", "RUH", "JED"]);
const taxiOut = (iata) => (BIG_AIRPORTS.has(String(iata || "").toUpperCase()) ? 22 : 12) * MIN;   // IX1280 BOM 22 Dec: gate to wheels-up was 31 min
const MAX_CALLS = 70, MAX_WATCHES = 60;
const FAR_KM = 400;   // farther than this from the departure airport at the first sighting: no take-off time is estimated

function create({ axios, firestoreAdmin, shiftIsoStr, log = console.log }) {
  const watches = new Map();
  const dayCount = { key: "", n: 0 };
  const stats = { polls: 0, hits: 0, misses: 0, takeoffs: 0, landings: 0, capped: 0, offRoute: 0 };
  const enabled = () => process.env.ADSB_TRACK !== "off";
  const dailyCap = () => Number(process.env.ADSB_TRACK_CAP) || (process.env.ADSBLOL_KEY ? 800 : 350);
  const fmtU = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + "Z";
  const fmtL = (t, refLocal, refUtc) => {
    try { const base = ms(refUtc); return refLocal && base ? shiftIsoStr(refLocal, Math.round((t - base) / MIN)) : fmtU(t); } catch { return fmtU(t); }
  };

  const keyOf = (body) => {
    const fn = String(body?.flightNumber || "").replace(/\s/g, "").toUpperCase(), sd = ms(body?.scheduledDepUtc);
    return fn && sd ? `${fn}|${new Date(sd).toISOString().slice(0, 10)}` : null;
  };

  // Called for every /flight-info answer: starts watching a flight that has no real arrival time while it is inside its window.
  function touch(body) {
    try {
      if (!enabled() || !body || body.found === false) return null;
      const key = keyOf(body);
      if (!key) return null;
      let w = watches.get(key);
      const now = Date.now(), sd = ms(body.scheduledDepUtc), sa = ms(body.scheduledArrUtc);
      if (!sd || !sa) return w || null;
      if (/cancel|divert/i.test(body.status || "")) return w || null;
      if (body.actualArrUtc || body.actualArr) return w || null;                      // a provider already has the landing: nothing to measure
      const arrRef = Math.max(sa, ms(body.revisedArrUtc) || 0);
      if (!w && (now < sd - 3 * 3600000 || now > arrRef + 4 * 3600000)) return null;   // outside the window: do not start
      if (!w) {
        if (watches.size >= MAX_WATCHES) {
          const old = [...watches.entries()].sort((a, b) => a[1].lastReq - b[1].lastReq)[0];
          if (old) watches.delete(old[0]);
        }
        w = { key, fn: key.split("|")[0], created: now, calls: 0, lastPoll: 0, samples: [], offRoute: 0 };
        watches.set(key, w);
        restore(w);
      }
      w.lastReq = now;
      w.sd = sd; w.sa = sa; w.revArr = ms(body.revisedArrUtc) || null; w.from = body.from || w.from || "";
      const ft = String(body.flightTime || "").split(":"); w.flightMs = ft.length >= 2 && Number.isFinite(+ft[0]) && Number.isFinite(+ft[1]) ? (+ft[0] * 60 + +ft[1]) * MIN : null;
      const icao = body.airlineIcao, num = String(body.flightNumber || "").replace(/^[A-Z0-9]{2}\s*/i, "").replace(/\s/g, "");
      w.cs = (body.callSign || (icao && num ? icao + num : "")).toUpperCase().replace(/\s/g, "");
      w.reg = body.aircraftReg || w.reg || ""; w.hex = body.aircraftIcao24 || w.hex || "";
      if (Number.isFinite(+body.fromLat) && Number.isFinite(+body.toLat) && body.fromLat != null && body.toLat != null) {
        w.dep = { lat: +body.fromLat, lon: +body.fromLng }; w.arr = { lat: +body.toLat, lon: +body.toLng };
      }
      if ((body.actualDepUtc || body.actualDep) && !w.takeoffAt) { w.takeoffAt = ms(body.actualDepUtc) || ms(body.actualDep); w.takeoffSrc = "provider"; }
      return w;
    } catch { return null; }
  }

  async function restore(w) {
    try {
      if (!firestoreAdmin?.enabled?.()) return;
      const d = await firestoreAdmin.cacheGet("track:" + w.key);
      if (!d?.json) return;
      const s = JSON.parse(d.json);
      if (s.v !== 2) return;   // saved by an older version (before the far-sighting rule): its take-off time may be wrong
      for (const k of ["takeoffAt", "takeoffQ", "takeoffSrc", "landedAt", "landedQ", "lastAirAt", "lastAir", "lastGroundAt", "done", "airborneSeen"]) if (s[k] != null && w[k] == null) w[k] = s[k];
      w.calls = Math.max(w.calls, s.calls || 0);
    } catch {}
  }
  function save(w) {
    try {
      if (!firestoreAdmin?.enabled?.()) return;
      const { takeoffAt, takeoffQ, takeoffSrc, landedAt, landedQ, lastAirAt, lastAir, lastGroundAt, done, calls, airborneSeen } = w;
      firestoreAdmin.cacheSet("track:" + w.key, { v: 2, takeoffAt, takeoffQ, takeoffSrc, landedAt, landedQ, lastAirAt, lastAir, lastGroundAt, done, calls, airborneSeen }).catch(() => {});
    } catch {}
  }

  function onRoute(w, pos) {
    if (!w.dep || !w.arr) return true;
    const d0 = km(w.dep, w.arr);
    return km(w.dep, pos) + km(pos, w.arr) <= d0 * 1.2 + 80;
  }

  // One aircraft fix (or null) → take-off / landing state.
  function observe(w, a, now) {
    if (a) {
      const onGround = a.alt_baro === "ground";
      const alt = typeof a.alt_baro === "number" ? a.alt_baro : 0;
      const gsKt = Number.isFinite(+a.gs) ? +a.gs : 0, kph = gsKt * 1.852;
      const seen = Number.isFinite(+a.seen_pos) ? +a.seen_pos : (Number.isFinite(+a.seen) ? +a.seen : 0);
      const posT = now - seen * 1000, pos = { lat: +a.lat, lon: +a.lon };
      if (!onRoute(w, pos)) { w.offRoute++; stats.offRoute++; return; }
      const dDep = w.dep ? km(w.dep, pos) : null, dArr = w.arr ? km(w.arr, pos) : null;
      w.samples.push({ t: Math.round(posT / 1000), la: +pos.lat.toFixed(3), lo: +pos.lon.toFixed(3), alt: onGround ? "g" : alt, gs: Math.round(gsKt) });
      if (w.samples.length > 14) w.samples.shift();
      const airborne = !onGround && kph >= 180;
      if (airborne) {
        w.lastAirAt = posT; w.lastAir = { dDep, dArr, alt, gs: gsKt };
        w.airborneSeen = true;
        if (!w.takeoffAt && dDep != null && dDep > FAR_KM) {
          // First seen far from the departure airport (a long flight opened late, SIN-MAA 22 Dec: 2,900 km out): the take-off time cannot be estimated
          // from the distance (it came out 2 h late). The flight is known to be airborne and its ETA from the fix is still good; no take-off time is claimed.
        } else if (!w.takeoffAt) {
          // time since lift-off ≈ distance flown / average speed (slower while climbing)
          // far from the departure airport (first seen late): average block speed ~650 km/h; the plane may be slowing for descent, so never use its current speed
          const spent = dDep == null ? 5 * MIN : dDep < 40 ? (dDep / 300) * 3600000 : dDep < 150 ? (dDep / Math.max(300, kph * 0.8)) * 3600000 : (dDep / 650) * 3600000;
          let est = posT - Math.min(spent, 90 * MIN);
          if (w.lastGroundAt && posT - w.lastGroundAt < 25 * MIN) est = Math.max(est, w.lastGroundAt);
          est = Math.max(est, w.sd - 60 * MIN);
          w.takeoffAt = Math.min(est, posT); w.takeoffSrc = "adsb"; w.takeoffQ = dDep != null && dDep < 80 ? "good" : "approx";
          stats.takeoffs++; save(w);
        }
      } else if (onGround) {
        if (!w.takeoffAt && dDep != null && dDep < 20) w.lastGroundAt = posT;
        if ((w.takeoffAt || w.airborneSeen) && !w.landedAt && dArr != null && dArr < 15 && (!w.takeoffAt || posT > w.takeoffAt + 15 * MIN)) {
          w.landedAt = posT - 90000; w.landedQ = "good"; w.done = true; stats.landings++; save(w);
        }
      }
    } else if ((w.takeoffAt || w.airborneSeen) && !w.landedAt && w.lastAir && w.lastAirAt) {
      // the aircraft was flying and is gone: low and close to the destination = landed (the receiver loses it on the ground)
      const since = now - w.lastAirAt;
      if (since >= 6 * MIN && w.lastAir.dArr != null && w.lastAir.dArr < 90 && w.lastAir.alt < 15000) {
        const approach = Math.min((w.lastAir.dArr / Math.max(150, w.lastAir.gs * 1.852 * 0.7)) * 3600000, 15 * MIN);
        w.landedAt = w.lastAirAt + approach; w.landedQ = "approx"; w.done = true; stats.landings++; save(w);
      }
    }
  }

  // An airframe found by hex / registration may be flying another leg (the one that brought it in, or the next one): a callsign that is not
  // ours is believed only while it is in the air, past the departure side of the route and pointing at the destination.
  function isThisLeg(w, a) {
    const cs = String(a.flight || "").trim().toUpperCase();
    if (cs === w.cs) return true;
    if (a.alt_baro === "ground") return !cs;
    if (!w.dep || !w.arr || !Number.isFinite(+a.track)) return false;
    const pos = { lat: +a.lat, lon: +a.lon };
    const off = Math.abs(((+a.track - bearing(pos, w.arr) + 540) % 360) - 180);
    return km(pos, w.arr) < km(w.dep, w.arr) - 40 && off < 60;
  }

  async function fetchAircraft(w) {
    const tries = [];
    if (w.hex) tries.push(`hex/${encodeURIComponent(String(w.hex).toLowerCase())}`);
    if (w.cs) tries.push(`callsign/${encodeURIComponent(w.cs)}`);
    // some flights never show up under the flight-number callsign (IX1280, 23 Dec: the app found VT-BWB, this tracker never did)
    if (w.reg) tries.push(`reg/${encodeURIComponent(String(w.reg).toUpperCase())}`);
    for (const t of tries) {
      if (dayCount.n >= dailyCap()) { stats.capped++; return undefined; }
      dayCount.n++; w.calls++; stats.polls++;
      try {
        const r = await axios.get(`https://api.adsb.lol/v2/${t}`, { timeout: 7000, headers: process.env.ADSBLOL_KEY ? { "x-api-key": process.env.ADSBLOL_KEY } : {} });
        const list = (r.data?.ac || []).filter((x) => x && x.lat != null && x.lon != null);
        const a = t.startsWith("callsign") ? list.find((x) => String(x.flight || "").trim().toUpperCase() === w.cs) : list.find((x) => isThisLeg(w, x));
        if (a) return a;
      } catch (e) { if (e?.response?.status === 429) { stats.capped++; return undefined; } }
    }
    return null;
  }

  function interval(w, now) {
    let base;
    if (!w.takeoffAt && !w.airborneSeen) base = now < w.sd + 90 * MIN ? 5 * MIN : 10 * MIN;
    else {
      const arrEst = etaOf(w, now) || (w.revArr && w.revArr > w.sa ? w.revArr : w.sa);
      base = arrEst - now > 45 * MIN ? 12 * MIN : 3 * MIN;
    }
    // the aircraft keeps not showing up (receiver gap or no ADS-B): ask less often instead of burning the day's calls
    if ((w.missRun || 0) >= 6) base = Math.min(20 * MIN, base * 3);
    return base;
  }

  // Estimated gate arrival of a flight that is in the air: from the last aircraft fix (distance left / effective speed) while it is fresh,
  // else from take-off + flight time. The departure delay is NOT carried over: crews make up time (IX1280: 67 min late off the runway, 27 min late at the gate).
  function etaOf(w, now) {
    if (!w.takeoffAt && !w.airborneSeen) return null;
    if (w.lastAirAt && w.lastAir && w.lastAir.dArr != null && now - w.lastAirAt < 20 * MIN) {
      const kph = (w.lastAir.gs || 0) * 1.852;
      const eff = Math.max(350, Math.min(720, kph * 0.8));
      return w.lastAirAt + (w.lastAir.dArr / eff) * 3600000 + TAXI_IN;
    }
    if (!w.takeoffAt) return null;
    // take-off is a runway time, and the scheduled gate-to-gate block already holds taxi-out + flying + taxi-in: only taxi-out comes off it
    const block = w.sa > w.sd ? w.sa - w.sd : w.flightMs || 60 * MIN;
    return w.takeoffAt + Math.max(30 * MIN, block - taxiOut(w.from));
  }

  function due(w, now) {
    if (w.done || w.landedAt) return false;
    if (!w.cs && !w.hex) return false;
    if (w.calls >= MAX_CALLS) return false;
    if (now - (w.lastReq || 0) > 3 * 3600000) return false;                          // nobody is looking any more
    if (dayCount.n > dailyCap() * 0.7 && now - (w.lastReq || 0) > 40 * MIN) return false;   // budget running low: only flights someone looked at recently
    if (now < w.sd - 15 * MIN) return false;
    if (now > Math.max(w.sa, w.revArr || 0) + 4 * 3600000) { w.done = true; return false; }
    return now - w.lastPoll >= interval(w, now);
  }

  async function tick() {
    if (!enabled()) return;
    const now = Date.now();
    const day = new Date().toISOString().slice(0, 10);
    if (dayCount.key !== day) { dayCount.key = day; dayCount.n = 0; }
    for (const w of watches.values()) {
      if (!due(w, now)) continue;
      w.lastPoll = now;
      const a = await fetchAircraft(w);
      if (a === undefined) continue;
      if (a) { stats.hits++; w.missRun = 0; } else { stats.misses++; w.missRun = (w.missRun || 0) + 1; }
      observe(w, a, Date.now());
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  // Lay the measured times over a /flight-info answer, only where the providers gave none. Never mutates the cached object.
  function apply(body) {
    try {
      if (!body || body.found === false) return body;
      const key = keyOf(body), w = key && watches.get(key);
      if (!w || (!w.takeoffAt && !w.landedAt && !w.airborneSeen)) return body;
      const sd = ms(body.scheduledDepUtc), sa = ms(body.scheduledArrUtc);
      if (!sd || !sa) return body;
      if (/cancel|divert/i.test(body.status || "")) return body;
      const out = { ...body };
      const hasDep = !!(body.actualDepUtc || body.actualDep), hasArr = !!(body.actualArrUtc || body.actualArr);
      if (w.takeoffAt && !hasDep) { out.actualDepUtc = fmtU(w.takeoffAt); out.actualDep = fmtL(w.takeoffAt, body.scheduledDep, body.scheduledDepUtc); }
      if (w.landedAt && !hasArr) { out.actualArrUtc = fmtU(w.landedAt); out.actualArr = fmtL(w.landedAt, body.scheduledArr, body.scheduledArrUtc); }
      const depDelay = w.takeoffAt ? Math.round((w.takeoffAt - taxiOut(w.from) - sd) / MIN) : null;
      const arrDelay = w.landedAt ? Math.round((w.landedAt + TAXI_IN - sa) / MIN) : null;
      const eta = !w.landedAt && !hasArr ? etaOf(w, Date.now()) : null;
      const etaDelay = eta ? Math.round((eta - sa) / MIN) : null;
      const delay = arrDelay != null ? arrDelay : etaDelay != null ? etaDelay : depDelay;
      if (delay != null && !(Number(body.delayMinutes) > 0)) out.delayMinutes = Math.max(0, delay);
      // _arrShifted = the arrival is only "schedule + departure delay" (our own guess, not a source's), so the measured estimate replaces it
      if (eta && (body._arrShifted || (etaDelay >= 5 && (!body.revisedArrUtc || ms(body.revisedArrUtc) <= sa)))) {
        out.revisedArrUtc = fmtU(eta); out.revisedArr = fmtL(eta, body.scheduledArr, body.scheduledArrUtc);
      }
      const now = Date.now();
      if (w.landedAt) out.status = "Arrived";
      else if ((w.takeoffAt || w.airborneSeen) && w.lastAirAt && now - w.lastAirAt < 25 * MIN) out.status = "Active";
      if (w.landedAt) { delete out._noActualTimes; delete out._arrivalInferred; }
      else if (w.takeoffAt || w.airborneSeen) delete out._arrivalInferred;
      out._actualFrom = "adsb.lol";
      out._adsb = { takeoff: w.takeoffAt ? new Date(w.takeoffAt).toISOString() : null, takeoffQ: w.takeoffQ || null, landed: w.landedAt ? new Date(w.landedAt).toISOString() : null, landedQ: w.landedQ || null, depDelayMin: depDelay, arrDelayMin: arrDelay, eta: eta ? new Date(eta).toISOString() : null };
      return out;
    } catch { return body; }
  }

  function debug(fn, date) {
    const k = `${String(fn || "").replace(/\s/g, "").toUpperCase()}|${date}`;
    const w = watches.get(k);
    return w ? { key: k, ...w, takeoffISO: w.takeoffAt ? new Date(w.takeoffAt).toISOString() : null, landedISO: w.landedAt ? new Date(w.landedAt).toISOString() : null } : null;
  }
  const status = () => ({ enabled: enabled(), watching: watches.size, today: dayCount.n, cap: dailyCap(), ...stats });

  let timer = null;
  function start() { if (!timer) timer = setInterval(() => tick().catch(() => {}), 60000); return timer; }

  return { touch, apply, tick, start, observe, debug, status, _watches: watches };
}

module.exports = { create };
