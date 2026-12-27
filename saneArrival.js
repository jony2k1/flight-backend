// AeroDataBox sometimes sends an arrival estimate that is hours beyond what the aircraft can fly (27 Dec 2026: AS16, AA1 and DL2 were "8 hours late"
// while on time). For a flight that has left, an arrival outside [half the block time, block time + 3 h] after departure is thrown away and replaced
// by the other estimate when that one fits, else by departure + block time. Landed, cancelled and diverted flights are never touched.
const ms = (s) => { const t = Date.parse(String(s || "").trim().replace(" ", "T")); return Number.isFinite(t) && /\d{4}-\d{2}-\d{2}/.test(s) && /(Z|[+-]\d{2}:?\d{2})$/.test(String(s).trim()) ? t : null; };
const p2 = (n) => String(n).padStart(2, "0");
const text = (t, zone) => { const m = String(zone || "").match(/([+-])(\d{2}):?(\d{2})$/), off = m ? (m[1] === "-" ? -1 : 1) * (m[2] * 60 + +m[3]) : 0, d = new Date(t + off * 60000); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}${m ? `${m[1]}${m[2]}:${m[3]}` : "Z"}`; };

function saneArrival(r, now = Date.now()) {
  if (!r || /land|arriv|cancel|divert/i.test(r.status || "")) return r;
  const left = ms(r.actualDepUtc) || ms(r.actualDep), sd = ms(r.scheduledDepUtc) || ms(r.scheduledDep), sa = ms(r.scheduledArrUtc) || ms(r.scheduledArr);
  if (!left || left > now || !sd || !sa || sa <= sd) return r;
  const block = sa - sd, ok = (t) => t && t >= left + block / 2 && t <= left + block + 3 * 36e5;
  const act = ms(r.actualArrUtc) || ms(r.actualArr), rev = ms(r.revisedArrUtc) || ms(r.revisedArr);
  const wildAct = act && !ok(act), wildRev = rev && !ok(rev);
  if (!wildAct && !wildRev) return r;
  const good = ok(act) ? act : ok(rev) ? rev : left + block, local = text(good, r.scheduledArr), utc = text(good);
  if (wildAct) { r.actualArr = ""; r.actualArrUtc = ""; }
  r.revisedArr = local; r.revisedArrUtc = utc;
  return r;
}
module.exports = { saneArrival };
