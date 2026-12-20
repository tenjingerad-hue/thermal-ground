import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import NodeCache from "node-cache";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { buildOverpassQuery, classifyLandCover } from "./landcover.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works two ways: the normal layout (server/ next to public/) or every file in one folder.
const NESTED = fs.existsSync(path.join(__dirname, "..", "public", "model.js"));
const publicDir = NESTED ? path.join(__dirname, "..", "public") : __dirname;
await import(NESTED ? "../public/model.js" : "./model.js");
const M = globalThis.TGModel;

// ---------------------------------------------------------------------------
// THERMAL GROUND API
//   1. Geocoding anywhere on Earth (OSM Nominatim)
//   2. Recent satellite-derived skin + air temperature (NASA POWER daily)
//   3. 30-year style monthly climate normals: temperature, rainfall, solar (NASA POWER climatology)
//   4. 10 years of daily rainfall for storm statistics + runoff simulation (NASA POWER daily)
//   5. Area-weighted land cover from OSM geometry (Overpass) on a 25 m grid
//   6. Heat mitigation + stormwater models (shared with the browser via public/model.js)
// ---------------------------------------------------------------------------

export const app = express();
const PORT = process.env.PORT || 8787;
const RADIUS = 1000;
const SITE_AREA_M2 = Math.PI * RADIUS * RADIUS;

app.set("trust proxy", 1);
app.use(cors());
const jsonSmall = express.json({ limit: "200kb" });
const jsonBig = express.json({ limit: "25mb" });
app.use((req, res, next) => (req.path === "/api/landcover/classify" ? jsonBig : jsonSmall)(req, res, next));

const cache = new NodeCache({ stdTTL: 60 * 30 });
const USER_AGENT = "ThermalGround/2.0 (educational environmental engineering tool)";
const POWER = "https://power.larc.nasa.gov/api/temporal";

app.use("/api/", rateLimit({
  windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many requests. Please wait a moment and try again." }
}));

// fetch with a timeout so one slow upstream never hangs the whole request
async function getJSON(url, opts = {}, ms = 30000) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(ms), headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`${new URL(url).host} responded ${r.status}`);
  return r.json();
}

async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit) return hit;
  const val = await fn();
  cache.set(key, val, ttl);
  return val;
}

