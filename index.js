require("dotenv").config();
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const https = require("https");
const { parse } = require("csv-parse");
const { PKPass } = require("passkit-generator");
const sharp = require("sharp");
const jwt = require("jsonwebtoken");

let airportsCache = [];

async function loadAirports() {
  return new Promise((resolve) => {
    const airports = [];
    const url = "https://davidmegginson.github.io/ourairports-data/airports.csv";
    https.get(url, (res) => {
      res.pipe(parse({ columns: true, skip_empty_lines: true }))
        .on("data", (row) => {
          if (row.iata_code && row.latitude_deg && row.longitude_deg && row.type !== "closed") {
            airports.push({
              iata: row.iata_code,
              name: row.name,
              city: row.municipality || "",
              country: row.iso_country,
              lat: parseFloat(row.latitude_deg),
              lng: parseFloat(row.longitude_deg),
              type: row.type,
            });
          }
        })
        .on("end", () => {
          airportsCache = airports;
          console.log(`✅ Loaded ${airports.length} airports`);
          resolve(airports);
        })
        .on("error", () => resolve([]));
    }).on("error", () => resolve([]));
  });
}

loadAirports();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: "12mb" }));

const API_KEY = "d10d111151530107984df4d86f34f6db";
const WEATHER_KEY = "bd5e378503939ddaee76f12ad7a97608";

const AIRLINE_DOMAINS = [
  "saudia.com", "goindigo.in", "emirates.com",
  "travel-akasaair.in", "etihad.com", "flydubai.com",
  "gulfair.com", "airindia.in", "airindia.com", "goair.in", "jetairways.com", "kuwaitairways.com",
  "omanair.com", "spicejet.com",
  "flyscoot.com", "flynas.com", "flyadeal.com",
  "biman-airlines.com", "airarabia.com", "jazeeraairways.com",
  "airvistara.com", "thaiairways.com",
];

// ── PING ──────────────────────────────────────────────────────
app.get('/ping', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// ── MAPKIT JS TOKEN ───────────────────────────────────────────
// Generates a short-lived JWT for Apple MapKit JS.
// Requires 3 env vars set on the server:
//   MAPKIT_TEAM_ID   — 10-char Apple Team ID (top-right on developer.apple.com)
//   MAPKIT_KEY_ID    — Key ID from Certificates → Keys → MapKit JS key
//   MAPKIT_PRIVATE_KEY — contents of the .p8 file (paste as one line, \n for newlines)
app.get('/mapkit-token', (req, res) => {
  const privateKey = (process.env.MAPKIT_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const keyId      = process.env.MAPKIT_KEY_ID;
  const teamId     = process.env.MAPKIT_TEAM_ID;

  if (!privateKey || !keyId || !teamId) {
    return res.status(503).json({ error: 'MapKit credentials not configured on server' });
  }

  try {
    const token = jwt.sign({}, privateKey, {
      algorithm: 'ES256',
      expiresIn: '1h',
      issuer: teamId,
      keyid: keyId,
    });
    res.type('text/plain').send(token);
  } catch (e) {
    console.error('[MapKit token]', e.message);
    res.status(500).json({ error: 'Token generation failed: ' + e.message });
  }
});

app.get("/", (req, res) => {
  res.json({ message: "✈️ Flight Backend Running!" });
});

// ── AIRPORT ───────────────────────────────────────────────────
app.get("/airport", async (req, res) => {
  try {
    const { code } = req.query;
    const response = await axios.get(`https://api.aviationstack.com/v1/airports?access_key=${API_KEY}&iata_code=${code}`);
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch airport" });
  }
});

app.get("/airports/search", async (req, res) => {
  try {
    const { q } = req.query;
    const response = await axios.get(`https://api.aviationstack.com/v1/airports?access_key=${API_KEY}&search=${q}&limit=10`);
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: "Failed to search airports" });
  }
});

// ── OPEN-METEO FALLBACK ───────────────────────────────────────
// OpenWeather's free key runs out (429 seen 25 Nov 2026), which broke weather, AQI and city
// search for every app version at once. Open-Meteo is free with no key; these helpers return the
// SAME shapes as the OpenWeather calls so the apps don't need to change.
const WMO = (c) => {
  if (c === 0) return ["Clear", "clear sky", "01"];
  if (c === 1) return ["Clouds", "few clouds", "02"];
  if (c === 2) return ["Clouds", "scattered clouds", "03"];
  if (c === 3) return ["Clouds", "overcast clouds", "04"];
  if (c === 45 || c === 48) return ["Fog", "fog", "50"];
  if (c >= 51 && c <= 57) return ["Drizzle", "drizzle", "09"];
  if (c >= 61 && c <= 67) return ["Rain", c >= 65 ? "heavy rain" : "rain", "10"];
  if (c >= 71 && c <= 77) return ["Snow", "snow", "13"];
  if (c >= 80 && c <= 82) return ["Rain", "rain showers", "09"];
  if (c === 85 || c === 86) return ["Snow", "snow showers", "13"];
  if (c >= 95) return ["Thunderstorm", "thunderstorm", "11"];
  return ["Clouds", "cloudy", "03"];
};
// Open-Meteo's first hit can be a small town ("Bali" → Bāli, India). Rank the top hits by name
// match, place type (capital, island, region) and population instead.
const _norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const _FEAT = { PPLC: 2, PCLI: 1.5, ISL: 1.5, ADM1: 1.5, PPLA: 1 };
async function omGeocode(name) {
  const r = await axios.get(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`, { timeout: 8000 });
  const q = String(name || "").trim();
  const score = (g) => (_norm(g.name) === _norm(q) ? 2 : 0) + (g.name.toLowerCase() === q.toLowerCase() ? 1 : 0) +
    (_FEAT[g.feature_code] || 0) + (g.population ? Math.log10(g.population) / 3 : 0);
  const g = (r.data?.results || []).slice().sort((a, b) => score(b) - score(a))[0];
  return g ? { name: g.name, lat: g.latitude, lon: g.longitude, country: g.country_code, state: g.admin1 || undefined } : null;
}
async function omWeather(lat, lon, name = "", country = "") {
  const r = await axios.get(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,surface_pressure,cloud_cover,is_day` +
    `&daily=sunrise,sunset&forecast_days=1&timezone=auto&timeformat=unixtime&wind_speed_unit=ms`, { timeout: 8000 });
  const c = r.data?.current || {};
  const [main, description, icon] = WMO(c.weather_code);
  return {
    coord: { lat, lon }, name, cod: 200, timezone: r.data?.utc_offset_seconds ?? 0,
    weather: [{ main, description, icon: icon + (c.is_day === 0 ? "n" : "d") }],
    main: { temp: c.temperature_2m, feels_like: c.apparent_temperature, humidity: c.relative_humidity_2m, pressure: c.surface_pressure != null ? Math.round(c.surface_pressure) : null },
    wind: { speed: c.wind_speed_10m, deg: c.wind_direction_10m }, clouds: { all: c.cloud_cover },
    sys: { country, sunrise: r.data?.daily?.sunrise?.[0] || null, sunset: r.data?.daily?.sunset?.[0] || null },
    _source: "open-meteo",
  };
}
async function omAqi(lat, lon) {
  const r = await axios.get(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=european_aqi,pm2_5,pm10`, { timeout: 8000 });
  const c = r.data?.current || {};
  const e = c.european_aqi;
  const aqi = e == null ? 3 : e <= 20 ? 1 : e <= 40 ? 2 : e <= 60 ? 3 : e <= 80 ? 4 : 5;
  return { aqi, pm25: c.pm2_5, pm10: c.pm10 };
}

// ── WEATHER ───────────────────────────────────────────────────
app.get("/weather", async (req, res) => {
  const { city } = req.query;
  try {
    const response = await axios.get(
      `https://api.openweathermap.org/data/2.5/weather?q=${encodeURIComponent(city)}&appid=${WEATHER_KEY}&units=metric`
    );
    return res.json(response.data);
  } catch (err) {
    try {
      const g = await omGeocode(city);
      if (g) return res.json(await omWeather(g.lat, g.lon, g.name, g.country));
    } catch {}
    res.status(500).json({ error: err.message });
  }
});