const parseLatLon = (q) => {
  const lat = parseFloat(q.lat), lon = parseFloat(q.lon);
  if (Number.isNaN(lat) || Number.isNaN(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
};
const key3 = (lat, lon) => `${lat.toFixed(3)}:${lon.toFixed(3)}`;

// ---------------------------------------------------------------------------
// Data fetchers
// ---------------------------------------------------------------------------
async function geocode(q) {
  return cached(`geo:${q.toLowerCase()}`, 60 * 60 * 24, async () => {
    const data = await getJSON(`https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=1&accept-language=en&q=${encodeURIComponent(q)}`);
    if (!data.length) { const e = new Error("Location not found. Try a city, neighborhood, or postal code."); e.status = 404; throw e; }
    const d = data[0], a = d.address || {};
    const name = a.neighbourhood || a.suburb || a.city || a.town || a.village || a.county || d.display_name.split(",")[0];
    const sub = [a.city || a.town || a.village, a.state || a.region, a.postcode, a.country].filter(Boolean).join(", ");
    return {
      lat: parseFloat(d.lat), lon: parseFloat(d.lon), name, sub: sub || d.display_name,
      state: a.state || null, country: a.country || null, countryCode: (a.country_code || "").toUpperCase() || null,
      display: d.display_name
    };
  });
}

async function recentClimate(lat, lon) {
  return cached(`climate:${key3(lat, lon)}`, 60 * 60, async () => {
    const end = new Date(), start = new Date();
    start.setDate(end.getDate() - 10);
    const fmt = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
    const data = await getJSON(`${POWER}/daily/point?parameters=TS,T2M,RH2M,CLOUD_AMT&community=RE&longitude=${lon}&latitude=${lat}&start=${fmt(start)}&end=${fmt(end)}&format=JSON`);
    const p = data?.properties?.parameter;
    if (!p) throw new Error("Unexpected NASA POWER response");
    const latest = (s) => {
      for (const [date, v] of Object.entries(s || {}).sort((a, b) => b[0].localeCompare(a[0]))) if (v !== -999 && v != null) return { date, v };
      return null;
    };
    const ts = latest(p.TS), t2m = latest(p.T2M), rh = latest(p.RH2M), cl = latest(p.CLOUD_AMT);
    if (!ts || !t2m) throw new Error("No recent NASA POWER data for this point");
    return {
      source: "NASA POWER daily: Earth skin temperature (TS) and 2 m air temperature (T2M)",
      observationDate: ts.date,
      satelliteSurfaceTempF: M.r1(M.cToF(ts.v)),
      airTempF: M.r1(M.cToF(t2m.v)),
      humidityPct: rh ? M.r1(rh.v) : null,
      cloudCoverPct: cl ? M.r1(cl.v) : null
    };
  });
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

async function climatology(lat, lon) {
  return cached(`clim:${key3(lat, lon)}`, 60 * 60 * 24 * 7, async () => {
    const data = await getJSON(`${POWER}/climatology/point?parameters=T2M,T2M_MAX,T2M_MIN,PRECTOTCORR,ALLSKY_SFC_SW_DWN,RH2M&community=RE&longitude=${lon}&latitude=${lat}&format=JSON`);
    const p = data?.properties?.parameter;
    if (!p) throw new Error("Unexpected NASA POWER climatology response");
    const series = (k) => MONTHS.map((m) => (p[k] && p[k][m] !== -999 ? p[k][m] : null));
    const t = series("T2M"), tmax = series("T2M_MAX"), tmin = series("T2M_MIN");
    const precipDay = series("PRECTOTCORR"), solar = series("ALLSKY_SFC_SW_DWN"), rh = series("RH2M");
    const precipMonth = precipDay.map((v, i) => (v == null ? null : Math.round(v * DAYS[i])));
    const num = (a) => a.filter((v) => v != null);
    const annualTempC = num(t).reduce((a, b) => a + b, 0) / (num(t).length || 1);
    const annualPrecipMm = num(precipMonth).reduce((a, b) => a + b, 0);
    const coldestC = Math.min(...num(t)), warmestC = Math.max(...num(t));
    const peakSolarKwh = Math.max(...num(solar));
    const climateMode = M.classifyClimate({ annualTempC, coldestC, warmestC, annualPrecipMm, lat });
    return {
      source: "NASA POWER climatology (long-term monthly averages)",
      months: MONTHS,
      tempC: t.map((v) => (v == null ? null : M.r1(v))),
      tempMaxC: tmax.map((v) => (v == null ? null : M.r1(v))),
      tempMinC: tmin.map((v) => (v == null ? null : M.r1(v))),
      precipMm: precipMonth,
      solarKwh: solar.map((v) => (v == null ? null : M.r2(v))),
      humidityPct: rh.map((v) => (v == null ? null : Math.round(v))),
      annualTempC: M.r1(annualTempC), annualPrecipMm: Math.round(annualPrecipMm),
      coldestC: M.r1(coldestC), warmestC: M.r1(warmestC),
      peakSolarKwh: M.r2(peakSolarKwh), rsPeak: M.peakIrradiance(peakSolarKwh),
      climateMode
    };
  });
}

async function rainfall(lat, lon, years = 10) {
  return cached(`rain:${key3(lat, lon)}`, 60 * 60 * 24 * 7, async () => {
    const lastYear = new Date().getUTCFullYear() - 1;
    const first = lastYear - years + 1;
    const data = await getJSON(`${POWER}/daily/point?parameters=PRECTOTCORR&community=RE&longitude=${lon}&latitude=${lat}&start=${first}0101&end=${lastYear}1231&format=JSON`, {}, 45000);
    const s = data?.properties?.parameter?.PRECTOTCORR;
    if (!s) throw new Error("Unexpected NASA POWER rainfall response");
    const daily = Object.values(s).filter((v) => v !== -999 && v != null);
    const stats = M.rainStats(daily, years);
    return {
      source: `NASA POWER daily precipitation (PRECTOTCORR), ${first}-${lastYear}`,
      firstYear: first, lastYear,
      ...stats,
      annualMeanMm: Math.round(stats.annualMeanMm),
      p90StormMm: stats.p90StormMm == null ? null : M.r1(stats.p90StormMm),
      p95StormMm: stats.p95StormMm == null ? null : M.r1(stats.p95StormMm),
      maxDayMm: stats.maxDayMm == null ? null : M.r1(stats.maxDayMm)
    };
  });
}

const parseRadius = (v) => { const r = parseInt(v, 10); return Number.isFinite(r) ? Math.min(2000, Math.max(250, r)) : RADIUS; };

// Public Overpass servers are often busy, so try several and skip any that answer with an error page.
const OVERPASS_MIRRORS = [
  "https://overpass-api.de/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
  "https://z.overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter"
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function overpass(query) {
  const body = "data=" + encodeURIComponent(query);
  let lastErr;
  const deadline = Date.now() + 40000; // keep the whole page load reasonable; the browser has its own fallback
  for (let pass = 0; pass < 2 && Date.now() < deadline - 3000; pass++) {
    for (const url of OVERPASS_MIRRORS) {
      const left = deadline - Date.now();
      if (left < 3000) break;
      try {
        const r = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(left),
          headers: { "User-Agent": USER_AGENT, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" } });
        const text = await r.text();
        if (!r.ok) throw new Error(`responded ${r.status}`);
        const data = JSON.parse(text);
        if (!Array.isArray(data.elements)) throw new Error("no elements");
        if (data.remark && /error/i.test(data.remark) && !data.elements.length) throw new Error(data.remark.slice(0, 120));
        return data;
      } catch (e) {
        lastErr = e;
        console.error("overpass failed:", new URL(url).host, e.cause?.code || e.message.slice(0, 120));
      }
    }
    await sleep(1500);
  }
  throw lastErr || new Error("All Overpass servers failed");
}

function buildLand(elements, lat, lon, radius) {
  const spacing = Math.max(10, Math.round(radius / 40));
  const lc = classifyLandCover(elements || [], lat, lon, radius, spacing);
  const eff = M.effectiveCover(lc.cover);
  return {
    source: "OpenStreetMap via Overpass API, area-weighted on a 25 m grid",
    radiusMeters: radius,
    areaM2: Math.round(Math.PI * radius * radius),
    cover: Object.fromEntries(Object.entries(lc.cover).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
    imperviousPct: M.r1(eff.imperviousPct),
    canopyPct: M.r1(eff.canopyPct),
    features: lc.features, cells: lc.cells, spacing: lc.spacing,
    classes: lc.classes, samples: lc.samples
  };
}

async function landcover(lat, lon, radius = RADIUS) {
  return cached(`land:${key3(lat, lon)}:${radius}`, 60 * 60 * 24, async () => {
    const data = await overpass(buildOverpassQuery(lat, lon, radius));
    return buildLand(data.elements, lat, lon, radius);
  });
}

const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (err) {
    console.error(req.path, err.message);
    res.status(err.status || 502).json({ error: err.status ? err.message : "An upstream data service is unavailable right now. Please try again shortly." });
  }
};
const needLatLon = (req) => {
  const ll = parseLatLon(req.query);
  if (!ll) { const e = new Error("Missing or invalid lat/lon."); e.status = 400; throw e; }
  return ll;
};

app.get("/api/geocode", wrap((req) => {
  const q = (req.query.q || "").toString().trim().slice(0, 200);
  if (!q) { const e = new Error("Missing query parameter 'q'."); e.status = 400; throw e; }
  return geocode(q);
}));
app.get("/api/climate", wrap((req) => { const { lat, lon } = needLatLon(req); return recentClimate(lat, lon); }));
app.get("/api/climatology", wrap((req) => { const { lat, lon } = needLatLon(req); return climatology(lat, lon); }));
app.get("/api/rainfall", wrap((req) => { const { lat, lon } = needLatLon(req); return rainfall(lat, lon); }));
app.get("/api/landcover", wrap((req) => { const { lat, lon } = needLatLon(req); return landcover(lat, lon, parseRadius(req.query.radius)); }));

// Fallback: when Overpass refuses the server, the browser fetches the OSM data itself
// and sends the raw elements here to be classified with the same method.
app.post("/api/landcover/classify", (req, res) => {
  const b = req.body || {};
  const lat = Number(b.lat), lon = Number(b.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Array.isArray(b.elements)) {
    return res.status(400).json({ error: "lat, lon and elements are required." });
  }
  const radius = parseRadius(b.radius);
  const land = buildLand(b.elements, lat, lon, radius);
  cache.set(`land:${key3(lat, lon)}:${radius}`, land, 60 * 60 * 24);
  res.json(land);
});

// Everything for one place in a single call. Each source can fail on its own;
// the response says which ones did so the UI can show partial results honestly.
app.get("/api/site", wrap(async (req) => {
  const q = (req.query.q || "").toString().trim().slice(0, 200);
  let site;
  if (req.query.lat && req.query.lon) {
    const ll = needLatLon(req);
    site = { ...ll, name: `${ll.lat.toFixed(4)}, ${ll.lon.toFixed(4)}`, sub: "Picked on map", country: null, countryCode: null };
  } else {
    if (!q) { const e = new Error("Missing query parameter 'q'."); e.status = 400; throw e; }
    site = await geocode(q);
  }
  const [c, cl, rn, ld] = await Promise.allSettled([
    recentClimate(site.lat, site.lon), climatology(site.lat, site.lon), rainfall(site.lat, site.lon), landcover(site.lat, site.lon, parseRadius(req.query.radius))
  ]);
  const val = (r) => (r.status === "fulfilled" ? r.value : null);
  const errors = {};
  [["climate", c], ["climatology", cl], ["rainfall", rn], ["landcover", ld]].forEach(([k, r]) => { if (r.status === "rejected") errors[k] = r.reason?.message || "failed"; });
  const climo = val(cl);
  return {
    site, climate: val(c), climatology: climo, rainfall: val(rn), land: val(ld), errors,
    landQuery: ld.status === "rejected" ? buildOverpassQuery(site.lat, site.lon, parseRadius(req.query.radius)) : undefined,
    overpassMirrors: ld.status === "rejected" ? OVERPASS_MIRRORS : undefined,
    climateMode: climo ? climo.climateMode : M.classifyClimate({ lat: site.lat })
  };
}));

app.post("/api/mitigate", (req, res) => {
  const b = req.body || {};
  if ([b.airTempF, b.imperviousPct, b.canopyPct].some((v) => typeof v !== "number" || Number.isNaN(v))) {
    return res.status(400).json({ error: "airTempF, imperviousPct, and canopyPct must be numbers." });
  }
  const area = Math.PI * parseRadius(b.radius) ** 2;
  res.json(M.runMitigationModel({ ...b, climateMode: M.CLIMATE_PARAMS[b.climateMode] ? b.climateMode : "temperate", siteAreaM2: area }));
});

app.post("/api/stormwater", (req, res) => {
  const b = req.body || {};
  if (!b.cover || typeof b.cover !== "object") return res.status(400).json({ error: "cover (land cover fractions) is required." });
  const rain = b.rain && Array.isArray(b.rain.wetDaysMm) ? { ...b.rain, wetDaysMm: b.rain.wetDaysMm.slice(0, 20000).map(Number) } : null;
  res.json(M.runStormwaterModel({ ...b, rain, siteAreaM2: Math.PI * parseRadius(b.radius) ** 2 }));
});

app.get("/api/health", (req, res) => res.json({ status: "ok", version: "3.0", time: new Date().toISOString() }));

if (NESTED) app.use(express.static(publicDir));
else app.get("/model.js", (req, res) => res.sendFile(path.join(publicDir, "model.js")));
app.get("*", (req, res, next) => (req.path.startsWith("/api/") ? next() : res.sendFile(path.join(publicDir, "index.html"))));

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => console.log(`THERMAL GROUND API listening on port ${PORT}`));
}