// ── AQI ───────────────────────────────────────────────────────
app.get("/aqi", async (req, res) => {
  try {
    const { lat, lon } = req.query;
    const labels = ["", "Good 🟢", "Fair 🟡", "Moderate 🟠", "Poor 🔴", "Very Poor 🟣"];
    try {
      const r = await axios.get(`https://api.openweathermap.org/data/2.5/air_pollution?lat=${lat}&lon=${lon}&appid=${WEATHER_KEY}`);
      const aqi = r.data.list[0];
      return res.json({ aqi: aqi.main.aqi, label: labels[aqi.main.aqi], pm25: aqi.components.pm2_5, pm10: aqi.components.pm10 });
    } catch {
      const a = await omAqi(lat, lon);
      return res.json({ ...a, label: labels[a.aqi], _source: "open-meteo" });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GEOCODE ───────────────────────────────────────────────────
app.get("/geocode", async (req, res) => {
  try {
    const { city } = req.query;
    try {
      const r = await axios.get(`https://api.openweathermap.org/geo/1.0/direct?q=${encodeURIComponent(city)}&limit=1&appid=${WEATHER_KEY}`);
      return res.json(r.data[0] || null);
    } catch {
      return res.json(await omGeocode(city));
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DRIVE TIME ────────────────────────────────────────────────
app.get("/drive-time", async (req, res) => {
  try {
    const { from, to } = req.query;
    const GKEY = process.env.GOOGLE_PLACES_KEY;
    const response = await axios.get(
      `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(from)}&destinations=${encodeURIComponent(to)}&mode=driving&language=en&key=${GKEY}`
    );
    const el = response.data.rows?.[0]?.elements?.[0];
    if (el?.status === "OK") {
      res.json({
        duration: el.duration.text,
        distance: el.distance.text,
        durationSeconds: el.duration.value,
        distanceMeters: el.distance.value,
      });
    } else {
      res.json({ error: "Route not found", status: el?.status });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── NEARBY AIRPORTS ───────────────────────────────────────────
app.get("/nearby-airports", async (req, res) => {
  try {
    const { lat, lng, limit = 5 } = req.query;
    const userLat = parseFloat(lat);
    const userLng = parseFloat(lng);
    if (airportsCache.length === 0) await loadAirports();
    const withDistance = airportsCache
      .filter(a => a.iata && a.iata.length === 3)
      .map(a => {
        const dLat = (parseFloat(a.lat) - userLat) * Math.PI / 180;
        const dLng = (parseFloat(a.lng) - userLng) * Math.PI / 180;
        const x = Math.sin(dLat/2)**2 + Math.cos(userLat*Math.PI/180)*Math.cos(a.lat*Math.PI/180)*Math.sin(dLng/2)**2;
        const dist = Math.round(6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x)));
        return { ...a, distance: dist };
      })
      .filter(a => !isNaN(a.distance) && a.distance < 300)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, parseInt(limit));
    res.json({ airports: withDistance });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── CITY PHOTO ────────────────────────────────────────────────
// Fully dynamic — no hardcoded list. Works for ANY airport in the world.
// Strategy: try progressively broader queries until we get a result.
app.get("/city-photo", async (req, res) => {
  try {
    const { city, iata, country } = req.query;
    const PEXELS_KEY = process.env.PEXELS_KEY;
    if (!PEXELS_KEY) return res.status(500).json({ url: null, error: "No Pexels key" });

    // Build a list of search queries from most specific → most generic
    const queries = [];
    if (city && country) queries.push(`${city} ${country} skyline`);
    if (city)            queries.push(`${city} city skyline`);
    if (city)            queries.push(`${city} landmark`);
    if (city)            queries.push(`${city} travel`);
    if (country)         queries.push(`${country} travel landscape`);

    for (const q of queries) {
      const pexelsRes = await axios.get(
        `https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=5&orientation=landscape`,
        { headers: { Authorization: PEXELS_KEY } }
      );
      const photos = pexelsRes.data?.photos || [];
      if (photos.length) {
        const url = photos[0].src?.large2x || photos[0].src?.large || photos[0].src?.original;
        res.set("Cache-Control", "public, max-age=604800"); // cache 7 days in CDN/browser
        return res.json({ url });
      }
    }

    res.status(404).json({ url: null });
  } catch (error) {
    res.json({ url: null, error: error.message });
  }
});

// ── AIRLINE LOGO PROXY ────────────────────────────────────────
// images.kiwi.com sends no CORS header, so the app cannot read a logo into a share image. Same bytes, with CORS and a long cache.
const _logoCache = new Map();
app.get("/airline-logo/:code", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(code)) return res.status(400).end();
  try {
    let buf = _logoCache.get(code);
    if (!buf) {
      const r = await axios.get(`https://images.kiwi.com/airlines/128x128/${code}.png`, { responseType: "arraybuffer", timeout: 8000 });
      buf = Buffer.from(r.data);
      if (_logoCache.size > 400) _logoCache.clear();
      _logoCache.set(code, buf);
    }
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=2592000");
    res.send(buf);
  } catch {
    res.status(404).end();
  }
});

// ── COUNTRY PHOTOS ────────────────────────────────────────────
app.get('/country-photos', async (req, res) => {
  const { country } = req.query;
  if (!country) return res.status(400).json({ error: 'country required' });
  try {
    const query = encodeURIComponent(`${country} landmark travel`);
    const response = await fetch(
      `https://api.pexels.com/v1/search?query=${query}&per_page=4&orientation=landscape`,
      { headers: { Authorization: process.env.PEXELS_KEY } }
    );
    const data = await response.json();
    const photos = (data.photos || []).map(p => ({
      url: p.src.large,
      thumb: p.src.medium,
      photographer: p.photographer,
      alt: p.alt,
    }));
    res.json({ photos });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── EXTRACT FLIGHT (AI) ───────────────────────────────────────
app.post("/extract-flight", async (req, res) => {
  try {
    const { subject, from, body } = req.body;
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model: "claude-haiku-4-5-20251001",
        max_tokens: 1000,
        messages: [{ role: "user", content: `You extract flight booking data from airline emails. Extract ALL flights found - if email has multiple flights return a JSON array.

Subject: ${subject}
From: ${from}
Body: ${body}

IMPORTANT RULES:
- IndiGo emails use city names - convert to IATA: Mumbai=BOM, Delhi=DEL, Bangalore=BLR, Hyderabad=HYD, Chennai=MAA, Kolkata=CCU, Ahmedabad=AMD, Kochi=COK, Goa=GOI, Jaipur=JAI, Lucknow=LKO, Amritsar=ATQ, Chandigarh=IXC, Pune=PNQ, Vadodara=BDQ
- Saudia emails may be in Arabic - still extract flight data
- Look for PNR codes, booking references, e-ticket numbers
- For round trips extract BOTH flights as array
- Dates may be in any format - convert to YYYY-MM-DD
- Even old emails from 2013, 2014, 2015 - still extract

Return ONLY JSON, no markdown. Single flight:
{"flightNumber":"6E456","from":"DEL","to":"BOM","fromCity":"Delhi","toCity":"Mumbai","date":"2019-05-10","seat":"12A","airline":"IndiGo","departure":"06:00","arrival":"08:10","pnr":"ABCDEF","terminal":"3","class":"Economy"}

ALSO extract these when visible:
- pnr: the 5-6 character booking reference / PNR / confirmation code (look near "PNR:", "Booking ref:", "Confirmation:", "Reservation:", "PNR Code:")
- terminal: terminal number/letter (e.g. "3", "T2", "B")
- class: cabin class (Economy / Business / First / Premium Economy)
Use null if any of these is not visible.

Multiple flights as array:
[{"flightNumber":"6E456","from":"DEL","to":"BOM","fromCity":"Delhi","toCity":"Mumbai","date":"2019-05-10","seat":"12A","airline":"IndiGo","departure":"06:00","arrival":"08:10","pnr":"ABCDEF","class":"Economy"},{"flightNumber":"6E457","from":"BOM","to":"DEL","fromCity":"Mumbai","toCity":"Delhi","date":"2019-05-15","seat":"14B","airline":"IndiGo","departure":"09:00","arrival":"11:10","pnr":"ABCDEF","class":"Economy"}]

Skip: OTP emails, miles/rewards, lounge invites, promotional offers, flight status updates.
If no booking found return: null` }]
      },
      {
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_KEY,
          "anthropic-version": "2023-06-01",
        }
      }
    );
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── GMAIL EMAILS ──────────────────────────────────────────────
app.post("/gmail-emails", async (req, res) => {
  try {
    const { accessToken, afterDate } = req.body;
    if (!accessToken) return res.status(400).json({ error: "No access token" });

    const GMAIL_AIRLINE_DOMAINS = [
      // ── Middle East ────────────────────────────────────────────────
      "saudia.com", "notification.saudia.com", "flynas.com", "flyadeal.com",
      "emirates.com", "emirates.email", "etihad.com", "flydubai.com",
      "gulfair.com", "kuwaitairways.com", "omanair.com",
      "qatarairways.com", "airarabia.com", "jazeeraairways.com",
      "royaljordanian.com",
      // ── India ──────────────────────────────────────────────────────
      "airindia.in", "airindia.com",
      "goindigo.in", "customer.goindigo.in", "indigoindia.com",
      "spicejet.com", "goair.in", "jetairways.com",
      "airvistara.com", "vistara.com",
      "travel-akasaair.in", "akasaair.com", "ixigo.com",
      "starair.in", "alliedairways.com",
      // ── Southeast Asia ─────────────────────────────────────────────
      "flyscoot.com", "itinerary.flyscoot.com",
      "airasia.com", "airasiago.com",
      "thaiairways.com", "malaysiaairlines.com",
      "singaporeair.com", "krisflyer.com",
      "vietnamairlines.com", "vietjetair.com", "cebupacificair.com",
      "philippineairlines.com", "biman-airlines.com", "garuda-indonesia.com",
      "lionair.co.id", "batikair.com", "jetstar.com",
      // ── Northeast Asia ─────────────────────────────────────────────
      "cathaypacific.com", "cathaypac.com",
      "koreanair.com", "flyasiana.com",
      "ana.co.jp", "jal.com", "jal.co.jp",
      "chinaairlines.com", "china-airlines.com",
      "airchina.com", "csair.com",
      // ── Europe ─────────────────────────────────────────────────────
      "turkishairlines.com", "thy.com",
      "lufthansa.com", "swiss.com", "austrian.com", "brussels-airlines.com",
      "ba.com", "british-airways.com",
      "airfrance.fr", "airfrance.com", "klm.com",
      "iberia.com", "vueling.com", "ryanair.com", "easyjet.com",
      "wizzair.com", "norwegian.com", "finnair.com",
      "sas.se", "flysas.com", "aerlingus.com",
      "tap.pt", "alitalia.com", "ita-airways.com",
      "aeromexico.com", "aeroflot.com",
      // ── Africa ─────────────────────────────────────────────────────
      "egyptair.com", "ethiopianairlines.com",
      "kenya-airways.com", "flykenya.com",
      "rwandair.com", "flysaa.com", "airmauritius.com",
      "royalairmaroc.com", "tunisair.com",
      // ── Americas ───────────────────────────────────────────────────
      "united.com", "ual.com",
      "delta.com", "deltavacations.com",
      "aa.com", "e.aa.com", "americanairlines.com",
      "alaskaair.com", "alaskaairlines.com",
      "southwest.com", "luv.southwest.com",
      "jetblue.com", "spirit.com", "frontier.com",
      "hawaiianair.com", "hawaiianairlines.com",
      "aircanada.ca", "aircanada.com", "westjet.com",
      "latam.com", "avianca.com",
      "azul.com.br", "voegol.com.br",
      // ── Oceania ────────────────────────────────────────────────────
      "qantas.com", "virginaustralia.com", "airnewzealand.com",
      "fijiairways.com",
    ];

    // Optional incremental sync — if afterDate is provided (epoch ms or YYYY/MM/DD),
    // Gmail filters to only emails received after that point. Massively reduces
    // API calls + AI costs on subsequent syncs.
    let dateFilter = "";
    if (afterDate) {
      let g;
      if (typeof afterDate === "number") {
        const d = new Date(afterDate);
        g = `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
      } else {
        g = String(afterDate).replace(/-/g, "/");
      }
      dateFilter = ` after:${g}`;
    }

    // ── Gmail query — keep PERMISSIVE so we don't miss legit booking emails ──
    // We intentionally do NOT filter by subject here. Subject filters at the
    // Gmail level risk missing valid bookings:
    //   - Saudia notifications often arrive in Arabic ("تأكيد الحجز")
    //   - IndiGo subjects vary ("Your e-ticket", "Trip details", "Booked!")
    //   - Some airlines use ticket numbers as subject ("EK203 - 25 Dec")
    //   - Forwarded bookings start with "Fwd:"
    // Frontend has BOOKING_KEYWORDS + SKIP_KEYWORDS filters that work on the
    // full subject+body text — those are battle-tested. Keep that as the
    // smart filter layer; let Gmail return broad results.
    const query = GMAIL_AIRLINE_DOMAINS.map(d => `from:${d}`).join(" OR ") + dateFilter;

    // ── Cap message count — protects against frequent flyers with 10k+ emails ─
    // Render Starter has a 90-sec request timeout. Even with parallel fetching,
    // 500+ emails risks timeout. 200 is a safe cap; users can re-sync for more.
    const MAX_MESSAGES = 200;
    let allMessages = [];
    let pageToken = null;

    do {
      const remaining = MAX_MESSAGES - allMessages.length;
      if (remaining <= 0) break;
      const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(remaining, 100)}${pageToken ? `&pageToken=${pageToken}` : ""}`;
      const searchRes = await axios.get(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      const msgs = searchRes.data.messages || [];
      allMessages = [...allMessages, ...msgs].slice(0, MAX_MESSAGES);
      pageToken = searchRes.data.nextPageToken || null;
    } while (pageToken && allMessages.length < MAX_MESSAGES);

    if (!allMessages.length) return res.json({ emails: [], total: 0, capped: false });

    // ── Parallel fetch — 10 emails at a time. Was 1-at-a-time = sequential. ──
    // 200 emails at 600ms each = 120 sec sequential (timeout). With parallel
    // batches of 10: 200/10 × 600ms = 12 sec. 10x faster, well under timeout.
    async function fetchOneEmail(msg) {
      try {
        const detail = await axios.get(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`,
          { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 8000 }
        );
        const headers = detail.data.payload?.headers || [];
        const subject = headers.find(h => h.name === "Subject")?.value || "";
        const from = headers.find(h => h.name === "From")?.value || "";
        const date = headers.find(h => h.name === "Date")?.value || "";

        let body = "";
        const allParts = [];
        function collectParts(payload) {
          if (!payload) return;
          if (payload.parts) payload.parts.forEach(collectParts);
          else allParts.push(payload);
          if (payload.body?.data) allParts.push(payload);
        }
        collectParts(detail.data.payload);

        for (const part of allParts) {
          if (part?.mimeType === "text/plain" && part?.body?.data) {
            body = Buffer.from(part.body.data, "base64").toString("utf-8").slice(0, 3000);
            break;
          }
        }
        if (!body) {
          for (const part of allParts) {
            if (part?.mimeType === "text/html" && part?.body?.data) {
              const html = Buffer.from(part.body.data, "base64").toString("utf-8");
              body = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 3000);
              break;
            }
          }
        }
        if (!body && detail.data.payload?.body?.data) {
          body = Buffer.from(detail.data.payload.body.data, "base64").toString("utf-8").slice(0, 3000);
        }
        return { id: msg.id, subject, from, body, date };
      } catch { return null; }
    }

    const emails = [];
    const BATCH_SIZE = 10;
    for (let i = 0; i < allMessages.length; i += BATCH_SIZE) {
      const chunk = allMessages.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(chunk.map(fetchOneEmail));
      for (const r of results) if (r) emails.push(r);
    }

    res.json({
      emails,
      total: emails.length,
      capped: allMessages.length >= MAX_MESSAGES,
    });
  } catch (err) {
    // Surface the REAL Gmail API error so the user/frontend can see what's wrong.
    // 403 from Gmail usually means: insufficient scope, Gmail API disabled, or
    // user not in OAuth consent screen test users list. Generic 500 hid this.
    const gErr = err?.response?.data?.error;
    const status = err?.response?.status || 500;
    const msg = gErr?.message
      || (typeof gErr === "string" ? gErr : null)
      || err?.message
      || "Unknown error";
    console.error("gmail-emails error:", status, JSON.stringify(gErr || err?.message));
    res.status(status === 403 ? 403 : 500).json({
      error: msg,
      reason: gErr?.errors?.[0]?.reason || null,
      status,
    });
  }
});

// ── GMAIL EXCHANGE CODE FOR REFRESH TOKEN ─────────────────────
app.post("/gmail-exchange-code", async (req, res) => {
  try {
    const { code, redirectUri } = req.body;
    if (!code) return res.status(400).json({ error: "No code" });
    const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
    const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
    if (!CLIENT_ID || !CLIENT_SECRET) return res.status(500).json({ error: "Google credentials not configured" });
    const r = await axios.post("https://oauth2.googleapis.com/token", {
      code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      redirect_uri: redirectUri || "postmessage",
      grant_type: "authorization_code",
    });
    res.json({ refreshToken: r.data.refresh_token, accessToken: r.data.access_token });
  } catch (err) {
    console.error("gmail-exchange-code error:", err?.response?.data || err.message);
    res.status(500).json({ error: err?.response?.data?.error_description || err.message });
  }
});

// ── GMAIL AUTO-SYNC (uses refresh token) ──────────────────────
app.post("/gmail-auto-sync", async (req, res) => {
  try {
    const { refreshToken, afterDate } = req.body;
    if (!refreshToken) return res.status(400).json({ error: "No refresh token" });
    const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
    const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
    if (!CLIENT_ID || !CLIENT_SECRET) return res.status(500).json({ error: "Google credentials not configured" });
    // Exchange refresh token for fresh access token
    const r = await axios.post("https://oauth2.googleapis.com/token", {
      refresh_token: refreshToken, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      grant_type: "refresh_token",
    });
    const accessToken = r.data.access_token;
    if (!accessToken) return res.status(401).json({ error: "Could not refresh token" });
    // Forward to existing gmail-emails logic by calling internally
    req.body.accessToken = accessToken;
    req.body.afterDate = afterDate;
    // Re-use the gmail-emails handler logic — just return the emails
    res.json({ accessToken, ok: true });
  } catch (err) {
    console.error("gmail-auto-sync error:", err?.response?.data || err.message);
    res.status(401).json({ error: "Token refresh failed — user needs to reconnect Gmail" });
  }
});

// ── NYLAS EMAILS ──────────────────────────────────────────────
app.post("/nylas-emails", async (req, res) => {
  try {
    const { grantId } = req.body;
    const NYLAS_KEY = process.env.NYLAS_API_KEY;
    let allEmails = [];
    let cursor = null;
    let pageCount = 0;

    do {
      const url = cursor
        ? `https://api.us.nylas.com/v3/grants/${grantId}/messages?limit=500&page_token=${cursor}`
        : `https://api.us.nylas.com/v3/grants/${grantId}/messages?limit=500`;
      const response = await axios.get(url, { headers: { Authorization: `Bearer ${NYLAS_KEY}` } });
      if (response.data?.data?.length > 0) {
        const airlineEmails = response.data.data.filter(m => {
          const fromEmail = (m.from?.[0]?.email || "").toLowerCase();
          return AIRLINE_DOMAINS.some(domain => fromEmail.includes(domain));
        });
        allEmails = [...allEmails, ...airlineEmails];
      }
      cursor = response.data?.next_cursor || null;
      pageCount++;
      if (pageCount >= 10) break;
    } while (cursor);

    const seen = new Set();
    allEmails = allEmails.filter(m => { if (seen.has(m.id)) return false; seen.add(m.id); return true; });
    const formatted = allEmails.map(m => ({
      id: m.id,
      subject: m.subject || "",
      from: m.from?.[0]?.email || "",
      body: m.body ? m.body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 2000) : "",
      date: m.date,
    }));
    res.json({ emails: formatted, total: formatted.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── TRIP PLAN ─────────────────────────────────────────────────
// Same request → same plan for 7 days, so a popular city answers at once instead of ~20 s of AI.
// Apps with other languages send `lang`; the AI writes its sentences in it, the app keeps reading the same keys.
const AI_LANG = { es: "Spanish", fr: "French", pt: "Brazilian Portuguese", zh: "Simplified Chinese", ar: "Arabic" };
const inLang = (lang, keep = "") => (AI_LANG[lang] ? `\nWrite all human-readable text values in ${AI_LANG[lang]}. Keep every JSON key in English.${keep}` : "");

const tripPlanCache = new Map();
const TRIP_PLAN_TTL = 7 * 24 * 3600 * 1000;
app.post("/trip-plan", async (req, res) => {
  try {
    const { destination, fromCity, duration, month, budget, tripType } = req.body;
    const planKey = [destination, fromCity, duration, month, budget, tripType, req.body.passport, AI_LANG[req.body.lang] ? req.body.lang : ""].map((x) => String(x || "").trim().toLowerCase()).join("|");
    const hit = tripPlanCache.get(planKey);
    if (hit && Date.now() - hit.at < TRIP_PLAN_TTL) return res.json(hit.data);
    // Apps from 2.14 send the traveller's country; older ones don't, and keep the old Saudi/GCC wording.
    const passport = String(req.body.passport || "").replace(/[^A-Za-z .'-]/g, "").trim().slice(0, 40);
    const visaFor = passport ? `a ${passport} passport holder, 1-2 lines, end with: check the official embassy site before booking` : "Saudi/GCC passport";
    const prompt = `You are an expert travel planner. Destination: ${destination}, From: ${fromCity}, Duration: ${duration}, Month: ${month}, Budget: ${budget}, Trip type: ${tripType}. Return ONLY valid JSON no markdown: {"destination":"city","country":"country","tagline":"inspiring tagline","description":"2-3 human inspiring lines","weather":"weather in ${month}","visa":"visa info for ${visaFor}","currency":"local currency name and symbol only like AED, THB, GBP","language":"local language and 2 useful phrases","timezone":"UTC offset","bestTime":"is ${month} good and why","travelVibe":"Relax/Adventure/Luxury/City Life","estimatedBudget":{"flightLocal":"price range in local currency with symbol","hotelPerNight":"price per night in local currency with symbol","dailySpend":"daily spend in local currency with symbol","totalTrip":"total trip estimate in local currency with symbol"},"attractions":[{"name":"name","desc":"1 line","emoji":"emoji","type":"must-see"},{"name":"name","desc":"1 line","emoji":"emoji","type":"hidden-gem"},{"name":"name","desc":"1 line","emoji":"emoji","type":"food"},{"name":"name","desc":"1 line","emoji":"emoji","type":"activity"},{"name":"name","desc":"1 line","emoji":"emoji","type":"must-see"}],"nearbyDestinations":[{"city":"city","country":"country","emoji":"emoji","reason":"why visit"},{"city":"city","country":"country","emoji":"emoji","reason":"why"},{"city":"city","country":"country","emoji":"emoji","reason":"why"}],"hotelAreas":["area1","area2","area3"],"foodMustTry":["dish1","dish2","dish3"],"packingList":{"essential":["item1","item2","item3"],"clothing":["item1","item2","item3"],"documents":["item1","item2"]},"dayPlan":[{"day":1,"title":"Arrival","activities":["act1","act2","act3"]},{"day":2,"title":"Explore","activities":["act1","act2","act3"]},{"day":3,"title":"Hidden Gems","activities":["act1","act2","act3"]}],"tips":["tip1","tip2","tip3"],"moodTips":{"Relax":["destination specific relax tip1","tip2","tip3"],"Adventure":["destination specific adventure tip1","tip2","tip3"],"Budget":["destination specific budget tip1","tip2","tip3"],"Luxury":["destination specific luxury tip1","tip2","tip3"]}}`;
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      { model: "claude-haiku-4-5-20251001", max_tokens: 4096, messages: [{ role: "user", content: prompt + inLang(req.body.lang, ' Keep "destination", "country" and "currency" in English, and add a boolean "visaEasy" (true if visa-free, visa on arrival or e-visa).') }] },
      { headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" }, timeout: 45000 }
    );
    const text = response.data.content[0].text;
    const clean = text.replace(/```json\n?|```\n?/g, "").trim();
    const planData = JSON.parse(clean);
    tripPlanCache.set(planKey, { at: Date.now(), data: planData });
    if (tripPlanCache.size > 400) tripPlanCache.delete(tripPlanCache.keys().next().value);   // drop the oldest
    res.json(planData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── KEEP-ALIVE (prevents Render cold starts) ──────────────────
// Render Starter spins down after 15 min idle. This endpoint lets
// the frontend ping us before the user submits a heavy request.
app.get("/ping", (req, res) => res.json({ ok: true, ts: Date.now() }));

// ── TRAVEL DNA ────────────────────────────────────────────────
app.post("/travel-dna", async (req, res) => {
  try {
    const { stats } = req.body;
    const prompt = `You are a witty, poetic travel personality analyzer. Based on this traveler's real flight data, create their unique Travel DNA profile.

FLIGHT DATA:
- Total flights: ${stats.totalFlights}
- Total km: ${stats.totalKm}
- Countries visited: ${stats.countries.join(", ")}
- Top airline: ${stats.topAirline} (${stats.topAirlineCount} flights)
- Second airline: ${stats.secondAirline || "none"}
- Most flown route: ${stats.topRoute}
- Average flight distance: ${stats.avgKm} km
- Favorite day to fly: ${stats.favoriteDay}
- Favorite month: ${stats.favoriteMonth}
- Short haul % (under 1500km): ${stats.shortHaulPct}%
- Long haul % (over 5000km): ${stats.longHaulPct}%
- Years flying: ${stats.yearsFlying}
- Most visited city: ${stats.topCity}
- Total days in air: ${stats.daysInAir}

Return ONLY valid JSON, no markdown:
{"title":"THE GULF NOMAD","subtitle":"Short-Haul Royalty","poem":["Line 1 poetic max 8 words","Line 2 poetic max 8 words","Line 3 poetic max 8 words","Line 4 poetic max 8 words"],"traits":[{"emoji":"🕐","label":"Thursday Night Flyer","detail":"34% of flights"},{"emoji":"🛫","label":"Short Haul Addict","detail":"avg 892 km"},{"emoji":"🔁","label":"Route Loyalist","detail":"RUH↔BOM x 12"},{"emoji":"✈️","label":"Saudia Faithful","detail":"81 flights 38%"},{"emoji":"🌍","label":"Gulf Resident","detail":"68% GCC routes"}],"dnaScores":{"Loyalty":78,"Adventure":42,"Distance":18,"Frequency":91,"Explorer":35},"funFact":"One surprising funny insight in 1 sentence"}`;
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      { model: "claude-haiku-4-5-20251001", max_tokens: 1000, messages: [{ role: "user", content: prompt + inLang(req.body.lang) }] },
      { headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" } }
    );
    const text = response.data.content[0].text;
    const clean = text.replace(/```json\n?|```\n?/g, "").trim();
    res.json(JSON.parse(clean));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── RATE LIMIT TRACKER ────────────────────────────────────────
// When an API returns 429/403 (rate limited / forbidden), pause it
// for a cooldown period to avoid burning quota uselessly.
const rateLimited = {};
function isRateLimited(api) {
  return rateLimited[api] && Date.now() < rateLimited[api];
}
function markRateLimited(api, hours = 24) {
  rateLimited[api] = Date.now() + hours * 3600000;
  console.log(`⚠️  ${api} rate limited — pausing for ${hours}h`);
}

// ── FLIGHT INFO FALLBACK HELPERS ──────────────────────────────
// Convert minutes → "H:MM" string used by frontend
function minsToHHMM(mins) {
  if (!mins || mins <= 0) return "";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}

// Build empty/default result shape so frontend never crashes on missing fields
function emptyResult(fn) {
  return {
    found: true,
    flightNumber: fn, callSign: "", airline: "", airlineIata: "", airlineIcao: "",
    from: "", fromIcao: "", fromCity: "", fromName: "",
    fromTerminal: "", fromGate: "", fromCheckInDesk: "", fromRunway: "",
    to: "", toIcao: "", toCity: "", toName: "",
    toTerminal: "", toGate: "", toRunway: "", baggageBelt: "",
    aircraft: "", aircraftReg: "",
    distanceKm: 0, flightTime: "",
    scheduledDep: "", scheduledDepUtc: "", scheduledArr: "", scheduledArrUtc: "",
    revisedDep: "", revisedDepUtc: "", revisedArr: "", revisedArrUtc: "",
    predictedDep: "", predictedArr: "",
    actualDep: "", actualDepUtc: "", actualArr: "", actualArrUtc: "",
    status: "", codeshareStatus: "", delayMinutes: 0, isCargo: false,
    _source: "",
  };
}

// AirLabs "*_utc" fields are "YYYY-MM-DD HH:MM" in UTC with no zone marker. The app parses a marker-less string as the PHONE's local time, so on a
// UTC+3 phone a 10:55 departure (07:55 UTC) read as 07:55 local, i.e. already departed, and the arrival as already landed. Give them an explicit Z.
function asUtcIso(s) {
  const v = String(s || "");
  return /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(v) ? v.replace(" ", "T") + (v.length <= 16 ? ":00" : "") + "Z" : v;
}

// AirLabs SCHEDULES endpoint — has terminal/gate/baggage on paid tiers
async function fetchAirLabsSchedule(fn, date) {
  const key = process.env.AIRLABS_API_KEY;
  if (!key) return null;
  if (isRateLimited("airlabs-schedule")) return null;
  try {
    const r = await axios.get(
      `https://airlabs.co/api/v9/schedules?flight_iata=${fn}&api_key=${key}`,
      { timeout: 8000 }
    );
    // AirLabs returns errors in body even on 200 (free tier blocks /schedules)
    if (r.data?.error) {
      const code = r.data.error.code || "";
      if (String(code).includes("plan") || String(code).includes("forbidden")) {
        markRateLimited("airlabs-schedule", 168); // 7 days — free tier doesn't allow this
      }
      return null;
    }
    const arr = r.data?.response;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    let f = arr[0];
    if (date) {
      // A dated lookup must only answer with THAT day's departure. Falling back to arr[0] (the next flight AirLabs
      // happens to list, e.g. today's 16:00) made tomorrow's 10:55 flight show today's times, gate and boarding.
      const m = arr.find(x => (x.dep_time || "").startsWith(date));
      if (!m) return null;
      f = m;
    }
    const out = emptyResult(fn);
    out.flightNumber = f.flight_iata || fn;
    out.callSign = f.flight_icao || "";
    out.airline = f.airline_name || "";
    out.airlineIata = f.airline_iata || "";
    out.airlineIcao = f.airline_icao || "";
    out.from = (f.dep_iata || "").toUpperCase();
    out.fromIcao = f.dep_icao || "";
    out.fromCity = f.dep_city || "";
    out.fromName = f.dep_name || "";
    out.fromTerminal = f.dep_terminal || "";
    out.fromGate = f.dep_gate || "";
    out.to = (f.arr_iata || "").toUpperCase();
    out.toIcao = f.arr_icao || "";
    out.toCity = f.arr_city || "";
    out.toName = f.arr_name || "";
    out.toTerminal = f.arr_terminal || "";
    out.toGate = f.arr_gate || "";
    out.baggageBelt = f.arr_baggage || "";
    out.aircraft = f.aircraft_icao || "";
    out.flightTime = minsToHHMM(f.duration);
    out.scheduledDep = f.dep_time || "";
    out.scheduledDepUtc = f.dep_time_utc ? asUtcIso(f.dep_time_utc) : "";
    out.scheduledArr = f.arr_time || "";
    out.scheduledArrUtc = f.arr_time_utc ? asUtcIso(f.arr_time_utc) : "";
    out.revisedDep = f.dep_estimated || "";
    out.revisedArr = f.arr_estimated || "";
    out.actualDep = f.dep_actual || "";
    out.actualArr = f.arr_actual || "";
    // Delayed / already-departed times need the same explicit-UTC form, or a phone in another time zone reads the local string as its own.
    out.revisedDepUtc = f.dep_estimated_utc ? asUtcIso(f.dep_estimated_utc) : "";
    out.revisedArrUtc = f.arr_estimated_utc ? asUtcIso(f.arr_estimated_utc) : "";
    out.actualDepUtc = f.dep_actual_utc ? asUtcIso(f.dep_actual_utc) : "";
    out.actualArrUtc = f.arr_actual_utc ? asUtcIso(f.arr_actual_utc) : "";
    out.status = f.status || "";
    out.delayMinutes = f.delayed || 0;
    out._source = "airlabs-schedule";
    return out;
  } catch (e) {
    const status = e.response?.status;
    if (status === 429 || status === 403) markRateLimited("airlabs-schedule", 24);
    console.log("AirLabs schedule error:", e.message);
    return null;
  }
}

// AirLabs real-time FLIGHT endpoint — works on free tier, gives live position
async function fetchAirLabsLive(fn) {
  const key = process.env.AIRLABS_API_KEY;
  if (!key) return null;
  if (isRateLimited("airlabs-live")) return null;
  try {
    const r = await axios.get(
      `https://airlabs.co/api/v9/flight?flight_iata=${fn}&api_key=${key}`,
      { timeout: 8000 }
    );
    const f = r.data?.response;
    if (!f || !f.flight_iata) return null;
    const out = emptyResult(fn);
    out.flightNumber = f.flight_iata || fn;
    out.callSign = f.flight_icao || "";
    out.airlineIata = f.airline_iata || "";
    out.airlineIcao = f.airline_icao || "";
    out.from = (f.dep_iata || "").toUpperCase();
    out.fromIcao = f.dep_icao || "";
    out.to = (f.arr_iata || "").toUpperCase();
    out.toIcao = f.arr_icao || "";
    out.aircraft = f.aircraft_icao || "";
    out.aircraftReg = f.reg_number || "";
    out.aircraftIcao24 = f.hex || "";
    out.status = f.status || "";
    out._source = "airlabs-live";
    return out;
  } catch (e) {
    const status = e.response?.status;
    if (status === 429 || status === 403) markRateLimited("airlabs-live", 24);
    console.log("AirLabs live error:", e.message);
    return null;
  }
}

// AviationStack — last resort fallback (HTTP only on free tier)
async function fetchAviationStack(fn, date) {
  const key = process.env.AVIATIONSTACK_KEY || API_KEY;
  if (!key) return null;
  if (isRateLimited("aviationstack")) return null;
  try {
    let url = `http://api.aviationstack.com/v1/flights?access_key=${key}&flight_iata=${fn}&limit=1`;
    if (date) url += `&flight_date=${date}`;
    const r = await axios.get(url, { timeout: 9000 });
    const data = r.data?.data;
    if (!Array.isArray(data) || data.length === 0) return null;
    const f = data[0];
    const out = emptyResult(fn);
    out.flightNumber = f.flight?.iata || fn;
    out.callSign = f.flight?.icao || "";
    out.airline = f.airline?.name || "";
    out.airlineIata = f.airline?.iata || "";
    out.airlineIcao = f.airline?.icao || "";
    out.from = (f.departure?.iata || "").toUpperCase();
    out.fromIcao = f.departure?.icao || "";
    out.fromName = f.departure?.airport || "";
    out.fromTerminal = f.departure?.terminal || "";
    out.fromGate = f.departure?.gate || "";
    out.to = (f.arrival?.iata || "").toUpperCase();
    out.toIcao = f.arrival?.icao || "";
    out.toName = f.arrival?.airport || "";
    out.toTerminal = f.arrival?.terminal || "";
    out.toGate = f.arrival?.gate || "";
    out.baggageBelt = f.arrival?.baggage || "";
    out.aircraft = f.aircraft?.iata || "";
    out.aircraftReg = f.aircraft?.registration || "";
    out.scheduledDep    = f.departure?.scheduled || "";
    out.scheduledDepUtc = f.departure?.scheduled || ""; // AviationStack returns ISO UTC here
    out.scheduledArr    = f.arrival?.scheduled   || "";
    out.scheduledArrUtc = f.arrival?.scheduled   || ""; // ISO UTC from AviationStack
    out.revisedDep      = f.departure?.estimated || "";
    out.revisedDepUtc   = f.departure?.estimated || "";
    out.revisedArr      = f.arrival?.estimated   || "";
    out.revisedArrUtc   = f.arrival?.estimated   || "";
    out.actualDep       = f.departure?.actual    || "";
    out.actualDepUtc    = f.departure?.actual    || "";
    out.actualArr       = f.arrival?.actual      || "";
    out.actualArrUtc    = f.arrival?.actual      || "";
    out.status          = f.flight_status        || "";
    out.delayMinutes = f.departure?.delay || 0;
    out._source = "aviationstack";
    return out;
  } catch (e) {
    const status = e.response?.status;
    if (status === 429) markRateLimited("aviationstack", 1);
    console.log("AviationStack error:", e.message);
    return null;
  }
}


// ── ENRICHMENT: real departure / arrival times for a flight AeroDataBox lists with none ───
// Air India Express IX1097 / IX1069 (21 Dec): Google said "arrived late" (15 and 25 min), AeroDataBox had the legs but no actual or revised times,
// so we showed scheduled times and 0 delay. Once a flight should have landed and no actual arrival is known, ask AirLabs and AviationStack
// (dated, so another day's flight is never merged: the scheduled departure must agree within 45 min) and copy only the real times over.
async function enrichActualTimes(result, fn, date) {
  try {
    if (!result || result.found === false || result.actualArrUtc || result.actualArr) return result;
    const st = (s) => { const t = Date.parse(String(s || "").replace(" ", "T")); return Number.isFinite(t) ? t : null; };
    const arrRef = st(result.revisedArrUtc) || st(result.scheduledArrUtc), depSched = st(result.scheduledDepUtc);
    if (!arrRef || !depSched) return result;
    const since = Date.now() - arrRef;
    if (since < 20 * 60000 || since > 36 * 3600000) return result;          // only a flight that should have landed, and not an old one
    if (/cancel|divert/i.test(result.status || "")) return result;
    const d = date || String(result.scheduledDep || "").slice(0, 10) || new Date(depSched).toISOString().slice(0, 10);
    result._actualTried = true;                                              // one try per flight: a cached answer is not re-fetched for this again
    const [al, av] = await Promise.all([fetchAirLabsSchedule(fn, d).catch(() => null), fetchAviationStack(fn, d).catch(() => null)]);
    for (const src of [al, av]) {
      if (!src) continue;
      const sd = st(src.scheduledDepUtc);
      if (sd && Math.abs(sd - depSched) > 45 * 60000) continue;               // a different day's flight: never merge
      const gotArr = src.actualArrUtc || "";
      const gotDep = src.actualDepUtc || "";
      if (!gotArr && !gotDep && !src.revisedArrUtc) continue;
      if (gotDep && !result.actualDepUtc) result.actualDepUtc = gotDep;
      if (gotArr && !result.actualArrUtc) result.actualArrUtc = gotArr;
      if (src.revisedArrUtc && (!result.revisedArrUtc || result.revisedArrUtc === result.scheduledArrUtc)) result.revisedArrUtc = src.revisedArrUtc;
      const arrT = st(result.actualArrUtc) || st(result.revisedArrUtc), schedArr = st(result.scheduledArrUtc);
      if (arrT && schedArr && arrT - schedArr > 5 * 60000) result.delayMinutes = Math.max(Number(result.delayMinutes) || 0, Math.round((arrT - schedArr) / 60000));
      result._actualFrom = src._source || "fallback";
      if (result.actualArrUtc) break;
    }
  } catch (e) { console.log("enrichActualTimes error:", e.message); }
  return result;
}

// ── ENRICHMENT: fill missing distance/duration from AeroDataBox ───
async function enrichDistance(result) {
  if (!result || !result.from || !result.to) return result;
  if (result.distanceKm > 0 && result.flightTime) return result;
  try {
    const r = { data: await adbDistanceTime(result.from, result.to) };
    if (!result.distanceKm) result.distanceKm = Math.round(r.data?.greatCircleDistance?.km || 0);
    if (!result.flightTime) result.flightTime = r.data?.approxFlightTime || "";
  } catch (e) {
    console.log("enrichDistance error:", e.message);
  }
  return result;
}

// ── ENRICHMENT: fill missing schedule fields from another source ──
function mergeMissing(target, source) {
  if (!target || !source) return target;
  const fillable = [
    "airline","airlineIata","airlineIcao","callSign",
    "fromCity","fromName","fromTerminal","fromGate","fromCheckInDesk","fromRunway",
    "toCity","toName","toTerminal","toGate","toRunway","baggageBelt",
    "aircraft","aircraftReg",
    "scheduledDep","scheduledDepUtc","scheduledArr","scheduledArrUtc",
    "revisedDep","revisedDepUtc","revisedArr","revisedArrUtc",
    "actualDep","actualDepUtc","actualArr","actualArrUtc",
    "predictedDep","predictedArr",
  ];
  for (const k of fillable) {
    if (!target[k] && source[k]) target[k] = source[k];
  }
  if (!target.distanceKm && source.distanceKm) target.distanceKm = source.distanceKm;
  if (!target.flightTime && source.flightTime) target.flightTime = source.flightTime;
  if (!target.delayMinutes && source.delayMinutes) target.delayMinutes = source.delayMinutes;
  return target;
}

// ── OPENSKY: live aircraft position via OAuth2 ────────────────
// Token cached ~25 min. Used to enrich every flight result with
// liveLat / liveLng / liveAltFt / liveSpeedKph / liveHeading.
let openSkyToken = null;
let openSkyTokenExpiry = 0;

async function getOpenSkyToken() {
  if (openSkyToken && Date.now() < openSkyTokenExpiry) return openSkyToken;
  const clientId = process.env.OPENSKY_CLIENT_ID;
  const clientSecret = process.env.OPENSKY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  try {
    const r = await axios.post(
      "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token",
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 8000 }
    );
    openSkyToken = r.data.access_token;
    openSkyTokenExpiry = Date.now() + ((r.data.expires_in || 1800) - 60) * 1000;
    return openSkyToken;
  } catch (e) {
    console.log("OpenSky token error:", e.message);
    return null;
  }
}

// Match aircraft on OpenSky by callsign or icao24 hex
async function fetchOpenSkyPosition(callSign, icao24) {
  const token = await getOpenSkyToken();
  if (!token) return null;
  try {
    let url = "https://opensky-network.org/api/states/all";
    if (icao24) url += `?icao24=${icao24.toLowerCase()}`;
    const r = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 8000,
    });
    const states = r.data?.states;
    if (!Array.isArray(states) || states.length === 0) return null;

    // OpenSky state vector indexes:
    // [0]icao24 [1]callsign [2]country [3]time_pos [4]last_contact
    // [5]lng [6]lat [7]baro_alt [8]on_ground [9]velocity [10]heading [11]v_rate
    let match = null;
    if (callSign) {
      const cs = String(callSign).toUpperCase().replace(/\s/g, "");
      match = states.find(s => (s[1] || "").trim().toUpperCase() === cs);
    }
    if (!match && icao24) match = states[0];
    if (!match) return null;

    return {
      liveIcao24: match[0] || "",
      liveCallSign: (match[1] || "").trim(),
      liveLng: match[5] ?? null,
      liveLat: match[6] ?? null,
      liveAltMeters: match[7] ?? null,
      liveAltFt: match[7] != null ? Math.round(match[7] * 3.281) : null,
      liveOnGround: !!match[8],
      liveSpeedMs: match[9] ?? null,
      liveSpeedKph: match[9] != null ? Math.round(match[9] * 3.6) : null,
      liveHeading: match[10] ?? null,
      liveVerticalRate: match[11] ?? null,
      liveLastContact: match[4] ?? null,
    };
  } catch (e) {
    console.log("OpenSky fetch error:", e.message);
    return null;
  }
}

// ── ADSB.LOL: free community ADS-B feed (no key, costs NO API units) ─────────────────────────────────────────────
// Real aircraft position (lat/lon, baro altitude, ground speed, track, OAT). Used first; OpenSky stays as a fallback.
// Same field names as the OpenSky helper so everything downstream is unchanged.
async function fetchAdsbLolPosition(callSign, reg, icao24) {
  const cs = String(callSign || "").toUpperCase().replace(/\s/g, "");
  const tries = [];
  if (icao24) tries.push(`hex/${encodeURIComponent(String(icao24).toLowerCase())}`);
  if (cs) tries.push(`callsign/${encodeURIComponent(cs)}`);
  if (reg) tries.push(`reg/${encodeURIComponent(String(reg).toUpperCase())}`);
  for (const t of tries) {
    try {
      const r = await axios.get(`https://api.adsb.lol/v2/${t}`, { timeout: 6000 });
      const list = (r.data?.ac || []).filter((a) => a && a.lat != null && a.lon != null);
      if (!list.length) continue;
      const a = (t.startsWith("callsign") && list.find((x) => String(x.flight || "").trim().toUpperCase() === cs)) || list[0];
      const onGround = a.alt_baro === "ground";
      const altFt = typeof a.alt_baro === "number" ? Math.round(a.alt_baro) : 0;
      const gsKt = Number.isFinite(+a.gs) ? +a.gs : null;
      const seen = Number.isFinite(+a.seen_pos) ? +a.seen_pos : (Number.isFinite(+a.seen) ? +a.seen : 0);
      return {
        liveIcao24: a.hex || "",
        liveCallSign: String(a.flight || "").trim(),
        liveLat: +a.lat, liveLng: +a.lon,
        liveAltFt: altFt, liveAltMeters: Math.round(altFt / 3.281),
        liveOnGround: onGround,
        liveSpeedKph: gsKt != null ? Math.round(gsKt * 1.852) : null,
        liveSpeedMs: gsKt != null ? +(gsKt * 0.5144).toFixed(1) : null,
        liveHeading: Number.isFinite(+a.track) ? +a.track : (Number.isFinite(+a.true_heading) ? +a.true_heading : null),
        liveVerticalRate: Number.isFinite(+a.baro_rate) ? +(a.baro_rate * 0.00508).toFixed(1) : null,
        liveOatC: Number.isFinite(+a.oat) ? +a.oat : null,
        liveLastContact: Math.floor(Date.now() / 1000 - seen),
        liveFeed: "adsb.lol",
      };
    } catch (e) { /* try the next lookup */ }
  }
  return null;
}
// one upstream call per aircraft per 20 s, however many phones ask
const liveFix = (cs, reg, hex) => memo(`live:${cs || ""}|${reg || ""}|${hex || ""}`, 20000, () => fetchAdsbLolPosition(cs, reg, hex));

// Enrich any flight result with live position data
async function enrichLivePosition(result) {
  if (!result || result.found === false) return result;
  const cs = result.callSign
    || (result.airlineIcao && result.flightNumber
        ? result.airlineIcao + String(result.flightNumber).replace(/^[A-Z]+/i, "")
        : null);
  if (!cs && !result.aircraftIcao24 && !result.aircraftReg) return result;
  let live = await liveFix(cs, result.aircraftReg, result.aircraftIcao24);
  let feed = "adsb-lol";
  if (!live) { live = await fetchOpenSkyPosition(cs, result.aircraftIcao24); feed = "opensky"; }
  if (live) {
    // Only trust OpenSky telemetry when it describes an aircraft that is
    // actually flying RIGHT NOW. A reused callsign frequently matches a plane
    // that has already parked (on_ground, speed ~0) or a stale state vector
    // from hours ago — both produced nonsense like "0 KM/H · 1,486 FT" over a
    // live flight. Reject those; the app falls back to its flight-profile sim.
    const ageSec = live.liveLastContact != null
      ? Math.floor(Date.now() / 1000) - live.liveLastContact
      : null;
    const fresh = ageSec == null || ageSec <= 15 * 60;
    const airborne = !live.liveOnGround
      && !(live.liveSpeedKph != null && live.liveSpeedKph < 60)
      && !(live.liveAltFt != null && live.liveAltFt < 1000);
    const hasPos = live.liveLat != null && live.liveLng != null;
    if (fresh && airborne && hasPos) {
      Object.assign(result, live);
      result.liveAgeSec = ageSec;
      result._source = (result._source ? result._source + "+" : "") + feed;
    } else {
      result._openskyRejected = { ageSec, onGround: !!live.liveOnGround, speedKph: live.liveSpeedKph, altFt: live.liveAltFt };
    }
  }
  return result;
}

// ── FILL TIMES: copy actual/revised → scheduled if scheduled missing ──
// This ensures frontend always has SOMETHING to display (--:--  → real time)
function fillTimeFallback(result) {
  if (!result) return result;
  if (!result.scheduledDep) {
    result.scheduledDep = result.actualDep || result.revisedDep || result.predictedDep || "";
  }
  if (!result.scheduledDepUtc) {
    result.scheduledDepUtc = result.actualDepUtc || result.revisedDepUtc || result.scheduledDep || "";
  }
  if (!result.scheduledArr) {
    result.scheduledArr = result.actualArr || result.revisedArr || result.predictedArr || "";
  }
  if (!result.scheduledArrUtc) {
    result.scheduledArrUtc = result.actualArrUtc || result.revisedArrUtc || result.scheduledArr || "";
  }
  return result;
}

// ── INFER STATUS: backend safety net for misreported "Unknown" ────
// "2026-09-20 18:05+10:00" + 65 min → "2026-09-20 19:10+10:00" (keeps the offset).
function shiftIsoStr(str, mins) {
  const m = String(str || "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(Z|[+-]\d{2}:\d{2})$/);
  if (!m) return str;
  const off = m[4];
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:00${off}`);
  if (isNaN(t)) return str;
  let offMin = 0;
  if (off !== "Z") offMin = (off[0] === "-" ? -1 : 1) * (parseInt(off.slice(1, 3), 10) * 60 + parseInt(off.slice(4, 6), 10));
  const d = new Date(t + mins * 60000 + offMin * 60000);
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}${off}`;
}

// AeroDataBox often revises the DEPARTURE for a delay but leaves the arrival
// prediction equal to the schedule. A flight that leaves 65 min late doesn't
// land on time, so carry the departure delay onto the arrival estimate until the
// source publishes a real one. (Google/Cirium usually recovers a little en route,
// so this is a slightly conservative estimate, not a promise.)
function carryDelayToArrival(result) {
  if (!result || result._arrShifted) return;
  const delay = Number(result.delayMinutes) || 0;
  if (delay < 10 || result.actualArr || result.actualArrUtc || !result.scheduledArr) return;
  const noRealEstimate = !result.revisedArr || result.revisedArr === result.scheduledArr;
  if (!noRealEstimate) return;
  result.revisedArr = shiftIsoStr(result.scheduledArr, delay);
  if (result.scheduledArrUtc) result.revisedArrUtc = shiftIsoStr(result.scheduledArrUtc, delay);
  result._arrShifted = true;
}

function inferStatus(result) {
  if (!result) return result;
  require("./saneArrival").saneArrival(result);
  carryDelayToArrival(result);
  let lower = (result.status || "").toLowerCase();

  // ── CREDIBILITY GATE ──────────────────────────────────────────
  // A terminal / airborne status is only believable if we ALSO have at least
  // one real time for this flight. AirLabs' live /flight endpoint takes no date
  // param and returns the LAST-known state of that flight number — frequently
  // "landed" from a previous operating day — with every schedule field blank.
  // Passing that through showed "ARRIVED" on flights that hadn't even boarded
  // (e.g. new carriers like Riyadh Air that no date-aware source covers yet).
  const hasAnyTime = !!(
    result.scheduledDepUtc || result.scheduledDep ||
    result.scheduledArrUtc || result.scheduledArr ||
    result.actualDep || result.actualDepUtc || result.actualArr || result.actualArrUtc ||
    result.revisedDep || result.revisedArr
  );
  if (!hasAnyTime && /landed|arrived|active|en.?route|airborne|departed/.test(lower)) {
    console.log(`⚠️  Cleared unverifiable status "${result.status}" for ${result.flightNumber || "?"} (no schedule times)`);
    result.status = "";
    result._statusCleared = true;
    lower = "";
  }

  // Don't override clear final states
  if (lower.includes("cancelled") || lower.includes("diverted") || lower.includes("landed") || lower.includes("arrived")) {
    // A source can say "Arrived" with no real arrival time at all (Air India Express IX1097 / IX1069 on 21 Dec: Google said "arrived late",
    // we showed Arrived with 0 delay and only the scheduled times). Flag it so the app can say "time not confirmed" instead of implying on time.
    if (/landed|arrived/.test(lower) && !(result.actualArr || result.actualArrUtc)) result._noActualTimes = true;
    return result;
  }
  // Revised (estimated) arrival counts before the scheduled one: a flight whose revised arrival is still ahead has not landed, even when
  // its scheduled arrival passed long ago (this used to read scheduled only, so a delayed flight turned "Arrived" 30 min after its schedule).
  const arrIso = result.actualArr || result.actualArrUtc || result.revisedArrUtc || result.revisedArr || result.scheduledArrUtc || result.scheduledArr;
  const depIso = result.actualDep || result.actualDepUtc || result.scheduledDepUtc || result.scheduledDep;
  if (!arrIso) return result;
  try {
    const arrMs = new Date(String(arrIso).replace(" ", "T")).getTime();
    if (isNaN(arrMs)) return result;
    const now = Date.now();
    const minsAfterArr = (now - arrMs) / 60000;

    // Already landed >30 min ago → mark Arrived (frontend maps to "Landed").
    // With NO confirmed time from any source (no actual departure or arrival), the clock alone is a weak guess for a delayed flight:
    // wait 2 h after the (revised) arrival, and mark the answer as inferred so it is never treated as final.
    const confirmed = !!(result.actualArr || result.actualArrUtc || result.actualDep || result.actualDepUtc);
    if (minsAfterArr > (confirmed ? 30 : 120)) {
      result.status = "Arrived";
      if (!(result.actualArr || result.actualArrUtc)) { result._noActualTimes = true; if (!confirmed) result._arrivalInferred = true; }
      return result;
    }
    // Currently airborne (departed but not yet arrived) → "Active"
    if (depIso) {
      const depMs = new Date(String(depIso).replace(" ", "T")).getTime();
      if (!isNaN(depMs) && depMs < now && arrMs > now) {
        if (!result.status || lower === "unknown" || lower === "scheduled") {
          // The clock alone does not prove the plane left (Air India Express IX1280, 22 Dec: no source had a time, we said "Active" from 19:55
          // and the app drew it flying, but it took off at 21:02). With no actual departure and no live position, keep it "Scheduled" and flag it
          // for 75 min after the timetable; after that "Active" is a fair guess, still flagged as inferred.
          const hasDepEvidence = !!(result.actualDep || result.actualDepUtc || result.liveLat != null);
          const minsPast = (now - depMs) / 60000;
          if (!hasDepEvidence && minsPast < 75) { result.status = "Scheduled"; result._departureUnconfirmed = true; }
          else { result.status = "Active"; if (!hasDepEvidence) result._statusInferred = true; }
        }
      }
    }
  } catch (e) {}
  return result;
}

// ── FLIGHT INFO (AeroDataBox → AirLabs schedule → AviationStack → AirLabs live) ───
const flightCache = {};

// ── usage counters (in memory, reset on every Render restart) — answers "where did the quota go?" ──
/* AeroDataBox endpoint: RapidAPI by default. To move to the direct AeroDataBox API (or API.Market) change only environment variables, no code:
   ADB_BASE_URL = the API's base URL (no trailing slash), ADB_AUTH_HEADER = the header name its key goes in (e.g. "x-api-key"), AERODATABOX_KEY = the key. */
const ADB_BASE = (process.env.ADB_BASE_URL || "https://aerodatabox.p.rapidapi.com").replace(/\/+$/, "");
const adbHeaders = () => process.env.ADB_AUTH_HEADER ? { [process.env.ADB_AUTH_HEADER]: process.env.AERODATABOX_KEY } : { "X-RapidAPI-Key": process.env.AERODATABOX_KEY, "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com" };
const usage = { since: new Date().toISOString(), flightInfoReq: 0, cacheHit: 0, staleServed: 0, persistedServed: 0, persistedWrites: 0, lowQuotaSkips: 0, invalidSkips: 0, notFoundRecent: [], unitsRemaining: null, rateHeaders: null, adbCalls: 0, adbApproxUnits: 0, adb429: 0,
  fallbackRuns: 0, fallbackHit: 0, notFound: 0, byCaller: {} };
// ── shared AeroDataBox helpers ────────────────────────────────────────────────────────────────────────────────
// Every AeroDataBox call costs API units (Pro plan = 5,000 units/month, hard limit). So: (1) all calls go through
// adbGet, which refuses to call while the quota is exhausted and pauses 15 min on a 429; (2) data that rarely changes
// is memoised for hours/days, concurrent identical requests share one upstream call, and a stale value is served if
// the upstream fails.
const memoCache = new Map(), memoInflight = new Map();
async function memo(key, ttlMs, producer) {
  const hit = memoCache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.val;
  if (memoInflight.has(key)) return memoInflight.get(key);
  const p = (async () => {
    try {
      const val = await producer();
      memoCache.set(key, { ts: Date.now(), val });
      if (memoCache.size > 3000) memoCache.delete(memoCache.keys().next().value);   // keep memory bounded
      return val;
    } catch (e) {
      if (hit) return hit.val;                       // stale beats nothing
      throw e;
    } finally { memoInflight.delete(key); }
  })();
  memoInflight.set(key, p);
  return p;
}
// Last 40 flight numbers that found nothing (no user data), shown in /provider-status to tell typos from real gaps in coverage.
function noteNotFound(fn, date, why) {
  try { usage.notFoundRecent.unshift({ fn, date: date || null, why, at: new Date().toISOString() }); usage.notFoundRecent.length = Math.min(usage.notFoundRecent.length, 40); } catch {}
}
function alertBudget() {
  try {
    const left = usage.unitsRemaining, rs = Number(Object.entries(usage.rateHeaders || {}).find(([k]) => /unit/.test(k) && /reset/.test(k))?.[1]);
    if (left != null && Number.isFinite(rs) && rs > 0) return Math.max(40, Math.floor((left / Math.max(1, rs / 86400)) * 0.5));
  } catch {}
  // Direct Starter = 40,000 units/month (~1,300/day): the alert poller may use about half of a day's share. Unknown remaining
  // units (the direct API does not send them) therefore fall back to this daily allowance. Override with ADB_ALERT_UNITS_PER_DAY.
  return Number(process.env.ADB_ALERT_UNITS_PER_DAY) || (process.env.ADB_AUTH_HEADER ? 600 : 80);
}
const LOW_UNITS = 400;     // below this, keep the remaining units for core flight lookups only
// AeroDataBox allows ~1 request per second. The app fires several lookups at once (flight, airport, aircraft, delays) and the push
// poller shares the same key, so bursts used to earn a 429 — which then paused EVERY lookup for 15 min ("service is busy").
// Now every call takes a slot ≥ 1.1 s after the previous one, and a per-second 429 is retried once instead of pausing.
let adbNextSlot = 0;
// RapidAPI Pro allowed 1 request/s; the direct Starter plan allows 5/s, so the gap can shrink (override with ADB_MIN_GAP_MS).
const ADB_GAP_MS = Number(process.env.ADB_MIN_GAP_MS) || (process.env.ADB_AUTH_HEADER ? 300 : 1100);
async function adbPace() {
  const now = Date.now(), at = Math.max(now, adbNextSlot);
  adbNextSlot = at + ADB_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
async function adbGet(url, cfg = {}) {
  const { essential, _retried, ...axCfg } = cfg;
  if (isRateLimited("aerodatabox")) { const e = new Error("AeroDataBox paused (quota)"); e.paused = true; throw e; }
  if (!essential && usage.unitsRemaining != null && usage.unitsRemaining < LOW_UNITS) {
    usage.lowQuotaSkips++; const e = new Error("AeroDataBox units reserved for flight lookups"); e.paused = true; throw e;
  }
  usage.adbCalls++;
  await adbPace();
  try {
    const r = await axios.get(url, { ...axCfg, headers: adbHeaders() });
    try {   // RapidAPI reports the remaining quota in response headers — remember it
      const h = {}; for (const [k, v] of Object.entries(r.headers || {})) if (/^x-ratelimit|^ratelimit|credit|quota/i.test(k)) h[k.toLowerCase()] = v;
      if (Object.keys(h).length) {
        usage.rateHeaders = h;
        // Direct AeroDataBox also sends x-api-credits-remaining: that is the balance of the separate non-expiring
        // ADS-B credits (0 for a paid subscription), NOT the monthly units, so it must not drive the low-quota logic.
        const k = Object.keys(h).find((x) => /(unit|quota)/.test(x) && !/credit/.test(x) && /remaining/.test(x));
        if (k && Number.isFinite(+h[k])) usage.unitsRemaining = +h[k];
      }
    } catch {}
    return r;
  } catch (e) {
    if (e.response?.status === 429) {
      usage.adb429++;
      const msg = JSON.stringify(e.response?.data || "").toLowerCase();
      const quotaGone = /monthly|quota|plan limit|exceeded the/.test(msg) || (usage.unitsRemaining != null && usage.unitsRemaining <= 0);
      if (!quotaGone && !_retried) {                     // just too fast: wait a moment and try once more, no pause
        await new Promise((r) => setTimeout(r, 1500));
        return adbGet(url, { ...cfg, _retried: true });
      }
      markRateLimited("aerodatabox", quotaGone ? 3 : 0.05);   // real quota end → 3 h; still too fast → 3 min
    }
    throw e;
  }
}
// Route duration/distance never really changes → 30 days. Keeps the 1 call/second pacing for real calls only.
function adbDistanceTime(dep, arr, qs = "flightTimeModel=Standard") {
  return memo(`dt:${dep}-${arr}:${qs}`, 30 * 86400000, async () => {
    await new Promise((r) => setTimeout(r, 1100));
    return (await adbGet(`${ADB_BASE}/airports/iata/${dep}/distance-time/${arr}?${qs}`, { timeout: 8000, essential: true })).data;
  });
}

// ── persistent backup of flight-info answers (Firestore, survives Render restarts) ──────────────────────────────
// Used ONLY when every live source fails (quota exhausted, outage): the app then shows the last known data flagged
// _stale instead of "unavailable". Writes are throttled to one per flight every 20 min.
const persistedAt = new Map();
function persistFlight(key, data) {
  try {
    if (!firestoreAdmin.enabled() || !data || data.found === false) return;
    if (Date.now() - (persistedAt.get(key) || 0) < 20 * 60000) return;
    persistedAt.set(key, Date.now());
    usage.persistedWrites++;
    firestoreAdmin.cacheSet(key, data).catch((e) => console.log("persist failed:", e.message));
  } catch {}
}
async function persistedFlight(key, maxAgeMs) {
  try {
    if (!firestoreAdmin.enabled()) return null;
    const d = await firestoreAdmin.cacheGet(key);
    if (!d || !d.json || Date.now() - d.ts > maxAgeMs) return null;
    return { ...JSON.parse(d.json), _stale: true, _persisted: true, _ageMin: Math.round((Date.now() - d.ts) / 60000) };
  } catch { return null; }
}

app.get("/provider-status", (req, res) => {
  try { usage.alertBudgetToday = alertBudget(); } catch {}
  const now = Date.now();
  res.json({
    usage,
    pausedUntil: Object.fromEntries(Object.entries(rateLimited).map(([k, v]) => [k, v > now ? new Date(v).toISOString() : null])),
    cacheEntries: Object.keys(flightCache).length,
    persistentCache: firestoreAdmin.enabled(),
    adsbTracker: (() => { try { return flightTracker.status(); } catch { return null; } })(),
    keysConfigured: { aerodatabox: !!process.env.AERODATABOX_KEY, airlabs: !!(process.env.AIRLABS_KEY || process.env.AIRLABS_API_KEY), aviationstack: !!(process.env.AVIATIONSTACK_KEY || API_KEY) },
  });
});

// Lightweight live aircraft fix for the tracker (called every ~20 s while a flight is airborne and the tracker is open).
// Costs no API units: it reuses what /flight-info already learnt about the flight (callsign / registration) and asks the
// free ADS-B feed. 20 s shared cache. ?flightNumber=EK44&date=YYYY-MM-DD  (optional ?callsign= &reg= &hex=)
app.get("/live-position", async (req, res) => {
  try {
    const fn = String(req.query.flightNumber || "").toUpperCase().replace(/\s/g, "");
    const date = req.query.date ? String(req.query.date) : "";
    let cs = String(req.query.callsign || "").toUpperCase().replace(/\s/g, "");
    let reg = String(req.query.reg || "").toUpperCase();
    let hex = String(req.query.hex || "").toLowerCase();
    if (wantsFr24(req)) {
      const info = (flightCache[`v4-${fn}-${date}`] || flightCache[`v4-${fn}`])?.data;
      const arr = Date.parse(String(info?.revisedArrUtc || info?.scheduledArrUtc || "").replace(" ", "T"));
      const fix = await fr24.live(fn, Number.isFinite(arr) ? arr : undefined);
      return res.json(fix ? { found: true, ...fix, liveAgeSec: Math.max(0, Math.floor(Date.now() / 1000) - fix.liveLastContact), fetchedAt: Date.now() } : { found: false, reason: "no_fix" });
    }
    const known = (fn && (flightCache[`v4-${fn}-${date}`] || flightCache[`v4-${fn}`]))?.data;
    if (known && known.found !== false) {
      if (!cs) cs = known.callSign || (known.airlineIcao ? known.airlineIcao + String(known.flightNumber || fn).replace(/\s/g, "").slice(2) : "");
      if (!reg) reg = known.aircraftReg || "";
      if (!hex) hex = known.aircraftIcao24 || "";
    }
    if (!cs && !reg && !hex) return res.json({ found: false, reason: "unknown_flight" });
    const live = await liveFix(cs, reg, hex);
    if (!live) return res.json({ found: false, reason: "no_fix" });
    const ageSec = Math.max(0, Math.floor(Date.now() / 1000) - (live.liveLastContact || 0));
    res.json({ found: true, ...live, liveAgeSec: ageSec, fetchedAt: Date.now() });
  } catch (e) { res.status(500).json({ found: false, error: e.message }); }
});

// departure / arrival instants (ms) of an AeroDataBox leg
function adbLegWindow(f) {
  try {
    const ms = (t) => { const u = t?.utc; if (!u) return NaN; return Date.parse(String(u).replace(" ", "T").replace(/Z?$/, "Z").replace(/ZZ$/, "Z")); };
    const dep = ms(f?.departure?.revisedTime) || ms(f?.departure?.scheduledTime), arr = ms(f?.arrival?.predictedTime) || ms(f?.arrival?.revisedTime) || ms(f?.arrival?.scheduledTime);
    return Number.isFinite(dep) && Number.isFinite(arr) ? { dep, arr } : null;
  } catch { return null; }
}

// ADS-B tracker (adsbTracker.js): real take-off / landing times for flights no provider reports, laid over the answer only where times are missing
const flightTracker = require("./adsbTracker").create({ axios, firestoreAdmin: { enabled: () => firestoreAdmin.enabled(), cacheGet: (k) => firestoreAdmin.cacheGet(k), cacheSet: (k, d) => firestoreAdmin.cacheSet(k, d) }, shiftIsoStr });   // lazy: firestoreAdmin is required further down
flightTracker.start();
// Flightradar24 (fr24.js): only for requests that ask with fr24=1, and only while FR24_LIVE=on
const fr24 = require("./fr24").create({ axios, shiftIsoStr });
const wantsFr24 = (req, path) => req.query.fr24 === "1" && fr24.allowed(req.query.u, req.query.flightNumber, path);   // u = random phone id
app.get("/fr24-status", (req, res) => res.json(fr24.status()));
app.get("/fr24-track", async (req, res) => {   // the flown path since take-off; dep = scheduled departure in ms
  try {
    const t = wantsFr24(req, true) ? await fr24.track(String(req.query.flightNumber || ""), Number(req.query.dep)) : null;
    res.json(t ? { found: true, feed: "Flightradar24", ...t } : { found: false });
  } catch (e) { res.status(500).json({ found: false, error: e.message }); }
});
app.get("/flight-track", (req, res) => {   // debug: what the tracker has seen for a flight
  const fn = String(req.query.flightNumber || ""), date = String(req.query.date || "");
  res.json({ tracker: flightTracker.status(), watch: flightTracker.debug(fn, date) });
});

app.get("/flight-info", async (req, res) => {
  try {
    const { flightNumber, date } = req.query;
    usage.flightInfoReq++;
    const sendJson = res.json.bind(res);
    res.json = (body) => { try { flightTracker.touch(body); } catch {} return sendJson(flightTracker.apply(body)); };
    // an FR24 request gets FR24 positions only: no adsb.lol tracker, and the position stored in the cache is removed
    if (wantsFr24(req)) res.json = (body) => { fr24.overlay(body).then(sendJson, () => sendJson(body?.flightNumber ? fr24.strip(body) : body)); return res; };
    { const who = String(req.headers["user-agent"] || "").includes("node") ? "server(push poller)" : (req.query.maxAge ? "alerts" : "app"); usage.byCaller[who] = (usage.byCaller[who] || 0) + 1; }
    if (!flightNumber) return res.status(400).json({ error: "Flight number required" });

    const fn = flightNumber.toUpperCase().replace(/\s/g, "");
    // Not a flight number at all (just an airline code "EK", a route "DXBJFK", a bare "773"): answer without spending API units.
    // Accepts IATA (EK44, 6E2041, G9123) and ICAO (UAE44) designators with 1-4 digits and an optional suffix letter.
    if (!/^([A-Z][A-Z0-9]|[0-9][A-Z])[A-Z]?\d{1,4}[A-Z]?$/.test(fn)) {
      usage.invalidSkips++; noteNotFound(fn, date, "invalid");
      return res.json({ found: false, reason: "invalid_flight_number" });
    }
    // v3 = added fromLat/fromLng/toLat/toLng for OfflineTracker
    const cacheKey = (date ? `v4-${fn}-${date}` : `v4-${fn}`) + (req.query.from ? `-${String(req.query.from).toUpperCase()}` : "");

    const isAlert = !!req.query.maxAge;      // the push poller (and only it) asks with maxAge
    if (flightCache[cacheKey]) {
      const cached = flightCache[cacheKey].data;
      // A "not found" answer is remembered on its own clock: 6 h for people searching, 1 h for the alert poller
      // (5 min only when it was caused by a rate limit). It used to be 5 min, so the same typo or non-operating flight
      // searched again re-ran 3 AeroDataBox dates + the fallbacks every time.
      // (It used to be judged against the poller's short maxAge, so it was always "stale" and every 5-minute poll
      //  re-ran the full AeroDataBox + 7 fallback lookups for a flight that simply isn't there.)
      if (cached.found === false && flightCache[cacheKey].negAt) {
        const negMin = cached.reason === "rate_limited" ? 5 : (isAlert ? 60 : 360);
        if (Date.now() - flightCache[cacheKey].negAt < negMin * 60000) { usage.cacheHit++; return res.json(cached); }
      }
      // Re-run status inference on cached data so a flight cached as "Active"/"En Route"
      // automatically becomes "Arrived" once enough time has passed since arrival,
      // without burning another API call.
      inferStatus(cached);
      // A cached answer carries the ADS-B fix from the moment it was cached (up to 1 h ago) but still said "liveAgeSec: 10". The app then
      // believed a 56-minute-old position was fresh. Age it by the real clock.
      if (cached.liveLastContact) cached.liveAgeSec = Math.max(0, Math.floor(Date.now() / 1000) - cached.liveLastContact);
      // Alerts poll with ?maxAge=<sec> (5 min close to departure) so delay/gate changes
      // aren't hidden behind the default 1h cache. Clamped to 60s–1h.
      // A flight departing more than 12 h from now changes rarely: cache it 6 h instead of 1 h (saves quota).
      // Alerts still pass their own short maxAge near departure.
      const depStr = String(cached.scheduledDepUtc || "").replace(" ", "T");
      const hoursOut = depStr ? (Date.parse(depStr) - Date.now()) / 3600000 : NaN;
      // From an hour before the planned departure until somebody has seen the take-off (3 h at most) a delay moves again and again: an answer
      // up to an hour old told people "07:55" for a flight that left at 08:30 (EK1, 28 Dec). 10 min then.
      const tookOff = cached.actualDepUtc || cached.actualDep || /arriv|cancel|divert/i.test(cached.status || "");
      const defaultAge = Number.isFinite(hoursOut) && hoursOut > 12 ? 21600 : hoursOut < 1 && hoursOut > -3 && !tookOff ? 600 : 3600;
      const maxAgeMs = Math.min(21600, Math.max(60, Number(req.query.maxAge) || defaultAge)) * 1000;
      const fresh = (Date.now() - flightCache[cacheKey].ts) < maxAgeMs;
      // Once a flight is confirmed Arrived, keep serving it forever instead of
      // re-querying: a landed flight's outcome can't change, but re-querying can
      // still get corrupted. AeroDataBox is date-pinned and reliable, but if it
      // misses/rate-limits on a later poll for that same historical date, we fall
      // through to fallback sources that aren't scoped to the date (AirLabs
      // /flight has no date param — see credibility gate below — and
      // AviationStack's free tier doesn't reliably honor historical flight_date
      // on its real-time endpoint). Those can silently hand back a different
      // occurrence of the same flight number, flipping a correctly "Landed"
      // flight back to an upcoming "Departs" with a bogus later time.
      // "Arrived is final" only for a dated lookup. A date-less key (v3-QR1238) is "the current flight": yesterday's landed leg must not be
      // served as today's answer forever, so it counts as final for just 6 h after its arrival.
      const arrAtMs = Date.parse(String(cached.scheduledArrUtc || "").replace(" ", "T"));
      const arrivedFinal = cached.status === "Arrived" && !cached._arrivalInferred && !(cached._noActualTimes && !cached._actualTried) && (date || !Number.isFinite(arrAtMs) || Date.now() - arrAtMs < 6 * 3600000);
      const staleArrived = cached.status === "Arrived" && !date && Number.isFinite(arrAtMs) && Date.now() - arrAtMs >= 6 * 3600000;   // yesterday's landed leg is never "fresh" for a date-less lookup
      if (arrivedFinal || (fresh && !staleArrived)) {
        usage.cacheHit++;
        return res.json(cached);
      }
      // Provider quota exhausted: serve the last known answer (flagged stale) instead of nothing.
      if (cached.found !== false && isRateLimited("aerodatabox")) {
        usage.staleServed++;
        return res.json({ ...cached, _stale: true });
      }
    }

    // Was 5 dates (up to 5 upstream calls per search when the app sends no date). Three cover today,
    // an overnight leg from yesterday, and tomorrow — and each AeroDataBox call costs quota.
    const dates = date ? [date] : [
      new Date().toISOString().slice(0, 10),
      new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    ];

    // Daily unit budget for the alert poller, so background polling can never eat the whole month (the app's own
    // lookups keep the rest). Budget = half of "units left ÷ days until the quota resets", at least 40 units/day.
    if (isAlert) {
      const today = new Date().toISOString().slice(0, 10);
      if (usage.alertDay !== today) { usage.alertDay = today; usage.alertUnitsToday = 0; }
      if (usage.alertUnitsToday >= alertBudget()) {
        usage.alertCapSkips = (usage.alertCapSkips || 0) + 1;
        const prev = flightCache[cacheKey]?.data;
        if (prev && prev.found !== false) return res.json({ ...prev, _stale: true });
        return res.json({ found: false, reason: "alert_budget" });          // not cached: retried tomorrow / next poll
      }
    }

    let flight = null;
    const cands = [];
    for (const d of dates) {
      if (isRateLimited("aerodatabox")) break;
      if (isAlert) usage.alertUnitsToday = (usage.alertUnitsToday || 0) + 2;          // quota exhausted: don't burn more calls, go to the fallbacks
      try {
        usage.adbApproxUnits += 2;      // flight status is a Tier-2 endpoint (2 API units)
        const r = await adbGet(`${ADB_BASE}/flights/number/${fn}/${d}`, { essential: true });
        if (Array.isArray(r.data) && r.data.length > 0) {
          // AeroDataBox returns every leg touching this local date, so an overnight
          // flight lists last night's already-landed leg first. Prefer the leg whose
          // scheduled departure date matches the date the user saved.
          const depDate = (f) => String(f?.departure?.scheduledTime?.local || f?.departure?.revisedTime?.local || "").slice(0, 10);
          // A flight number that flies several legs the same day (IX2661: PNQ-NAG 00:15, then MAA-PNQ 21:55) lists them all for that date. The first
          // match used to win, which for today's flight is a leg that landed hours ago. For a date near today pick the leg in progress, else the next
          // one to depart, else the last one; ?from= / ?to= (IATA) choose a leg explicitly.
          const sameDay = r.data.filter(f => depDate(f) === d);
          let leg = sameDay[0] || r.data[0];
          const wantFrom = String(req.query.from || "").toUpperCase(), wantTo = String(req.query.to || "").toUpperCase();
          if (wantFrom || wantTo) {
            const hit = (sameDay.length ? sameDay : r.data).find(f => (!wantFrom || f.departure?.airport?.iata === wantFrom) && (!wantTo || f.arrival?.airport?.iata === wantTo));
            if (hit) leg = hit;
          } else if (sameDay.length > 1 && Math.abs(Date.parse(`${d}T12:00:00Z`) - Date.now()) < 36 * 3600000) {
            const nowMs = Date.now();
            const wins = sameDay.map(f => ({ f, w: adbLegWindow(f) })).filter(x => x.w).sort((a, b) => a.w.dep - b.w.dep);
            const flying = wins.find(x => nowMs >= x.w.dep - 45 * 60000 && nowMs <= x.w.arr + 20 * 60000);
            const next = wins.find(x => x.w.dep > nowMs);
            const pick = flying || next || wins[wins.length - 1];
            if (pick) leg = pick.f;
          }
          if (date) { flight = leg; break; }
          // NO date given (the app's search box): the first date with data used to win — and that is "today" in UTC, which for an overnight /
          // after-midnight flight is YESTERDAY's already-landed leg (QR1238 showed "Landed" while it was in the air). Keep one leg per date and
          // pick the one that is flying right now, otherwise the one closest to now.
          cands.push(leg);
          const t0 = adbLegWindow(leg), nowMs = Date.now();
          if (t0 && nowMs >= t0.dep - 45 * 60000 && nowMs <= t0.arr + 20 * 60000) { flight = leg; break; }
          continue;
          // First successful match wins — was previously requiring aircraft.reg
          // which made us fall through today's pre-departure data and return
          // yesterday's already-arrived flight, so live flights showed "Arrived".
          break;
        }
      } catch (e) {
        if (e.paused || e.response?.status === 429) break;   // adbGet already paused the provider for 15 min on a 429
      }
    }

    if (!flight && cands.length) {
      const nowMs = Date.now();
      const dist = (leg) => { const w = adbLegWindow(leg); return w ? Math.min(Math.abs(nowMs - w.dep), Math.abs(nowMs - w.arr)) : Infinity; };
      flight = cands.slice().sort((x, y) => dist(x) - dist(y))[0];
    }

    if (!flight) {
      // ── PARALLEL FALLBACK: fire all 3 sources at once, merge results ───
      // Previously sequential (up to 24s). Now parallel: all finish in ~8s max.
      console.log(`AeroDataBox: no data for ${fn}, trying parallel fallbacks...`);
      usage.fallbackRuns++;

      const [airLabsScheduleResult, avStackData, liveData] = await Promise.all([
        // 1. AirLabs schedule — try today + tomorrow + yesterday in parallel
        (async () => {
          for (const d of dates) {
            const r = await fetchAirLabsSchedule(fn, d);
            if (r) return r;
          }
          return null;
        })(),
        // 2. AviationStack — try each date
        (async () => {
          for (const d of dates) {
            const r = await fetchAviationStack(fn, d);
            if (r) return r;
          }
          return null;
        })(),
        // 3. AirLabs live (no date needed)
        fetchAirLabsLive(fn),
      ]);

      let fallback = null;
      const sources = [];

      if (airLabsScheduleResult) { fallback = airLabsScheduleResult; sources.push("airlabs-schedule"); }
      if (avStackData) {
        sources.push("aviationstack");
        if (!fallback) fallback = avStackData;
        else fallback = mergeMissing(fallback, avStackData);
      }
      if (liveData) {
        sources.push("airlabs-live");
        if (!fallback) fallback = liveData;
        else fallback = mergeMissing(fallback, liveData);
      }

      if (fallback) {
        fallback._source = sources.join("+");
        // Fill scheduled times from actual/revised if missing
        fallback = fillTimeFallback(fallback);
        // Enrich missing distance/duration from AeroDataBox distance-time
        fallback = await enrichDistance(fallback);
        // Enrich with live position from OpenSky (FREE)
        fallback = await enrichLivePosition(fallback);
        // Infer status from arrival time (fixes "En Route" when landed)
        fallback = inferStatus(fallback);
        // Enrich with airport coordinates (for OfflineTracker)
        if (airportsCache.length > 0) {
          const dep = airportsCache.find(a => a.iata === fallback.from);
          const arr = airportsCache.find(a => a.iata === fallback.to);
          if (dep) { fallback.fromLat = dep.lat; fallback.fromLng = dep.lng; }
          if (arr) { fallback.toLat = arr.lat;  fallback.toLng = arr.lng;  }
        }
        console.log(`✓ Fallback hit (${fallback._source}) for ${fn}`);
        usage.fallbackHit++;
        flightCache[cacheKey] = { data: fallback, ts: Date.now() };
        persistFlight(cacheKey, fallback);
        return res.json(fallback);
      }

      // All sources failed. If we ever had a good answer for this flight, give that back (flagged stale)
      // rather than overwriting it with "not found".
      // A dated answer is only reusable if its departure really is on that date (an older bug stored another day's flight under tomorrow's key).
      const sameDay = (x) => !date || !x?.scheduledDep || String(x.scheduledDep).startsWith(date);
      const prev = flightCache[cacheKey]?.data;
      if (prev && prev.found !== false && sameDay(prev)) { usage.staleServed++; return res.json({ ...prev, _stale: true }); }
      // Nothing live and nothing in memory: fall back to the last answer we ever stored (a week for a dated flight, a day if no date)
      let kept = await persistedFlight(cacheKey, date ? 7 * 86400000 : 86400000);
      if (kept && !sameDay(kept)) kept = null;
      if (kept) { usage.persistedServed++; try { inferStatus(kept); } catch {} return res.json(kept); }   // re-derive Arrived/En Route from the clock
      usage.notFound++; noteNotFound(fn, date, "no_data");
      // remembered for a while (see negMin above) so repeated searches don't spend units again
      const negative = isRateLimited("aerodatabox") ? { found: false, reason: "rate_limited" } : { found: false };
      flightCache[cacheKey] = { data: negative, ts: Date.now() - 3300000, negAt: Date.now() };
      return res.json(negative);
    }

    const schedDep = flight.departure?.scheduledTime?.utc;
    const revisedDep = flight.departure?.revisedTime?.utc;
    const delayMinutes = schedDep && revisedDep
      ? Math.round((new Date(revisedDep) - new Date(schedDep)) / 60000)
      : 0;

    // Get accurate flight time from ML API
    let flightTime = "";
    try {
      const depIata = flight.departure?.airport?.iata;
      const arrIata = flight.arrival?.airport?.iata;
      if (depIata && arrIata) {
        const ftData = await adbDistanceTime(depIata, arrIata);
        flightTime = ftData?.approxFlightTime || "";
      }
    } catch (e) {
      console.log("flightTime error:", e.message);
    }

    const result = {
      found: true,
      flightNumber: flight.number || flightNumber,
      callSign: flight.callSign || "",
      airline: flight.airline?.name || "",
      airlineIata: flight.airline?.iata || "",
      airlineIcao: flight.airline?.icao || "",
      from: flight.departure?.airport?.iata || "",
      fromIcao: flight.departure?.airport?.icao || "",
      fromCity: flight.departure?.airport?.municipalityName || "",
      fromName: flight.departure?.airport?.name || "",
      fromTerminal: flight.departure?.terminal || "",
      fromGate: flight.departure?.gate || "",
      fromCheckInDesk: flight.departure?.checkInDesk || "",
      fromRunway: flight.departure?.runway || "",
      to: flight.arrival?.airport?.iata || "",
      toIcao: flight.arrival?.airport?.icao || "",
      toCity: flight.arrival?.airport?.municipalityName || "",
      toName: flight.arrival?.airport?.name || "",
      toTerminal: flight.arrival?.terminal || "",
      toGate: flight.arrival?.gate || "",
      toRunway: flight.arrival?.runway || "",
      baggageBelt: flight.arrival?.baggageBelt || "",
      aircraft: flight.aircraft?.model || "",
      aircraftReg: flight.aircraft?.reg || "",
      distanceKm: Math.round(flight.greatCircleDistance?.km || 0),
      flightTime,
      // Scheduled
      scheduledDep: flight.departure?.scheduledTime?.local || "",
      scheduledDepUtc: flight.departure?.scheduledTime?.utc || "",
      scheduledArr: flight.arrival?.scheduledTime?.local || "",
      scheduledArrUtc: flight.arrival?.scheduledTime?.utc || "",
      // Revised (estimated)
      revisedDep: flight.departure?.revisedTime?.local || "",
      revisedDepUtc: flight.departure?.revisedTime?.utc || "",
      revisedArr: flight.arrival?.revisedTime?.local || "",
      revisedArrUtc: flight.arrival?.revisedTime?.utc || "",
      // Predicted (ML-based)
      predictedDep: flight.departure?.predictedTime?.local || "",
      predictedArr: flight.arrival?.predictedTime?.local || "",
      // Actual takeoff / landing (runwayTime) — most accurate once airborne / landed
      actualDep: flight.departure?.runwayTime?.local || "",
      actualDepUtc: flight.departure?.runwayTime?.utc || "",
      actualArr: flight.arrival?.runwayTime?.local || "",
      actualArrUtc: flight.arrival?.runwayTime?.utc || "",
      status: flight.status || "",
      codeshareStatus: flight.codeshareStatus || "",
      delayMinutes,
      isCargo: flight.isCargo || false,
    };

    // ── ENRICH with airport coordinates (for OfflineTracker visualization) ──
    if (airportsCache.length > 0) {
      const depAp = airportsCache.find(a => a.iata === result.from);
      const arrAp = airportsCache.find(a => a.iata === result.to);
      if (depAp) { result.fromLat = depAp.lat; result.fromLng = depAp.lng; }
      if (arrAp) { result.toLat = arrAp.lat;  result.toLng = arrAp.lng;  }
    }
// If departure missing but we have arrival, try flight-time with known hub
if (!result.from && result.airlineIata) {
  const AIRLINE_HUBS = {
    'EK': 'DXB', 'SV': 'RUH', 'QR': 'DOH', 'EY': 'AUH',
    'GF': 'BAH', 'KU': 'KWI', 'WY': 'MCT', 'G9': 'SHJ',
    'FZ': 'DXB', 'XY': 'RUH', 'F3': 'RUH', 'J9': 'KWI',
    '6E': 'DEL', 'AI': 'DEL', 'TK': 'IST', 'BA': 'LHR',
  };
  const hub = AIRLINE_HUBS[result.airlineIata];
  if (hub && hub !== result.to) {
    const HUB_CITIES = {
  'DXB':'Dubai','RUH':'Riyadh','DOH':'Doha','AUH':'Abu Dhabi',
  'BAH':'Bahrain','KWI':'Kuwait','MCT':'Muscat','SHJ':'Sharjah',
  'DEL':'Delhi','IST':'Istanbul','LHR':'London','KWI':'Kuwait',
};
result.from = hub;
result.fromCity = HUB_CITIES[hub] || hub;
    // Get flight time
    try {
      const ftRes = { data: await adbDistanceTime(hub, result.to) };
  result.flightTime = ftRes.data?.approxFlightTime || "";
      result.distanceKm = Math.round(ftRes.data?.greatCircleDistance?.km || 0);
      // Calculate dep time from arrival - duration
      if (result.flightTime && result.scheduledArrUtc) {
        const parts = result.flightTime.split(":");
        const mins = parseInt(parts[0])*60 + parseInt(parts[1]);
        const arrTime = new Date(result.scheduledArrUtc.replace(" ","T").replace("Z",""));
        const depTime = new Date(arrTime - mins*60000);
        result.scheduledDepUtc = depTime.toISOString();
        result.scheduledDep = depTime.toISOString();
      }
    } catch(e) {}
  }
}
    // Fill scheduled times from actual/revised if missing
    fillTimeFallback(result);
    // Enrich with live position from OpenSky (FREE)
    await enrichLivePosition(result);
    // A landed (or should-have-landed) flight with no real times: ask the other sources for them
    await enrichActualTimes(result, fn, date);
    // Apply status inference to fix "Unknown"/"Scheduled" when flight has actually landed
    inferStatus(result);

    flightCache[cacheKey] = { data: result, ts: Date.now() };
    persistFlight(cacheKey, result);
    return res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── AIRCRAFT PHOTO ────────────────────────────────────────────
app.get("/aircraft-photo", async (req, res) => {
  try {
    const { reg, airline, aircraft } = req.query;
    const AIRLINE_NAMES = {
      'EK': 'Emirates', 'SV': 'Saudia', 'QR': 'Qatar Airways', 'EY': 'Etihad Airways',
      '6E': 'IndiGo', 'AI': 'Air India', 'TK': 'Turkish Airlines', 'BA': 'British Airways',
      'XY': 'flynas', 'FZ': 'flydubai', 'F3': 'Flyadeal', 'WY': 'Oman Air',
      'GF': 'Gulf Air', 'G9': 'Air Arabia', 'KU': 'Kuwait Airways', 'LH': 'Lufthansa',
      'AF': 'Air France', 'KL': 'KLM', 'SQ': 'Singapore Airlines', 'CX': 'Cathay Pacific',
      'J9': 'Jazeera Airways', 'BG': 'Biman Bangladesh', 'SG': 'SpiceJet', 'TG': 'Thai Airways',
    };

    if (reg && reg.trim().length > 3) {
      try {
        const r = await axios.get(
          `https://api.planespotters.net/pub/photos/reg/${reg.toUpperCase().trim()}`,
          { timeout: 6000, headers: { 'User-Agent': 'FlowntoApp/1.0' } }
        );
        const photos = r.data?.photos;
        if (photos && photos.length > 0) {
          const p = photos[0];
          return res.json({
            found: true,
            thumbnail: p.thumbnail_large?.src || p.thumbnail?.src,
            photographer: p.photographer || 'Planespotters',
            aircraft: p.aircraft?.model || '',
            source: 'registration',
          });
        }
      } catch (e) {}
    }

    const UNSPLASH_KEY = process.env.UNSPLASH_ACCESS_KEY;
    if (UNSPLASH_KEY) {
      try {
        const airlineName = AIRLINE_NAMES[airline?.toUpperCase()] || airline || '';
        const aircraftType = aircraft?.split(' ').slice(0, 2).join(' ') || '';
        const query = `${airlineName} ${aircraftType} airplane`.trim();
        const r = await axios.get('https://api.unsplash.com/search/photos', {
          params: { query, per_page: 3, orientation: 'landscape' },
          headers: { Authorization: `Client-ID ${UNSPLASH_KEY}` },
          timeout: 5000,
        });
        const results = r.data?.results;
        if (results && results.length > 0) {
          const photo = results[0];
          return res.json({
            found: true,
            thumbnail: photo.urls?.regular || photo.urls?.small,
            photographer: photo.user?.name || 'Unsplash',
            source: 'unsplash',
          });
        }
      } catch (e) {}
    }

    const airlinePhotos = {
      'EK': 'https://images.unsplash.com/photo-1569629743817-70d8db6c323b?w=800&q=80',
      'SV': 'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?w=800&q=80',
      'QR': 'https://images.unsplash.com/photo-1540962351504-03099e0a754b?w=800&q=80',
      'EY': 'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?w=800&q=80',
      '6E': 'https://images.unsplash.com/photo-1474302771604-a11e4b7d8f1a?w=800&q=80',
    };
    const directPhoto = airlinePhotos[airline?.toUpperCase()] || 'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?w=800&q=80';
    return res.json({ found: true, thumbnail: directPhoto, photographer: 'Unsplash', source: 'unsplash_public' });
  } catch (err) {
    res.json({ found: true, thumbnail: 'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?w=800&q=80', source: 'fallback' });
  }
});

// ── AIRPORT COORDS (free, fast — uses local airportsCache) ───
// Powers the standalone Cabin tracker setup form. No external API call.
app.get("/airport-coords", (req, res) => {
  try {
    const iata = (req.query.iata || "").toUpperCase().trim();
    if (!iata) return res.json({ error: "iata required" });
    const ap = airportsCache.find(a => a.iata === iata);
    if (!ap) return res.json({ error: "not found" });
    res.set("Cache-Control", "public, max-age=86400");
    res.json({ iata: ap.iata, lat: ap.lat, lng: ap.lng, city: ap.city, name: ap.name, country: ap.country });
  } catch (e) { res.json({ error: e.message }); }
});

// ── AIRPORT INFO ──────────────────────────────────────────────
app.get("/airport-info", async (req, res) => {
  try {
    const { iata } = req.query;
    if (!iata) return res.status(400).json({ error: "IATA required" });
    // airport details almost never change → 7 days
    res.json(await memo(`apinfo:${iata.toUpperCase()}`, 7 * 86400000, async () =>
      (await adbGet(`${ADB_BASE}/airports/iata/${iata.toUpperCase()}`)).data));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── SIMILAR FLIGHTS ───────────────────────────────────────────
const similarFlightsCache = {};

app.get("/similar-flights", async (req, res) => {
  try {
    const { from, to, date } = req.query;
    if (!from || !to) return res.status(400).json({ error: "from and to required" });
    const useDate = date || new Date().toISOString().slice(0, 10);
    const cacheKey = `${from}-${to}-${useDate}`;

    if (similarFlightsCache[cacheKey] && (Date.now() - similarFlightsCache[cacheKey].ts) < 7200000) {
      return res.json({ flights: similarFlightsCache[cacheKey].data, cached: true });
    }

    const start = `${useDate}T00:00`;
    const end = `${useDate}T12:00`;
    const response = await axios.get(
      `${ADB_BASE}/flights/airports/iata/${from.toUpperCase()}/${start}/${end}?withLeg=true&direction=Departure&withCancelled=false&withCodeshared=false&withCargo=false`,
      { headers: adbHeaders() }
    );
    const all = response.data?.departures || [];
    const matching = all
      .filter(f => f.arrival?.airport?.iata === to.toUpperCase())
      .map(f => ({
        number: f.number,
        airline: f.airline?.name || "",
        airlineIata: f.airline?.iata || "",
        dep: f.departure?.scheduledTime?.local || "",
        arr: f.arrival?.scheduledTime?.local || "",
        terminal: f.departure?.terminal || "",
        aircraft: f.aircraft?.model || "",
        status: f.status || "",
      }));

    similarFlightsCache[cacheKey] = { data: matching, ts: Date.now() };
    res.json({ flights: matching });
  } catch (err) {
    res.json({ flights: [], error: err.message });
  }
});

// ── FLIGHT AUTOCOMPLETE ───────────────────────────────────────
app.get("/flight-autocomplete", async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.replace(/\s/g, "").length < 4) return res.json({ items: [] });   // 4 chars (was 3): each new keystroke string costs an AeroDataBox call
    const items = await memo(`ac:${q.toUpperCase()}`, 6 * 3600000, async () =>
      (await adbGet(`${ADB_BASE}/flights/search/term?q=${encodeURIComponent(q.toUpperCase())}`)).data?.items || []);
    res.json({ items });
  } catch (e) {
    res.json({ items: [] });
  }
});

// ── AIRCRAFT DETAILS ──────────────────────────────────────────
app.get("/aircraft-details", async (req, res) => {
  try {
    const { reg } = req.query;
    if (!reg) return res.json({ found: false });
    const r = { data: await memo(`acd:${reg.toUpperCase()}`, 7 * 86400000, async () =>
      (await adbGet(`${ADB_BASE}/aircrafts/reg/${reg.toUpperCase()}`)).data) };
    if (r.data) return res.json({
      found: true,
      reg: r.data.reg,
      model: r.data.model,
      airlineName: r.data.airlineName,
      age: r.data.age,
      firstFlightDate: r.data.firstFlightDate,
      numSeats: r.data.numSeats,
    });
    res.json({ found: false });
  } catch (e) {
    res.json({ found: false });
  }
});

// ── FLIGHT DATES ──────────────────────────────────────────────
app.get("/flight-dates", async (req, res) => {
  try {
    const { flightNumber } = req.query;
    if (!flightNumber) return res.json({ dates: [] });
    const today = new Date();
    const from = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);
    const to = new Date(today.getFullYear(), today.getMonth() + 2, 0).toISOString().slice(0, 10);
    const fnc = flightNumber.toUpperCase().replace(/\s/g, "");
    const data = await memo(`fd:${fnc}:${from}`, 6 * 3600000, async () =>
      (await adbGet(`${ADB_BASE}/flights/number/${fnc}/dates/${from}/${to}`)).data);
    res.json({ dates: Array.isArray(data) ? data : [] });
  } catch (e) {
    res.json({ dates: [] });
  }
});

// ── FIND AIRCRAFT REG ─────────────────────────────────────────
app.get("/find-aircraft-reg", async (req, res) => {
  try {
    const { flightNumber } = req.query;
    if (!flightNumber) return res.json({ reg: "" });
    const fn = flightNumber.toUpperCase().replace(/\s/g, "");
    // up to 7 upstream calls per lookup before — now at most once per 6 h per flight number, and it stops when the quota is paused
    const found = await memo(`far:${fn}`, 6 * 3600000, async () => {
      for (let i = 1; i <= 7; i++) {
        const date = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        try {
          const r = await adbGet(`${ADB_BASE}/flights/number/${fn}/${date}`);
          if (Array.isArray(r.data) && r.data.length > 0 && r.data[0].aircraft?.reg) return { reg: r.data[0].aircraft.reg, date };
        } catch (e) { if (e.paused || e.response?.status === 429) break; }
      }
      return { reg: "" };
    });
    return res.json(found);
  } catch (e) {
    res.json({ reg: "" });
  }
});

// ── FLIGHT TIME & DISTANCE ────────────────────────────────────
app.get("/flight-time", async (req, res) => {
  try {
    const { dep, arr } = req.query;
    if (!dep || !arr) return res.json({ error: true });
    res.json(await adbDistanceTime(String(dep).toUpperCase(), String(arr).toUpperCase(), "flightTimeModel=ML01&withDistance=true"));
  } catch (e) {
    res.json({ error: true });
  }
});

// ── AIRPORT DELAYS (cached 10 min) ────────────────────────────
const delaysCache = {};
app.get("/airport-delays", async (req, res) => {
  try {
    const { iata } = req.query;
    if (!iata) return res.json({ error: true });
    const key = iata.toUpperCase();
    if (delaysCache[key] && (Date.now() - delaysCache[key].ts) < 1200000) {          // 20 min (was 10)
      return res.json({ ...delaysCache[key].data, cached: true });
    }
    if (isRateLimited("aerodatabox") && delaysCache[key]) return res.json({ ...delaysCache[key].data, cached: true, stale: true });
    const r = await adbGet(`${ADB_BASE}/airports/iata/${key}/delays`);
    delaysCache[key] = { data: r.data, ts: Date.now() };
    res.json(r.data);
  } catch (e) {
    res.json({ error: true });
  }
});

// ── AIRPORT WEATHER (uses OpenWeatherMap, cached 15 min) ──────
const airportWxCache = {};
app.get("/airport-weather", async (req, res) => {
  try {
    const { iata } = req.query;
    if (!iata) return res.json({ error: true });
    const key = iata.toUpperCase();
    if (airportWxCache[key] && (Date.now() - airportWxCache[key].ts) < 900000) {
      return res.json({ ...airportWxCache[key].data, cached: true });
    }
    if (airportsCache.length === 0) await loadAirports();
    const ap = airportsCache.find(a => a.iata === key);
    if (!ap) return res.json({ error: true, msg: "airport not found" });
    let w;
    try {
      const r = await axios.get(
        `https://api.openweathermap.org/data/2.5/weather?lat=${ap.lat}&lon=${ap.lng}&appid=${WEATHER_KEY}&units=metric`
      );
      w = r.data;
    } catch {
      w = await omWeather(ap.lat, ap.lng, ap.city || key, ap.country || "");
    }
    const data = {
      iata: key,
      tempC: Math.round(w.main?.temp ?? 0),
      feelsC: Math.round(w.main?.feels_like ?? 0),
      condition: w.weather?.[0]?.main || "",
      description: w.weather?.[0]?.description || "",
      icon: w.weather?.[0]?.icon || "",
      humidity: w.main?.humidity ?? null,
      windKph: w.wind?.speed != null ? Math.round(w.wind.speed * 3.6) : null,
      windDeg: w.wind?.deg ?? null,
      visibilityKm: w.visibility != null ? Math.round(w.visibility / 1000) : null,
      pressureHpa: w.main?.pressure ?? null,
      cloudsPct: w.clouds?.all ?? null,
      sunrise: w.sys?.sunrise || null,
      sunset: w.sys?.sunset || null,
    };
    airportWxCache[key] = { data, ts: Date.now() };
    res.json(data);
  } catch (e) {
    res.json({ error: true, msg: e.message });
  }
});

// ── TRANSLATE (DeepL) ─────────────────────────────────────────
app.post("/translate", async (req, res) => {
  try {
    const { text, target_lang, source_lang } = req.body;
    const response = await fetch("https://api-free.deepl.com/v2/translate", {
      method: "POST",
      headers: {
        "Authorization": `DeepL-Auth-Key ${process.env.DEEPL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: [text], target_lang: target_lang || "EN", source_lang: source_lang || null }),
    });
    const data = await response.json();
    res.json({ translation: data.translations?.[0]?.text || "" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── ROUTE FLIGHTS ─────────────────────────────────────────────
app.get("/route-flights", async (req, res) => {
  try {
    const { from, to, date } = req.query;
    if (!from || !to) return res.status(400).json({ error: "from and to required" });
    const useDate = date || new Date().toISOString().slice(0, 10);
    const flights = await memo(`rf:${String(from).toUpperCase()}:${useDate}`, 3600000, async () =>
      (await adbGet(`${ADB_BASE}/flights/airports/iata/${from}/${useDate}T00:00/${useDate}T23:59`,
        { params: { withLeg: true, direction: "Departure", withCancelled: false, withCodeshared: false, withCargo: false } })).data?.departures || []);
    const matching = flights
      .filter(f => f.arrival?.airport?.iata === to.toUpperCase())
      .map(f => ({
        number: f.number,
        airline: f.airline?.name || "",
        dep: f.departure?.scheduledTime?.local || "",
        arr: f.arrival?.scheduledTime?.local || "",
        status: f.status || "",
      }));
    res.json({ flights: matching });
  } catch (err) {
    res.json({ flights: [], error: err.message });
  }
});

// ── SCAN BOARDING PASS (Claude Vision) ───────────────────────
// Frontend sends { image: <base64>, mediaType: "image/jpeg" }
// Returns Anthropic Messages API response shape (frontend reads data.content[0].text)
app.post("/scan-boarding-pass", async (req, res) => {
  try {
    const { image, mediaType } = req.body || {};
    if (!image) return res.status(400).json({ error: "No image provided" });
    if (!process.env.ANTHROPIC_KEY) return res.status(500).json({ error: "ANTHROPIC_KEY not set on server" });

    const mt = mediaType && /^image\/(jpeg|png|gif|webp)$/.test(mediaType) ? mediaType : "image/jpeg";

    // Broad, airline-agnostic, MULTI-LEG "read any flight document" prompt. Works for any airline's
    // layout (Saudia, Emirates, IndiGo, a generic GDS e-ticket PDF, a forwarded email, an app
    // screenshot with UI chrome around it, etc). Returns a LIST of flights, because a single
    // e-ticket or itinerary commonly shows an outbound + return, or a connecting journey with
    // multiple legs — the old version only ever extracted the first one it saw.
    const prompt = `You are reading a photo, screenshot, or document that shows one or more flights —
this could be from ANY airline, in ANY format: a physical/digital boarding pass, a GDS-style
e-ticket/PDF receipt, a booking confirmation email, an airline app or website screen (manage
booking, trip details, itinerary), or anything else that shows real flight segments. Extract
EVERY distinct flight leg you can find and return ONLY a JSON object — no markdown, no commentary.

{
  "flights": [
    {
      "from": "IATA code of departure airport (3 letters)",
      "fromCity": "Full city name of departure",
      "to": "IATA code of arrival airport (3 letters)",
      "toCity": "Full city name of arrival",
      "airline": "Airline name (e.g. Emirates, IndiGo, Saudia)",
      "flightNumber": "Flight number including airline code (e.g. EK203, 6E456, SV1500)",
      "date": "YYYY-MM-DD format — the DEPARTURE date of this specific leg",
      "departure": "HH:MM 24-hour local departure time",
      "arrival": "HH:MM 24-hour local arrival time (only if printed)",
      "boarding": "HH:MM 24-hour local boarding time (look for 'Boarding', 'Boarding Time', 'Board')",
      "seat": "Seat number (e.g. 12A)",
      "gate": "Gate number/letter if printed",
      "terminal": "Terminal number/letter (e.g. T1, 3, B) if printed",
      "class": "Cabin class (Economy, Business, First, Premium Economy) if printed",
      "pnr": "Booking reference / PNR if printed",
      "passenger": "Passenger name if clearly readable"
    }
  ]
}

Rules:
- One array entry PER distinct flight leg/segment actually booked for this passenger — an outbound
  + return is 2 entries, a connecting itinerary (e.g. domestic leg then international leg) is 2+
  entries, a single one-way boarding pass is 1 entry. Use each leg's OWN date/time/route — do not
  merge legs together or repeat the same leg twice.
- Ignore surrounding chrome — navigation bars, buttons, ads, legal text, price/fare-rule fine print,
  seat maps, unrelated account info, or OTHER passengers' bookings — and ignore flights being merely
  compared/offered in a search-results list that were not actually booked.
- Only include a flight if it's clearly the user's own booked/confirmed segment — a PNR, "Confirmed",
  "Booked", a boarding pass layout, or an e-ticket flight-details block are all good signals.
- Cap at 8 legs even if more appear to be present (extract the first 8 in document order).
- Use null for any field that is not clearly visible on that leg.
- If a city name is missing, infer it from the IATA code using a real, correct mapping — never
  guess a nearby or similarly-named city (e.g. RAH is Rafha, not Riyadh; RUH is Riyadh).
- Convert any date to YYYY-MM-DD.
- Only return the error below if there is truly NO identifiable flight (no route/flight number/date)
  anywhere in the image — a busy document with real flights in it should still be extracted fully.
- If you genuinely cannot find any flight information at all, return: {"error":"not_a_boarding_pass"}
- Return ONLY the JSON object described above. No \`\`\`json fences.`;

    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model: "claude-haiku-4-5-20251001",
        max_tokens: 600,
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mt, data: image } },
            { type: "text", text: prompt }
          ]
        }]
      },
      {
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_KEY,
          "anthropic-version": "2023-06-01",
        },
        timeout: 45000,
      }
    );
    res.json(response.data);
  } catch (error) {
    console.error("scan-boarding-pass error:", error.response?.data || error.message);
    res.status(500).json({ error: error.response?.data?.error?.message || error.message });
  }
});

// ── SCAN v2: reads what is PRINTED, instead of inferring ─────────────────────────────────────────────
// Same contract as /scan-boarding-pass (so the app can fall back to it), but: today's date is given (so "Fri 11 Dec"
// with no year or a cut-off month resolves), the airports are copied EXACTLY as printed (fromText/toText) instead of
// being guessed (a real screenshot printed "RAE · Arar International Airport" and v1 answered RUH/Riyadh), a leg with no
// date of its own inherits the itinerary's departure date, and there is room for 8 legs (v1 stopped at 600 tokens).
app.post("/scan-boarding-pass-v2", async (req, res) => {
  try {
    const { image, mediaType } = req.body || {};
    if (!image) return res.status(400).json({ error: "No image provided" });
    if (!process.env.ANTHROPIC_KEY) return res.status(500).json({ error: "ANTHROPIC_KEY not set on server" });
    const mt = mediaType && /^image\/(jpeg|png|gif|webp)$/.test(mediaType) ? mediaType : "image/jpeg";
    const today = new Date().toISOString().slice(0, 10);
    const dow = new Date().toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    const prompt = `You are reading a photo, screenshot or document that shows one or more flights: a boarding pass, an e-ticket,
a booking confirmation email, an airline app or website screen, or anything with real flight segments. Today is ${today} (${dow}).
Extract EVERY flight leg that was actually booked for this passenger and return ONLY a JSON object, no markdown.

{
  "flights": [
    {
      "fromText": "the departure airport EXACTLY as printed: the 3-letter code and/or the airport name, copied letter by letter (e.g. 'RAE', 'Arar International Airport', 'RAE Arar')",
      "toText": "the arrival airport EXACTLY as printed, same rule",
      "from": "3-letter IATA code of the departure airport. If a 3-letter code is printed for it, copy that code exactly. If only a name is printed, give the IATA code of THAT named airport",
      "fromCity": "city of the departure airport",
      "to": "3-letter IATA code of the arrival airport, same rule",
      "toCity": "city of the arrival airport",
      "airline": "airline name",
      "flightNumber": "flight number with airline code, no spaces (e.g. SV1233, EK203)",
      "date": "YYYY-MM-DD departure date of THIS leg (see the date rules)",
      "departure": "HH:MM 24-hour local departure time",
      "arrival": "HH:MM 24-hour local arrival time",
      "boarding": "HH:MM boarding time if printed",
      "seat": "seat number if printed",
      "gate": "gate if printed",
      "terminal": "departure terminal if printed",
      "class": "cabin class if printed (Economy, Business, First, Premium Economy)",
      "pnr": "booking reference if printed",
      "passenger": "passenger name if clearly readable"
    }
  ]
}

Rules:
- AIRPORTS: never replace a printed code with a different one and never swap a printed airport for a bigger or nearby one. Examples of different airports: RAE is Arar, RAH is Rafha, RUH is Riyadh, JED is Jeddah. If the image prints an airport name, the code you give must be that airport's own code.
- DATES: a leg uses its own printed date. If the year is missing, use the nearest date on or after today. If only a weekday and a day number are readable (e.g. "Fri 11", month cut off), pick the next date from today that matches that weekday and day number. If a leg prints no date but the itinerary shows a departure date (for example "Departing Fri 11 Dec" in a header), the first leg gets that date. A later leg keeps the same date, or +1 day each time its departure time is earlier than the previous leg's arrival time (or a "+1" / next-day marker is printed). Only use null for the date when nothing on the image allows this.
- One entry per distinct booked leg; an outbound and a return are 2 entries, a connection is 2+ entries. Do not repeat a leg and do not merge legs.
- Ignore navigation bars, buttons, ads, fare rules, seat maps, other passengers, and flights that are only offered or compared in a search list.
- Up to 8 legs, in document order. Use null for any field that is not clearly visible.
- If there is no flight information at all, return {"error":"not_a_boarding_pass"}.
- Return ONLY the JSON object.`;
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model: process.env.SCAN_MODEL || "claude-haiku-4-5-20251001",
        max_tokens: 2400,
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: mt, data: image } },
          { type: "text", text: prompt },
        ] }],
      },
      { headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" }, timeout: 60000 }
    );
    res.json(response.data);
  } catch (error) {
    console.error("scan-boarding-pass-v2 error:", error.response?.data || error.message);
    res.status(500).json({ error: error.response?.data?.error?.message || error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// APPLE WALLET — generate a signed .pkpass for a flight
// Env vars required (set on Render):
//   APPLE_PASS_SIGNER_CERT_B64   base64 of signerCert.pem (extracted from .p12)
//   APPLE_PASS_SIGNER_KEY_B64    base64 of signerKey.pem  (extracted from .p12)
//   APPLE_PASS_WWDR_B64          base64 of AppleWWDRCAG4.cer
//   APPLE_PASS_PASSWORD          the password you set when exporting the .p12
//   APPLE_TEAM_ID                10-char Apple Team ID (Flownto: 329H67W845)
// ─────────────────────────────────────────────────────────────────────────────

// Cache the icon buffers — fetching + resizing the Flownto logo once at boot
// is much faster than redoing it on every pass generation.
let _passIconCache = null;
async function loadPassIcons() {
  if (_passIconCache) return _passIconCache;

  // Gold ring + swept plane mark — pure SVG shapes (no fonts, so librsvg on
  // Render renders it reliably). Reads well on the navy pass background.
  const markSvg = (w, h) => Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 120 120">
       <circle cx="60" cy="60" r="52" fill="none" stroke="#d4a74a" stroke-width="7"/>
       <circle cx="60" cy="60" r="34" fill="none" stroke="#d4a74a" stroke-width="3.5" opacity="0.35"/>
       <path d="M30 66 L88 40 C94 37 97 45 92 49 L46 77 L31 79 L35 69 Z" fill="#d4a74a"/>
     </svg>`
  );
  const png = (svg) => sharp(svg).png().toBuffer();
  const tp = { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } };

  try {
    // the real Flownto mark (rounded tile) from assets/, else the drawn gold mark above
    let real = null;
    try { real = require("fs").readFileSync(require("path").join(__dirname, "assets", "flownto-logo.png")); } catch {}
    const fromReal = (n) => sharp(real).resize(n, n, { fit: "cover" }).png().toBuffer();
    if (real) {
      _passIconCache = {
        "icon.png": await fromReal(29), "icon@2x.png": await fromReal(58), "icon@3x.png": await fromReal(87),
        "logo.png": await fromReal(50), "logo@2x.png": await fromReal(100), "logo@3x.png": await fromReal(150),
      };
    } else
    _passIconCache = {
      // icon.* — square app mark (shown in notifications / Wallet list)
      "icon.png":    await png(await sharp(markSvg(29, 29)).resize(29, 29, tp).toBuffer()),
      "icon@2x.png": await png(await sharp(markSvg(58, 58)).resize(58, 58, tp).toBuffer()),
      "icon@3x.png": await png(await sharp(markSvg(87, 87)).resize(87, 87, tp).toBuffer()),
      // logo.* — top-left of the pass; keep it a compact square mark
      "logo.png":    await png(await sharp(markSvg(50, 50)).resize(50, 50, tp).toBuffer()),
      "logo@2x.png": await png(await sharp(markSvg(100, 100)).resize(100, 100, tp).toBuffer()),
      "logo@3x.png": await png(await sharp(markSvg(150, 150)).resize(150, 150, tp).toBuffer()),
    };
  } catch (e) {
    console.error("[pkpass] icon render failed, using gold square:", e?.message);
    const gold = await sharp({
      create: { width: 87, height: 87, channels: 4, background: { r: 212, g: 167, b: 74, alpha: 1 } }
    }).png().toBuffer();
    _passIconCache = {
      "icon.png": await sharp(gold).resize(29, 29).png().toBuffer(),
      "icon@2x.png": await sharp(gold).resize(58, 58).png().toBuffer(),
      "icon@3x.png": gold,
      "logo.png": await sharp(gold).resize(50, 50).png().toBuffer(),
      "logo@2x.png": await sharp(gold).resize(100, 100).png().toBuffer(),
      "logo@3x.png": await sharp(gold).resize(150, 150).png().toBuffer(),
    };
  }
  return _passIconCache;
}

// Strip "Bag Attributes" metadata from PEM content. openssl pkcs12 -clcerts/-nocerts
// extraction includes friendlyName/localKeyID lines BEFORE the actual PEM block,
// which node-forge (passkit-generator's parser) rejects as "Invalid PEM formatted message".
// This function keeps only the content between the first -----BEGIN and last -----END markers.
function cleanPemBuffer(buf) {
  const text = buf.toString("utf8");
  const beginMatch = text.match(/-----BEGIN [A-Z0-9 ]+-----/);
  if (!beginMatch) return buf; // not a PEM, pass through unchanged
  const endRegex = /-----END [A-Z0-9 ]+-----/g;
  let lastEnd = null;
  let m;
  while ((m = endRegex.exec(text)) !== null) lastEnd = m;
  if (!lastEnd) return buf;
  return Buffer.from(text.slice(beginMatch.index, lastEnd.index + lastEnd[0].length), "utf8");
}

// Convert a certificate buffer to PEM format, handling both PEM input (just clean it)
// and DER input (binary .cer file like Apple's WWDR cert from their website).
// node-forge ships with passkit-generator so it's already installed.
function toPemCert(buf) {
  const text = buf.toString("utf8");
  if (text.includes("-----BEGIN CERTIFICATE-----")) {
    return cleanPemBuffer(buf);
  }
  // DER format → convert to PEM using node-forge
  const forge = require("node-forge");
  try {
    const binary = buf.toString("binary");
    const asn1 = forge.asn1.fromDer(binary);
    const cert = forge.pki.certificateFromAsn1(asn1);
    return Buffer.from(forge.pki.certificateToPem(cert), "utf8");
  } catch (e) {
    throw new Error("Certificate is neither valid PEM nor DER format: " + e.message);
  }
}

// Wallet rejects a pass whose relevantDate is not strict W3C ("YYYY-MM-DDTHH:MM:SS..."). Flights imported from CSVs carry anything:
// "10:30 PM", "7:05", "03/05/2024", "2024-03-05T14:35:00". Normalise what we can, drop what we cannot (a pass without relevantDate is fine).
function passIsoDate(d) { const m = String(d ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})(?!\d)/); if (!m) return null; const mo = +m[2], da = +m[3]; return mo >= 1 && mo <= 12 && da >= 1 && da <= 31 ? `${m[1]}-${m[2]}-${m[3]}` : null; }
function passHHMM(t) {
  const m = String(t ?? "").trim().toUpperCase().match(/^(\d{1,2})\s*[:.H]?\s*(\d{2})?\s*(AM|PM)?$/); if (!m) return null;
  let h = +m[1]; const mi = m[2] ? +m[2] : 0; if (m[3] === "PM" && h < 12) h += 12; if (m[3] === "AM" && h === 12) h = 0;
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59 ? `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}` : null;
}
// ── Wallet ticket artwork helpers ───────────────────────────────────────────────────────────
// Text on the strip is drawn as vector paths from a bundled font (Inter, OFL) with opentype.js, so it looks the same on every
// server regardless of the fonts installed there.
const _fonts = {}; let _fontErr = "";
function passFont(w) {
  if (_fonts[w]) return _fonts[w];
  try { const buf = require("fs").readFileSync(require("path").join(__dirname, "assets", "fonts", `inter-${w}.woff`)); _fonts[w] = require("opentype.js").parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)); } catch (e) { console.warn("[pkpass] font", w, e?.message); _fontErr = String(e?.message || e).slice(0, 200); _fonts[w] = null; }
  return _fonts[w];
}
// returns { d, w } : SVG path data for the text and its advance width; anchor "start" | "end" | "middle"
function textPathD(text, x, y, size, weight, spacing = 0, anchor = "start") {
  const f = passFont(weight); if (!f || !text) return { d: "", w: 0 };
  // Laid out glyph by glyph WITHOUT kerning: the font's kerning lookup returned NaN for some letter pairs under Node 26
  // (e.g. R+I), which cut the rest of the word off the picture.
  const scale = size / f.unitsPerEm;
  const glyphs = Array.from(String(text)).map((ch) => f.charToGlyph(ch));
  const adv = glyphs.map((g) => (Number.isFinite(g.advanceWidth) ? g.advanceWidth : f.unitsPerEm * 0.6) * scale + spacing);
  const w = adv.reduce((a, b) => a + b, 0) - spacing;
  const x0 = anchor === "end" ? x - w : anchor === "middle" ? x - w / 2 : x;
  let cx = x0, d = "";
  glyphs.forEach((g, i) => {
    const gd = g.getPath(cx, y, size).toPathData(1);
    if (!/NaN|Infinity/.test(gd)) d += gd;
    cx += adv[i];
  });
  return { d, w, x0 };
}
const clip = (t, n) => { t = String(t || ""); return t.length > n ? t.slice(0, n - 1).trim() + "…" : t; };

// The strip's artwork: small brand line on top, then city names above big airport codes, a dashed plane line between them,
// and the clock times under the codes (the "boarding pass" look, drawn over the destination photo).
function ticketTextSvg(W, H, o) {
  const M = 56, parts = [];
  const add = (t) => { if (t.d) parts.push(t); };
  const fill = (d, color, op = 1) => d ? `<path d="${d}" fill="${color}" fill-opacity="${op}"/>` : "";
  // top row: FLIGHT (left) and TIER (right), larger than Wallet's own header text
  const lab = (t, x, anchor) => { const p = textPathD(t, x, 60, 24, 700, 6, anchor); parts.push(fill(p.d, "#e8c97a", 0.95)); };
  if (o.flightLabel) { lab("FLIGHT", M, "start"); const v = textPathD(String(o.flightLabel).toUpperCase(), M, 114, 54, 500, 2); parts.push(fill(v.d, "#ffffff")); }
  const cy = 196, codeY = 344, timeY = 402;
  const c1 = textPathD(clip(String(o.fromCity || "").toUpperCase(), 17), M, cy, 33, 700, 6); parts.push(fill(c1.d, "#ffffff", 0.88));
  const c2 = textPathD(clip(String(o.toCity || "").toUpperCase(), 17), W - M, cy, 33, 700, 6, "end"); parts.push(fill(c2.d, "#ffffff", 0.88));
  const k1 = textPathD(String(o.from || ""), M - 6, codeY, 158, 800, -2); parts.push(fill(k1.d, "#ffffff"));
  const k2 = textPathD(String(o.to || ""), W - M + 6, codeY, 158, 800, -2, "end"); parts.push(fill(k2.d, "#ffffff"));
  // dashed line + plane between the two codes
  const lx1 = M + k1.w + 36, lx2 = W - M - k2.w - 36, ly = codeY - 66;
  if (lx2 - lx1 > 120) {
    const mid = (lx1 + lx2) / 2;
    parts.push(`<line x1="${lx1}" y1="${ly}" x2="${mid - 44}" y2="${ly}" stroke="#fff" stroke-opacity="0.55" stroke-width="5" stroke-dasharray="3 14" stroke-linecap="round"/>`);
    parts.push(`<line x1="${mid + 44}" y1="${ly}" x2="${lx2}" y2="${ly}" stroke="#fff" stroke-opacity="0.55" stroke-width="5" stroke-dasharray="3 14" stroke-linecap="round"/>`);
    // plane (nose to the right), ~60px
    // top-view airliner, nose to the right (drawn as plain shapes so it never depends on a font or icon set)
    parts.push(`<g transform="translate(${mid} ${ly}) scale(0.78) translate(-50 -50)" fill="#fff" fill-opacity="0.96"><path d="M3 46 Q3 41 12 41.5 L84 43.5 Q99 45.5 99 50 Q99 54.5 84 56.5 L12 58.5 Q3 59 3 54 Z"/><path d="M62 43.5 L38 6 L27 6 L44 43.5 Z"/><path d="M62 56.5 L38 94 L27 94 L44 56.5 Z"/><path d="M19 43.5 L9 25 L2 25 L9 43.5 Z"/><path d="M19 56.5 L9 75 L2 75 L9 56.5 Z"/></g>`);
  }
  if (o.depTime) { const t = textPathD(o.depTime, M, timeY, 42, 500, 1); parts.push(fill(t.d, "#ffffff", 0.9)); }
  if (o.arrTime) { const t = textPathD(o.arrTime, W - M, timeY, 42, 500, 1, "end"); parts.push(fill(t.d, "#ffffff", 0.9)); }
  const shadow = parts.map((p) => p.replace(/fill="#[0-9a-fA-F]{3,6}"/g, 'fill="#000"').replace(/stroke="#fff"/g, 'stroke="#000"'));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><filter id="sh" x="-5%" y="-10%" width="110%" height="120%"><feGaussianBlur stdDeviation="7"/></filter></defs><g filter="url(#sh)" opacity="0.75">${shadow.join("")}</g><g filter="url(#sh)" opacity="0.5">${shadow.join("")}</g>${parts.join("")}</svg>`);
}

// Airline brand colours for the pass background (white text on top). Unknown airlines keep the navy.
const AIRLINE_BRAND = {
  SV: [0, 120, 62], EK: [190, 20, 30], QR: [92, 6, 50], EY: [128, 96, 22], AI: [170, 30, 40], "6E": [38, 52, 140], IX: [200, 30, 40],
  UO: [110, 40, 130], CX: [0, 90, 72], SQ: [0, 38, 107], TK: [180, 10, 12], BA: [20, 60, 120], LH: [5, 22, 77], AA: [8, 90, 160],
  DL: [0, 41, 92], UA: [0, 41, 150], AF: [0, 33, 87], KL: [0, 110, 170], QF: [200, 0, 25], VS: [190, 10, 10], G9: [190, 16, 46],
  XY: [0, 110, 160], FZ: [190, 50, 25], WY: [150, 24, 44], GF: [120, 80, 20], MS: [0, 32, 91], SG: [190, 40, 30], QP: [200, 80, 10],
  VJ: [190, 25, 30], TG: [70, 20, 100], MH: [20, 40, 100], EI: [0, 110, 80], FR: [10, 50, 140], U2: [200, 80, 0], NH: [20, 40, 110], JL: [150, 20, 30],
};
// White silhouette of an airline logo (transparent background), or null when the logo is a full-bleed colour tile (then keep it as is).
async function whiteLogoPng(buf, size) {
  const { data, info } = await sharp(buf).ensureAlpha().resize(size, size, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 1 } }).raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => { const i = (y * info.width + x) * 4; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
  const corners = [px(1, 1), px(info.width - 2, 1), px(1, info.height - 2), px(info.width - 2, info.height - 2)];
  if (corners.reduce((a, b) => a + b, 0) / 4 < 240) return null;
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    const a = Math.max(0, Math.min(1, ((255 - lum) / 255) * 1.5));
    out[i] = out[i + 1] = out[i + 2] = 255; out[i + 3] = Math.round(a * 255 * (data[i + 3] / 255));
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

app.get("/pkpass-debug", (req, res) => {
  const out = { node: process.version };
  try {
    const ot = require("opentype.js"); out.keys = Object.keys(ot).slice(0, 12); out.loadSync = typeof ot.loadSync;
    const fp = require("path").join(__dirname, "assets", "fonts", "inter-700.woff"); out.file = require("fs").statSync(fp).size;
    const bb = require("fs").readFileSync(fp); const f = ot.parse(bb.buffer.slice(bb.byteOffset, bb.byteOffset + bb.byteLength)); out.loaded = !!f; out.family = f && f.names && f.names.fontFamily && f.names.fontFamily.en;
  } catch (e) { out.error = String(e && e.stack || e).slice(0, 400); }
  try { const t = textPathD("SKY ARISTOCRAT", 1069, 114, 54, 800, 1, "end"); out.tw = t.w; out.dlen = t.d.length; out.hasNaN = /NaN|Infinity/.test(t.d); const bad = t.d.search(/NaN|Infinity/); out.badAt = bad; out.sample = bad >= 0 ? t.d.slice(Math.max(0, bad - 60), bad + 40) : t.d.slice(0, 80);
    const per = {}; for (const ch of "SKYARISTOCRAT") { if (per[ch] !== undefined) continue; per[ch] = /NaN|Infinity/.test(textPathD(ch, 0, 50, 54, 800, 1).d); } out.perChar = per; } catch (e) { out.dbgErr = String(e).slice(0, 200); }
  res.json(out);
});
// Sample pass for design checks: open https://<backend>/pkpass-demo?style=ticket (or style=boarding) in Safari on an iPhone.
// Fixed sample flight, no user data. Remove once the Wallet design is final.
app.get("/pkpass-demo", async (req, res) => {
  try {
    const SAMPLES = {
      jed: { flightNumber: "SV1484", airline: "Saudia", from: "JED", to: "AQI", fromCity: "Jeddah", toCity: "Hafr Al-Batin", toCountry: "Saudi Arabia", date: "2026-12-10", departure: "09:20", arrival: "11:05", duration: "1h 45m", seat: "14A", gate: "A4", gmt: "GMT+3", utc: "2026-12-10T06:20:00Z" },
      bom: { flightNumber: "EK500", airline: "Emirates", from: "DXB", to: "BOM", fromCity: "Dubai", toCity: "Mumbai", toCountry: "India", date: "2026-12-12", departure: "08:30", arrival: "13:10", duration: "3h 10m", seat: "22F", gate: "B12", gmt: "GMT+4", utc: "2026-12-12T04:30:00Z" },
      jfk: { flightNumber: "BA117", airline: "British Airways", from: "LHR", to: "JFK", fromCity: "London", toCity: "New York", toCountry: "United States", date: "2026-12-14", departure: "10:25", arrival: "13:15", duration: "8h 50m", seat: "31A", gate: "", gmt: "GMT", utc: "2026-12-14T10:25:00Z" },
      syd: { flightNumber: "SQ231", airline: "Singapore Airlines", from: "SIN", to: "SYD", fromCity: "Singapore", toCity: "Sydney", toCountry: "Australia", date: "2026-12-16", departure: "23:55", arrival: "09:15", duration: "7h 20m", seat: "40K", gate: "C7", gmt: "GMT+8", utc: "2026-12-16T15:55:00Z" },
    };
    const k = SAMPLES[String(req.query.to || "jed")] ? String(req.query.to || "jed") : "jed";
    const { gmt, utc, ...f } = SAMPLES[k];
    const sample = { ...f, class: "Economy", tier: /^[A-Za-z. ]{2,18}$/.test(String(req.query.tier || "")) ? String(req.query.tier) : "Cloud Rider", depEpoch: Date.parse(utc), depGmt: gmt,
      passStyle: req.query.style === "boarding" ? "" : (req.query.style === "immersive" ? "immersive" : "ticket"), passTheme: req.query.theme === "airline" ? "airline" : "flownto" };
    const r = await axios.post(`http://127.0.0.1:${PORT}/generate-pkpass`, { flight: sample, passenger: "AMAN" }, { responseType: "arraybuffer", timeout: 40000 });
    res.setHeader("Content-Type", "application/vnd.apple.pkpass");
    res.send(Buffer.from(r.data));
  } catch (e) { res.status(500).send("demo failed: " + (e?.message || "")); }
});


app.post("/generate-pkpass", async (req, res) => {
  try {
    const { flight = {}, passenger } = req.body || {};
    console.log("[pkpass] Request received:", {
      from: flight.from,
      to: flight.to,
      airline: flight.airline,
      flightNumber: flight.flightNumber,
      passenger,
      hasDate: !!flight.date,
      hasPnr: !!flight.pnr,
    });
    if (!flight.from || !flight.to) {
      return res.status(400).json({ error: "Missing flight.from or flight.to" });
    }

    // Verify env vars are set
    const need = ["APPLE_PASS_SIGNER_CERT_B64", "APPLE_PASS_SIGNER_KEY_B64", "APPLE_PASS_WWDR_B64", "APPLE_PASS_PASSWORD", "APPLE_TEAM_ID"];
    for (const k of need) {
      if (!process.env[k]) return res.status(500).json({ error: `Missing env var: ${k}` });
    }

    // Decode + normalize certs to PEM format (handles PEM-with-Bag-Attributes OR DER input)
    const signerCert = toPemCert(Buffer.from(process.env.APPLE_PASS_SIGNER_CERT_B64, "base64"));
    const signerKey  = cleanPemBuffer(Buffer.from(process.env.APPLE_PASS_SIGNER_KEY_B64, "base64"));
    const wwdrCert   = toPemCert(Buffer.from(process.env.APPLE_PASS_WWDR_B64, "base64"));
    // If the user re-extracted the key with -nodes (unencrypted), no password needed
    const signerKeyPassphrase = process.env.APPLE_PASS_PASSWORD || undefined;

    // Format date for display
    const dateStr = passIsoDate(flight.date) || flight.date || "";
    const serialNumber = `${flight.from}-${flight.to}-${flight.date || "x"}-${flight.flightNumber || "x"}-${Date.now()}`;

    // QR payload: a real BCBP string only when the flight carries one (bcbpData, e.g. scanned from the airline's own pass).
    // Without it we do NOT fake an IATA "M1..." boarding-pass string (it looks real but no gate scanner accepts it): the QR holds a plain keepsake line.
    const realBcbp = typeof flight.bcbpData === "string" && flight.bcbpData.trim().length >= 20 ? flight.bcbpData : null;

    // Coerce all field values to non-empty strings — Apple Wallet rejects passes
    // with null/undefined values and shows "type is missing" or fails silently.
    const s = (v, fallback = "—") => {
      if (v === null || v === undefined) return fallback;
      const str = String(v).trim();
      return str === "" || str === "null" || str === "undefined" ? fallback : str;
    };
    // True only when a value carries real data (not the "—" placeholder).
    const has = (v) => {
      if (v === null || v === undefined) return false;
      const str = String(v).trim().toLowerCase();
      return str !== "" && str !== "—" && str !== "n/a" && str !== "null" && str !== "undefined" && str !== "tba";
    };
    // Build a field object, or null to drop it — a Wallet pass looks premium
    // when it shows only the data it actually has, not rows of "—".
    const fld = (key, label, value, extra = {}) => has(value) ? { key, label, value: String(value).trim(), ...extra } : null;

    const flightNo   = s(flight.flightNumber, "");
    const airlineIata = ((String(flight.flightNumber || "").toUpperCase().replace(/[\s-]/g, "").match(/^([A-Z0-9]{2})\d/) || [])[1]) || String(flight.flightNumber || "").replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase();
    const flightNum   = parseInt(String(flight.flightNumber || "").replace(/\D/g, ""), 10);
    const isoDay = passIsoDate(flight.date);
    // Only trust a real absolute departure moment (the app computes it in the airport's own time zone).
    // The old code read the airport's local clock as if it were UTC, which put the lock-screen reminder hours off.
    const depEpochMs = Number(flight.depEpoch);
    const relevantDate = Number.isFinite(depEpochMs) && depEpochMs > 946684800000 && depEpochMs < 4102444800000 && depEpochMs > Date.now() - 12 * 3600 * 1000
      ? new Date(depEpochMs).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
    const depGmtTag = /^GMT([+-]\d{1,2}(:\d{2})?)?$/.test(String(flight.depGmt || "")) ? String(flight.depGmt) : "";

    // Build pass.json — every value forced to a clean string
    const passData = {
      formatVersion: 1,
      passTypeIdentifier: "pass.com.flownto.boarding",
      teamIdentifier: s(process.env.APPLE_TEAM_ID, "329H67W845"),
      serialNumber: s(serialNumber),
      organizationName: "Flownto",
      description: "Boarding Pass",
      logoText: s(flight.airline, "Flownto"),
      // Navy + gold theme matching the in-app frosted-glass boarding pass.
      // Apple requires rgb() strings here — hex values are rejected and the pass
      // falls back to the default white template.
      backgroundColor: "rgb(10, 20, 36)",      // #0a1424 — mid-tone of the app's navy glass card
      foregroundColor: "rgb(255, 255, 255)",   // white values
      labelColor: "rgb(212, 167, 74)",         // #d4a74a — app gold for labels
      ...(relevantDate ? { relevantDate } : {}),
      boardingPass: {
        transitType: "PKTransitTypeAir",
        // Header — small, top-right next to the logo
        headerFields: [
          fld("flight", "FLIGHT", flightNo || null),
        ].filter(Boolean),
        // Primary — the giant FROM → ✈ → TO row
        primaryFields: [
          { key: "from", label: s(flight.fromCity, s(flight.from, "FROM")), value: s(flight.from, "—") },
          { key: "to",   label: s(flight.toCity,   s(flight.to,   "TO")),   value: s(flight.to,   "—") }
        ],
        // Secondary — always-present essentials
        secondaryFields: [
          fld("passenger", "PASSENGER", passenger ? String(passenger).toUpperCase() : null),
          fld("date",      "DATE",      dateStr),
        ].filter(Boolean),
        // Auxiliary — only what we actually know (no "—" rows)
        auxiliaryFields: [
          fld("gate",     "GATE",     flight.gate),
          fld("seat",     "SEAT",     flight.seat),
          fld("boarding", "BOARDING", (() => { const b = has(flight.boarding) ? flight.boarding : flight.departure; return has(b) && depGmtTag && /^\d{1,2}:\d{2}$/.test(String(b).trim()) ? `${String(b).trim()} ${depGmtTag}` : b; })()),
        ].filter(Boolean),
        backFields: [
          fld("bookingref", "Booking Reference", has(flight.pnr) ? flight.pnr : flight.bookingRef),
          fld("terminal",   "Terminal",          flight.terminal),
          fld("arrival",    "Arrival Time",      flight.arrival),
          fld("airline",    "Airline",           flight.airline),
          ...(realBcbp ? [] : [{ key: "keepsake", label: "Note", value: "A keepsake of your trip from Flownto. It is not valid for boarding: use your airline's own boarding pass at the airport." }]),
          { key: "note", label: "Generated by", value: "Flownto · flownto.app" },
        ].filter(Boolean)
      },
      // Flight semantics — unlocks Wallet's flight-aware UI ("Time to leave",
      // live gate, airport info) when the codes are present.
      semantics: {
        ...(airlineIata ? { airlineCode: `${airlineIata}${Number.isFinite(flightNum) ? " " + flightNum : ""}` } : {}),
        ...(Number.isFinite(flightNum) ? { flightNumber: flightNum } : {}),
        ...(has(flight.from) ? { departureAirportCode: String(flight.from).trim().toUpperCase() } : {}),
        ...(has(flight.to)   ? { arrivalAirportCode:   String(flight.to).trim().toUpperCase() } : {}),
        ...(relevantDate ? { originalDepartureDate: relevantDate } : {}),
        ...(has(flight.airline) ? { transitProvider: String(flight.airline).trim() } : {}),
      },
      // A barcode is optional in a pass. Only attach one when we hold the airline's real
      // boarding-pass data (BCBP); a made-up code would not scan and would only mislead.
      ...(realBcbp ? { barcodes: [{
        format: "PKBarcodeFormatQR",
        message: realBcbp,
        messageEncoding: "iso-8859-1",
        altText: s(flight.pnr, s(flight.bookingRef, s(flight.flightNumber, "Boarding Pass"))),
      }] } : {}),
    };

    console.log("[pkpass] Generated pass.json preview:",
      JSON.stringify({ ...passData, boardingPass: undefined, barcodes: undefined }));

    const icons = { ...(await loadPassIcons()) };

    // Use the real airline logo top-left (matches the in-app boarding pass).
    // Same source the app uses. Falls back to the Flownto gold mark on miss.
    const AIRLINE_NAME_TO_IATA = {
      "saudia":"SV","saudi arabian airlines":"SV","indigo":"6E","emirates":"EK","etihad":"EY",
      "etihad airways":"EY","gulf air":"GF","air arabia":"G9","jazeera airways":"J9","kuwait airways":"KU",
      "oman air":"WY","flynas":"XY","flyadeal":"F3","flydubai":"FZ","air india":"AI","qatar airways":"QR",
      "turkish airlines":"TK","british airways":"BA","lufthansa":"LH","klm":"KL","air france":"AF",
      "singapore airlines":"SQ","cathay pacific":"CX","qantas":"QF","american airlines":"AA",
      "delta":"DL","delta air lines":"DL","united":"UA","united airlines":"UA",
    };
    const logoCode = airlineIata || AIRLINE_NAME_TO_IATA[String(flight.airline || "").trim().toLowerCase()] || "";
    if (logoCode) {
      try {
        const alr = await axios.get(`https://images.kiwi.com/airlines/64x64/${logoCode}.png`, {
          responseType: "arraybuffer", timeout: 6000,
        });
        const asrc = Buffer.from(alr.data);
        // Apple scales logo.png to the slot HEIGHT regardless of pixel size, so
        // shrinking the image does nothing — instead keep a full-size canvas and
        // pad the mark to ~78% so it renders visually smaller next to the name.
        const clear = { r: 0, g: 0, b: 0, alpha: 0 };
        const box = async (n) => {
          const inner = Math.round(n * 0.78);
          const m = Math.round((n - inner) / 2);
          return sharp(asrc)
            .resize(inner, inner, { fit: "contain", background: clear })
            .extend({ top: m, bottom: n - inner - m, left: m, right: n - inner - m, background: clear })
            .png().toBuffer();
        };
        icons["logo.png"]    = await box(50);
        icons["logo@2x.png"] = await box(100);
        icons["logo@3x.png"] = await box(150);
      } catch (e) {
        console.warn("[pkpass] airline logo fetch failed, keeping Flownto mark:", e?.message);
      }
    }

    // ── Premium styles ───────────────────────────────────────────────────────────────────────
    // Wallet's boardingPass layout cannot show a photo. Two photo layouts are offered, chosen by flight.passStyle:
    //   "immersive": eventTicket with the destination country's photo as the full-card background (Wallet blurs it).
    //   "ticket":    storeCard with a tall photo strip; the route (city names, big codes, times) is drawn INTO the strip,
    //                the pass takes the airline's colour and a white (transparent) airline logo (flight.passTheme "airline"),
    //                or the Flownto navy + Flownto logo (passTheme "flownto").
    // Any failure (no Pexels key, photo fetch, sharp) keeps the normal boarding pass.
    const passStyle = String(flight.passStyle || "");
    const theme = String(flight.passTheme || "flownto");
    let photoFiles = null, brandRgb = null, whiteLogo = null;
    if (passStyle === "immersive" || passStyle === "ticket") {
      try {
        const place = String(flight.toCountry || flight.toCity || "").trim();
        if (!place || !process.env.PEXELS_KEY) throw new Error("no place / key");
        const pr = await axios.get(`https://api.pexels.com/v1/search?query=${encodeURIComponent(place + " landmark travel")}&per_page=5&orientation=landscape`,
          { headers: { Authorization: process.env.PEXELS_KEY }, timeout: 6000 });
        const ph = (pr.data?.photos || [])[0];
        if (!ph) throw new Error("no photo");
        const base = String(ph.src?.original || ph.src?.large2x || "").split("?")[0];
        const shaded = async (W, H, stops, overlay) => {
          const img = await axios.get(`${base}?auto=compress&cs=tinysrgb&fit=crop&w=${W}&h=${H}`, { responseType: "arraybuffer", timeout: 9000 });
          const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">${stops.map(([o, a]) => `<stop offset="${o}" stop-color="#0a1424" stop-opacity="${a}"/>`).join("")}</linearGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/></svg>`);
          return sharp(Buffer.from(img.data)).resize(W, H, { fit: "cover" }).composite([{ input: svg }, ...(overlay ? [{ input: overlay }] : [])]).png().toBuffer();
        };
        if (passStyle === "immersive") {
          const big = await shaded(540, 660, [[0, 0.30], [0.5, 0.45], [1, 0.72]]);
          photoFiles = {
            "background@3x.png": big,
            "background@2x.png": await sharp(big).resize(360, 440).png().toBuffer(),
            "background.png":    await sharp(big).resize(180, 220).png().toBuffer(),
          };
        } else {
          const W = 1125, H = 432;
          const hhmm = (v) => { const m = String(v || "").match(/(\d{1,2}):(\d{2})/); return m ? `${m[1].padStart(2, "0")}:${m[2]}` : ""; };
          const text = ticketTextSvg(W, H, {
            from: s(flight.from, ""), to: s(flight.to, ""), fromCity: has(flight.fromCity) ? flight.fromCity : "", toCity: has(flight.toCity) ? flight.toCity : "",
            depTime: hhmm(flight.departure), arrTime: hhmm(flight.arrival), tier: has(flight.tier) ? String(flight.tier).slice(0, 18) : "",
            flightLabel: (airlineIata && Number.isFinite(flightNum)) ? `${airlineIata} ${flightNum}` : s(flight.flightNumber, ""),
          });
          const big = await shaded(W, H, [[0, 0.78], [0.25, 0.55], [0.5, 0.45], [0.8, 0.80], [1, 0.95]], text);
          photoFiles = {
            "strip@3x.png": big,
            "strip@2x.png": await sharp(big).resize(750, 288).png().toBuffer(),
            "strip.png":    await sharp(big).resize(375, 144).png().toBuffer(),
          };
          if (theme === "airline" && AIRLINE_BRAND[airlineIata]) {
            brandRgb = AIRLINE_BRAND[airlineIata];
            try {
              const lr = await axios.get(`https://images.kiwi.com/airlines/128x128/${airlineIata}.png`, { responseType: "arraybuffer", timeout: 6000 });
              const lb = Buffer.from(lr.data);
              const w1 = await whiteLogoPng(lb, 150);
              if (w1) whiteLogo = { "logo@3x.png": w1, "logo@2x.png": await sharp(w1).resize(100, 100).png().toBuffer(), "logo.png": await sharp(w1).resize(50, 50).png().toBuffer() };
            } catch (e) { console.warn("[pkpass] white logo:", e?.message); }
          }
        }
      } catch (e) {
        console.warn("[pkpass] photo style unavailable, using boarding pass:", e?.message);
      }
    }
    if (photoFiles) {
      const baseIcons = await loadPassIcons();
      const useAirline = !!(brandRgb && whiteLogo);
      // header logo: the airline's white logo on the airline colour, otherwise the real Flownto mark (transparent) on navy
      let tLogo = null;
      if (!useAirline) {
        try {
          const raw = require("fs").readFileSync(require("path").join(__dirname, "assets", "flownto-logo-transparent.png"));
          const mk = async (n) => {
            const inner = Math.round(n * 0.58), m = Math.round((n - inner) / 2), clear = { r: 0, g: 0, b: 0, alpha: 0 };
            return sharp(raw).resize(inner, inner, { fit: "contain", background: clear }).extend({ top: m, bottom: n - inner - m, left: m, right: n - inner - m, background: clear }).png().toBuffer();
          };
          tLogo = { "logo.png": await mk(50), "logo@2x.png": await mk(100), "logo@3x.png": await mk(150) };
        } catch (e) { console.warn("[pkpass] transparent logo:", e?.message); }
      }
      for (const k of ["logo.png", "logo@2x.png", "logo@3x.png"]) {
        const v = useAirline ? whiteLogo[k] : (tLogo ? tLogo[k] : baseIcons[k]);
        if (v) icons[k] = v;
      }
      delete passData.boardingPass;
      passData.description = "Flight ticket";
      passData.logoText = useAirline ? s(flight.airline, "") : "FLOWNTO";
      if (useAirline) {
        passData.backgroundColor = `rgb(${brandRgb.join(", ")})`;
        const tint = brandRgb.map((c) => Math.round(c * 0.25 + 255 * 0.75));
        passData.labelColor = `rgb(${tint.join(", ")})`;
      } else passData.labelColor = "rgb(232, 201, 122)";
      const tier = has(flight.tier) ? String(flight.tier).slice(0, 18) : null;
      const dur = has(flight.duration) ? flight.duration : null;
      const dep = (() => { const b = has(flight.departure) ? flight.departure : null; return b && depGmtTag && /^\d{1,2}:\d{2}$/.test(String(b).trim()) ? `${String(b).trim()} ${depGmtTag}` : b; })();
      const pax = passenger ? String(passenger).toUpperCase() : null;
      const airlineFlight = [has(flight.airline) ? String(flight.airline).trim() : "", flightNo].filter(Boolean).join(" · ");
      const flightLabel = airlineIata && Number.isFinite(flightNum) ? `${airlineIata} ${flightNum}` : (flightNo || null);
      const back = [
        fld("route", "Route", (has(flight.fromCity) && has(flight.toCity)) ? `${flight.fromCity} → ${flight.toCity}` : null),
        fld("airline", "Airline", flight.airline),
        fld("depart", "Departs", dep),
        fld("seat", "Seat", flight.seat),
        fld("gate", "Gate", flight.gate),
        fld("terminal", "Terminal", flight.terminal),
        fld("bookingref", "Booking Reference", has(flight.pnr) ? flight.pnr : flight.bookingRef),
        fld("arrival", "Arrival Time", flight.arrival),
        ...(realBcbp ? [] : [{ key: "keepsake", label: "Note", value: "A keepsake of your trip from Flownto. It is not valid for boarding: use your airline's own boarding pass at the airport." }]),
        { key: "note", label: "Generated by", value: "Flownto · flownto.app" },
      ].filter(Boolean);
      const header = [fld("tier", "TIER", tier)].filter(Boolean);   // tier sits top-right in the header; flight is drawn (larger) into the strip
      if (passStyle === "immersive") {
        passData.eventTicket = {
          headerFields: [fld("tier", "TRAVELLER TIER", tier)].filter(Boolean),
          primaryFields: [{ key: "route", label: (has(flight.fromCity) && has(flight.toCity)) ? `${String(flight.fromCity).toUpperCase()}  →  ${String(flight.toCity).toUpperCase()}` : "ROUTE", value: `${s(flight.from, "—")} → ${s(flight.to, "—")}` }],
          secondaryFields: [fld("depart", "DEPARTS", dep), fld("duration", "DURATION", dur), fld("date", "DATE", dateStr)].filter(Boolean),
          auxiliaryFields: [fld("airline", "AIRLINE", airlineFlight || null), fld("passenger", "PASSENGER", pax)].filter(Boolean),
          backFields: back,
        };
      } else {
        // the route is already drawn into the strip; storeCard puts secondary + auxiliary in ONE row (max 4)
        passData.storeCard = {
          headerFields: header,
          secondaryFields: [fld("passenger", "PASSENGER", pax), fld("date", "DATE", dateStr)].filter(Boolean),
          auxiliaryFields: [fld("duration", "DURATION", dur), fld("seat", "SEAT", has(flight.seat) ? flight.seat : (flight.class || "Economy"))].filter(Boolean),
          backFields: back,
        };
      }
      if (realBcbp) passData.barcodes = [{ format: "PKBarcodeFormatQR", message: realBcbp, messageEncoding: "iso-8859-1", altText: s(flight.pnr, s(flight.bookingRef, "Boarding Pass")) }];
      else if (passStyle === "ticket") passData.barcodes = [{ format: "PKBarcodeFormatQR", message: "https://flownto.app", messageEncoding: "iso-8859-1", altText: "flownto.app · journal logs" }];
      else delete passData.barcodes;
    }

    const passBuffers = {
      "pass.json": Buffer.from(JSON.stringify(passData)),
      ...icons,
      ...(photoFiles || {}),
    };

    let pass, buffer;
    try {
      pass = new PKPass(passBuffers, {
        wwdr: wwdrCert,
        signerCert,
        signerKey,
        signerKeyPassphrase,
      });
      buffer = pass.getAsBuffer();
      console.log("[pkpass] Bundle generated successfully, size:", buffer.length, "bytes");
    } catch (passErr) {
      console.error("[pkpass] PKPass construction failed:", passErr?.message, passErr?.stack);
      return res.status(500).json({
        error: "Pass generation failed: " + (passErr?.message || "unknown"),
        stage: "construction",
      });
    }

    res.setHeader("Content-Type", "application/vnd.apple.pkpass");
    res.setHeader("Content-Disposition", `attachment; filename="flownto-${s(flight.from, "flight")}-${s(flight.to, "pass")}.pkpass"`);
    res.send(buffer);
  } catch (err) {
    console.error("[pkpass] outer error:", err?.message, err?.stack);
    res.status(500).json({ error: err?.message || "Pass generation failed" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AVIATION NEWS — merged, de-duped, low-volume feed for the in-app news bell.
// Pulls a couple of standard RSS feeds, strips them to {title, summary, url,
// source, date}, caches for 30 min. The app only surfaces the top few and
// notifies at most once a day, so the raw feed volume doesn't matter.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require("crypto");

const NEWS_FEEDS = [
  { url: "https://simpleflying.com/feed/",   source: "Simple Flying" },
  { url: "https://onemileatatime.com/feed/", source: "One Mile at a Time" },
];

let _newsCache = { at: 0, items: [] };

const _entities = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#8217;": "’", "&#8216;": "‘", "&#8220;": "“", "&#8221;": "”", "&#8211;": "–", "&#8212;": "—", "&nbsp;": " " };
const decodeEntities = (s) => String(s || "").replace(/&#?\w+;/g, (m) => _entities[m] || m);
const stripHtml = (s) => decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function parseRss(xml, source) {
  const out = [];
  const blocks = String(xml).split(/<item[ >]/).slice(1);
  for (const b of blocks) {
    const pick = (tag) => {
      const m = b.match(new RegExp(`<${tag}(?:[^>]*)>([\\s\\S]*?)<\\/${tag}>`));
      return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim() : "";
    };
    const title = stripHtml(pick("title"));
    const link  = stripHtml(pick("link")) || (b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || "";
    const desc  = stripHtml(pick("description")).slice(0, 260);
    const pub   = pick("pubDate") || pick("dc:date") || pick("published");
    const date  = pub ? new Date(pub) : null;
    if (title && link) {
      out.push({
        id: crypto.createHash("sha1").update(link).digest("hex").slice(0, 12),
        title, summary: desc, url: link, source,
        date: date && !isNaN(date) ? date.toISOString() : new Date().toISOString(),
      });
    }
  }
  return out;
}

async function loadNews() {
  if (Date.now() - _newsCache.at < 30 * 60 * 1000 && _newsCache.items.length) return _newsCache.items;
  const all = [];
  await Promise.all(NEWS_FEEDS.map(async (f) => {
    try {
      const r = await axios.get(f.url, { timeout: 10000, headers: { "User-Agent": "FlowntoNews/1.0" } });
      all.push(...parseRss(r.data, f.source));
    } catch (e) {
      console.warn("[news] feed failed:", f.source, e?.message);
    }
  }));
  const seen = new Set();
  const items = all
    .filter((it) => (seen.has(it.id) ? false : seen.add(it.id)))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 10);
  if (items.length) _newsCache = { at: Date.now(), items };
  return _newsCache.items;
}

app.get("/news", async (req, res) => {
  try {
    const items = await loadNews();
    res.set("Cache-Control", "public, max-age=900");
    res.json({ items, latestId: items[0]?.id || null, count: items.length });
  } catch (err) {
    console.error("[news] error:", err?.message);
    res.status(500).json({ items: [], latestId: null, error: "news unavailable" });
  }
});

// ── START SERVER ──────────────────────────────────────────────
// ── Flight alerts (APNs) — see push.js ──
const { createPush } = require("./push");
const push = createPush({
  fetchFlight: async (fn, date, maxAge) =>
    (await axios.get(`http://127.0.0.1:${PORT}/flight-info`, { params: { flightNumber: fn, date, maxAge }, timeout: 60000 })).data,
});
app.post("/watch", (req, res) => {
  const r = push.register(req.body?.token, req.body?.flights, req.body?.lang);
  res.status(r.error ? 400 : 200).json(r);
});

// Non-secret status so setup can be verified without reading Render logs.
app.post("/push/test", async (req, res) => {
  const r = await push.sendTest(req.body?.token, req.body?.delaySec);
  res.status(r.ok ? 200 : 400).json({ ok: !!r.ok, status: r.status, reason: r.reason, env: r.env, scheduled: r.scheduled });
});
app.get("/push/status", (req, res) => res.json({ apnsConfigured: push.enabled, watches: push._watches().size, key: push.keyInfo() }));

// ── Flight writes relayed through the backend (see firestoreAdmin.js) ──
const firestoreAdmin = require("./firestoreAdmin");
app.post("/flights/add", async (req, res) => {
  try {
    const { idToken, flight } = req.body || {};
    if (!idToken || !flight) return res.status(400).json({ ok: false, reason: "missing idToken or flight" });
    const r = await firestoreAdmin.addFlight(idToken, flight);
    res.json({ ok: true, id: r.id });
  } catch (err) {
    console.error("[flights/add] error:", err?.message);
    res.status(400).json({ ok: false, reason: err?.message || "failed" });
  }
});
app.post("/flights/delete", async (req, res) => {
  try {
    const { idToken, firebaseId } = req.body || {};
    if (!idToken || !firebaseId) return res.status(400).json({ ok: false, reason: "missing idToken or firebaseId" });
    const r = await firestoreAdmin.deleteFlight(idToken, firebaseId);
    res.status(r.deleted ? 200 : 400).json({ ok: r.deleted, reason: r.reason });
  } catch (err) {
    console.error("[flights/delete] error:", err?.message);
    res.status(400).json({ ok: false, reason: err?.message || "failed" });
  }
});
app.get("/flights/relay-status", (req, res) => res.json({ enabled: firestoreAdmin.enabled() }));

// ── FLIGHT PRICES (Travelpayouts / Aviasales Flight Data API) ─────────────────
// Cached fares that Aviasales users found in the last ~48 h (not a live search). The token stays here on
// the server (Render env TRAVELPAYOUTS_TOKEN); the app only gets prices + a partner link that carries our
// marker. Answers are cached 3 h so the cards open instantly and we stay far below the API limits.
const TP_TOKEN = process.env.TRAVELPAYOUTS_TOKEN || "";
const TP_MARKER = process.env.TRAVELPAYOUTS_MARKER || "728476";
const TP_TRS = process.env.TRAVELPAYOUTS_TRS || "607093";          // the "Mobile app" project
const flightPriceCache = new Map();
const tpLinkCache = new Map();

// Partner link for an Aviasales URL: the official Links API (short tp.st link) when it answers,
// else the documented tp.media redirect with the same marker/project.
async function tpPartnerLink(url) {
  if (tpLinkCache.has(url)) return tpLinkCache.get(url);
  let out = `https://tp.media/r?marker=${TP_MARKER}&trs=${TP_TRS}&p=4114&campaign_id=100&u=${encodeURIComponent(url)}`;
  try {
    const r = await axios.post("https://api.travelpayouts.com/links/v1/create",
      { trs: +TP_TRS, marker: +TP_MARKER, shorten: true, links: [{ url }] },
      { headers: { "X-Access-Token": TP_TOKEN, "Content-Type": "application/json" }, timeout: 6000 });
    const l = r.data?.result?.links?.[0];
    if (l?.partner_url) out = l.partner_url;
  } catch { /* keep the redirect link */ }
  tpLinkCache.set(url, out);
  if (tpLinkCache.size > 2000) tpLinkCache.delete(tpLinkCache.keys().next().value);
  return out;
}

// ── PRICE TRACKING (watch a route-month, store a daily fare snapshot, serve the history) ─────────────────────
// Data = the cached fares behind /flight-prices (Travelpayouts/Aviasales: what travellers searched in the last ~48 h),
// so the chart is "fares seen", not live prices. The history is ours: every daily snapshot we keep is data nobody else has.
const PW_RE = /^[A-Z]{3}$/;
const PW_MONTH = /^\d{4}-\d{2}$/;
const pwNorm = (q) => ({ from: String(q.from || "").toUpperCase().slice(0, 3), to: String(q.to || "").toUpperCase().slice(0, 3),
  month: String(q.month || "").slice(0, 7), currency: (/^[a-z]{3}$/i.test(q.currency || "") ? q.currency : "usd").toUpperCase() });
const pwValid = (w) => PW_RE.test(w.from) && PW_RE.test(w.to) && w.from !== w.to && PW_MONTH.test(w.month);

async function pwSnapshot(w) {
  const r = await axios.get(`http://127.0.0.1:${PORT}/flight-prices`, { params: { from: w.from, to: w.to, month: w.month, currency: w.currency.toLowerCase() }, timeout: 30000 });
  const d = r.data;
  if (!d?.ok || !d.cheapest || !Array.isArray(d.days) || !d.days.length) return { ok: false, reason: "no_fares" };
  const byDate = {};
  d.days.forEach((x) => { byDate[x.date] = x.price; });
  const prices = d.days.map((x) => x.price);
  const point = {
    min: d.cheapest.price, minDate: String(d.cheapest.departAt || "").slice(0, 10) || null, airline: d.cheapest.airline || "",
    transfers: d.cheapest.transfers ?? null, avg: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length), dates: prices.length,
    byDate, takenAt: new Date().toISOString(),
  };
  const day = new Date().toISOString().slice(0, 10);
  const merged = await firestoreAdmin.appendPricePoint(w, day, point);
  return { ok: true, day, point: merged };
}

// the seed list: routes worth recording even before anyone watches them (history starts on day one). Override with PRICE_SEED_ROUTES.
const PW_SEED = (process.env.PRICE_SEED_ROUTES || "JED-BOM,BOM-JED,DEL-JED,JED-DEL,LKO-JED,DXB-BOM,BOM-DXB,BOM-DEL,DEL-BOM,JFK-LHR,LHR-JFK,LAX-JFK,JFK-LAX,SYD-MEL,MEL-SYD,LAX-SYD,SYD-LAX,SIN-BKK,DXB-LHR,LHR-DXB,DEL-LHR,LHR-DEL,JFK-DEL,DEL-JFK,YYZ-DEL,DOH-LHR,JED-LHR,RUH-DXB,DXB-RUH,DMM-DXB")
  .split(",").map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z]{3}-[A-Z]{3}$/.test(x));
function pwMonths() {
  const d = new Date(); const out = [];
  for (let i = 0; i < 2; i++) { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1)); out.push(`${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`); }
  return out;
}
let pwRunning = false, pwLast = null;
async function pwRunAll() {
  if (pwRunning || !firestoreAdmin.enabled()) return pwLast;
  pwRunning = true;
  const started = Date.now(); let ok = 0, empty = 0, failed = 0;
  try {
    const targets = new Map();
    for (const w of await firestoreAdmin.listActiveWatchKeys()) targets.set(firestoreAdmin.histKey(w), w);
    for (const rt of PW_SEED) for (const m of pwMonths()) { const [f, t] = rt.split("-"); const w = { from: f, to: t, month: m, currency: "USD" }; targets.set(firestoreAdmin.histKey(w), w); }
    const list = [...targets.values()].slice(0, 400);
    for (const w of list) {
      try { const r = await pwSnapshot(w); r.ok ? ok++ : empty++; } catch (e) { failed++; console.error("[price-snapshot]", w.from, w.to, w.month, e?.message); }
      await new Promise((r) => setTimeout(r, 350));   // be polite to the fares API
    }
    pwLast = { at: new Date().toISOString(), targets: list.length, ok, empty, failed, ms: Date.now() - started };
    console.log("[price-snapshot] done", JSON.stringify(pwLast));
  } finally { pwRunning = false; }
  return pwLast;
}
// every 6 hours while the server is up (first run a few minutes after boot); the secret endpoint below lets an outside cron trigger it too
if (process.env.PRICE_SNAPSHOT_AUTORUN !== "0") {
  setTimeout(() => { pwRunAll().catch(() => {}); setInterval(() => pwRunAll().catch(() => {}), 6 * 3600 * 1000); }, 4 * 60 * 1000);
}
app.post("/price-snapshot/run", async (req, res) => {
  const secret = process.env.PRICE_SNAPSHOT_KEY;
  if (!secret) return res.status(503).json({ ok: false, reason: "not_configured" });
  if (req.get("x-snapshot-key") !== secret) return res.status(401).json({ ok: false });
  if (pwRunning) return res.json({ ok: true, running: true, last: pwLast });
  pwRunAll().catch(() => {});   // runs in the background; poll /price-snapshot/status
  res.json({ ok: true, started: true });
});
app.get("/price-snapshot/status", (req, res) => res.json({ ok: true, running: pwRunning, last: pwLast, seedRoutes: PW_SEED.length, firestore: firestoreAdmin.enabled() }));

app.get("/price-history", async (req, res) => {
  const w = pwNorm(req.query);
  if (!pwValid(w)) return res.status(400).json({ ok: false, reason: "bad_request" });
  if (!firestoreAdmin.enabled()) return res.json({ ok: false, reason: "not_configured" });
  try {
    const points = await firestoreAdmin.getPriceHistory(w);
    // trim the per-date maps unless asked for (keeps the answer small)
    const slim = req.query.dates === "1" ? points : points.map(({ byDate, ...p }) => p);
    res.set("Cache-Control", "public, max-age=300");
    res.json({ ok: true, ...w, points: slim });
  } catch (e) { res.json({ ok: false, reason: "unavailable" }); }
});

app.post("/price-watch", async (req, res) => {
  try {
    const { idToken } = req.body || {};
    const w = pwNorm(req.body || {});
    if (!idToken || !pwValid(w)) return res.status(400).json({ ok: false, reason: "bad_request" });
    const { id } = await firestoreAdmin.upsertWatch(idToken, w);
    let snap = null;
    try { snap = await pwSnapshot(w); } catch {}
    const points = (await firestoreAdmin.getPriceHistory(w)).map(({ byDate, ...p }) => p);
    res.json({ ok: true, id, ...w, points, snapshot: snap && snap.ok });
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/price-watch/delete", async (req, res) => {
  try {
    const { idToken, id } = req.body || {};
    if (!idToken || !id) return res.status(400).json({ ok: false, reason: "bad_request" });
    const r = await firestoreAdmin.deleteWatch(idToken, id);
    res.status(r.deleted ? 200 : 400).json({ ok: r.deleted, reason: r.reason });
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/price-watches", async (req, res) => {
  try {
    const { idToken } = req.body || {};
    if (!idToken) return res.status(400).json({ ok: false, reason: "bad_request" });
    res.json({ ok: true, watches: await firestoreAdmin.listUserWatches(idToken) });
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});

// ── CABIN GAMES: one weekly board per game (gtg, pm, sky), the last 4 weeks' winners, the all-time best week (rules: gameScores.js) ──────
const gamesOff = (res) => res.json({ ok: false, reason: "not_configured" });
const gameOf = (req) => String((req.query && req.query.game) || (req.body && req.body.game) || "gtg");
app.post("/games/score", async (req, res) => {
  try {
    if (!firestoreAdmin.enabled()) return gamesOff(res);
    const { idToken } = req.body || {};
    if (!idToken) return res.status(400).json({ ok: false, reason: "bad_request" });
    const r = await firestoreAdmin.submitScore(idToken, req.body, req.ip);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/nickname", async (req, res) => {
  try {
    if (!firestoreAdmin.enabled()) return gamesOff(res);
    const { idToken, nickname, country } = req.body || {};
    if (!idToken || (!nickname && !country)) return res.status(400).json({ ok: false, reason: "bad_request" });
    const r = await firestoreAdmin.setNickname(idToken, nickname, country);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/account/delete", async (req, res) => {   // removes the caller's Firebase login (their data is wiped by the app first); the token proves who is asking
  try {
    if (!firestoreAdmin.enabled()) return res.json({ ok: false, reason: "not_configured" });
    const { idToken } = req.body || {};
    if (!idToken) return res.status(400).json({ ok: false, reason: "bad_request" });
    res.json(await firestoreAdmin.deleteAuthUser(idToken));
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/delete", async (req, res) => {   // Delete account: wipes the player's nickname, scores and past-winner rows
  try {
    if (!firestoreAdmin.enabled()) return gamesOff(res);
    const { idToken } = req.body || {};
    if (!idToken) return res.status(400).json({ ok: false, reason: "bad_request" });
    res.json(await firestoreAdmin.deleteGameData(idToken));
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/leaderboard", async (req, res) => {   // POST so the player's token can mark their own row; GET gives the plain list
  try { if (!firestoreAdmin.enabled()) return gamesOff(res); res.json(await firestoreAdmin.getLeaderboard((req.body || {}).idToken, gameOf(req), 50)); }
  catch (e) { res.json({ ok: false, reason: "unavailable" }); }
});
app.get("/games/leaderboard", async (req, res) => {
  try { if (!firestoreAdmin.enabled()) return gamesOff(res); res.set("Cache-Control", "public, max-age=30"); res.json(await firestoreAdmin.getLeaderboard(null, gameOf(req), 50)); }
  catch (e) { res.json({ ok: false, reason: "unavailable" }); }
});
app.get("/games/hall", async (req, res) => {
  try { if (!firestoreAdmin.enabled()) return gamesOff(res); res.set("Cache-Control", "public, max-age=120"); res.json(await firestoreAdmin.getHall(gameOf(req))); }
  catch (e) { res.json({ ok: false, reason: "unavailable" }); }
});
app.post("/games/report", async (req, res) => {   // a player reports a name they find offensive; the owner hides it with /games/admin/hide
  try {
    if (!firestoreAdmin.enabled()) return gamesOff(res);
    const { idToken, nickname } = req.body || {};
    if (!idToken || !nickname) return res.status(400).json({ ok: false, reason: "bad_request" });
    res.json(await firestoreAdmin.reportNickname(idToken, nickname));
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/admin/block", async (req, res) => {   // add a word to the name blocklist; players already carrying it are renamed and hidden at once
  try {
    const key = process.env.GAMES_ADMIN_KEY, { adminKey, word } = req.body || {};
    if (!key || adminKey !== key || !word) return res.status(403).json({ ok: false, reason: "forbidden" });
    res.json(await firestoreAdmin.addBlockedWord(word));
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/admin/reports", async (req, res) => {   // the names players reported, newest first
  try {
    const key = process.env.GAMES_ADMIN_KEY, { adminKey } = req.body || {};
    if (!key || adminKey !== key) return res.status(403).json({ ok: false, reason: "forbidden" });
    res.json(await firestoreAdmin.listReports());
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});
app.post("/games/admin/hide", async (req, res) => {   // set GAMES_ADMIN_KEY on the server to switch this on
  try {
    const key = process.env.GAMES_ADMIN_KEY, { adminKey, nickname } = req.body || {};
    if (!key || adminKey !== key || !nickname) return res.status(403).json({ ok: false, reason: "forbidden" });
    res.json(await firestoreAdmin.hideByNickname(nickname));
  } catch (e) { res.status(400).json({ ok: false, reason: e?.message || "failed" }); }
});

app.get("/flight-prices", async (req, res) => {
  const from = String(req.query.from || "").toUpperCase().slice(0, 3);
  const to = String(req.query.to || "").toUpperCase().slice(0, 3);
  const month = /^\d{4}-\d{2}(-\d{2})?$/.test(req.query.month || "") ? req.query.month : new Date().toISOString().slice(0, 7);
  const ret = /^\d{4}-\d{2}(-\d{2})?$/.test(req.query.return || "") ? req.query.return : "";
  const currency = /^[a-z]{3}$/i.test(req.query.currency || "") ? req.query.currency.toLowerCase() : "usd";
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return res.status(400).json({ ok: false, reason: "bad_route" });
  if (!TP_TOKEN) return res.json({ ok: false, reason: "not_configured" });

  const key = [from, to, month, ret, currency].join("|");
  const hit = flightPriceCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 3600000) return res.json({ ...hit.data, cached: true });

  try {
    // Fares are grouped by Aviasales "market" (the site the searches came from). Gulf/India routes are
    // often empty on the default market, so try the likely ones until one has data.
    const markets = [...new Set([req.query.market, "", "sa", "ae", "in", "us"].filter((m) => m !== undefined))];
    let rows = [], usedMarket = "";
    for (const market of markets) {
      const r = await axios.get("https://api.travelpayouts.com/aviasales/v3/prices_for_dates", {
        params: { origin: from, destination: to, departure_at: month, return_at: ret || undefined, one_way: ret ? "false" : "true",
          sorting: "price", unique: "false", direct: "false", currency, limit: 60, page: 1, market: market || undefined },
        headers: { "X-Access-Token": TP_TOKEN }, timeout: 10000,
      });
      rows = Array.isArray(r.data?.data) ? r.data.data : [];
      if (rows.length) { usedMarket = market || "default"; break; }
    }
    // Still nothing (e.g. Riyadh is thin in prices_for_dates) → the "latest prices" feed, mapped to the same shape.
    if (!rows.length) {
      try {
        const r2 = await axios.get("https://api.travelpayouts.com/aviasales/v3/get_latest_prices", {
          params: { origin: from, destination: to, beginning_of_period: `${month.slice(0, 7)}-01`, period_type: "month",
            one_way: ret ? "false" : "true", sorting: "price", currency, limit: 60, page: 1 },
          headers: { "X-Access-Token": TP_TOKEN }, timeout: 10000,
        });
        const l = Array.isArray(r2.data?.data) ? r2.data.data : [];
        rows = l.map((t) => ({ price: t.value ?? t.price, airline: t.airline || "", flight_number: "", transfers: t.number_of_changes ?? t.transfers,
          duration: t.duration, departure_at: t.depart_date, return_at: t.return_date || null, found_at: t.found_at,
          link: `/search/${from}${String(t.depart_date || "").slice(8, 10)}${String(t.depart_date || "").slice(5, 7)}${to}1` }))
          .filter((t) => t.price > 0 && t.departure_at);
        if (rows.length) usedMarket = "latest";
      } catch (e) { console.error("[flight-prices latest]", e?.response?.status, e?.message); }
    }
    if (!rows.length) {
      // no recent fares (Aviasales has little Riyadh data) → still give a search link with our marker
      const day1 = month.length > 7 ? month.slice(8, 10) : "01";
      const searchUrl = `https://www.aviasales.com/search/${from}${day1}${month.slice(5, 7)}${to}1`;
      const data = { ok: true, from, to, month, currency: currency.toUpperCase(), cheapest: null, days: [], link: await tpPartnerLink(searchUrl) };
      flightPriceCache.set(key, { at: Date.now() - 2 * 3600000, data });   // empty answers are kept 1 h only
      return res.json(data);
    }
    // cheapest fare per departure day (for the "cheapest days" strip)
    const byDay = new Map();
    for (const t of rows) {
      const d = String(t.departure_at || "").slice(0, 10);
      if (d && (!byDay.has(d) || t.price < byDay.get(d).price)) byDay.set(d, t);
    }
    const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, t]) => ({ date, price: t.price }));
    const best = rows.reduce((a, b) => (b.price < a.price ? b : a));
    const aviasalesUrl = best.link ? `https://www.aviasales.com${best.link.startsWith("/") ? "" : "/"}${best.link}` : `https://www.aviasales.com/search/${from}${month.slice(8, 10) || "01"}${month.slice(5, 7)}${to}1`;
    const data = {
      ok: true, from, to, month, currency: currency.toUpperCase(), market: usedMarket,
      cheapest: {
        price: best.price, airline: best.airline || "", flightNumber: best.flight_number || "",
        transfers: best.transfers ?? null, durationMin: best.duration_to || best.duration || null,
        departAt: best.departure_at || null, returnAt: best.return_at || null,
        foundAt: best.found_at || null,
      },
      days,
      link: await tpPartnerLink(aviasalesUrl),
    };
    flightPriceCache.set(key, { at: Date.now(), data });
    if (flightPriceCache.size > 3000) flightPriceCache.delete(flightPriceCache.keys().next().value);
    res.json(data);
  } catch (err) {
    console.error("[flight-prices]", err?.response?.status, err?.message);
    if (hit) return res.json({ ...hit.data, cached: true, stale: true });
    res.json({ ok: false, reason: err?.response?.status === 401 ? "bad_token" : "unavailable" });
  }
});

app.listen(PORT, () => {
  push.start();
  console.log(`✈️ Server running on http://localhost:${PORT}`);
});
