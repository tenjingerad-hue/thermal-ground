// Run with: npm test
// Uses mocked upstream responses (same JSON shapes NASA POWER, Nominatim and Overpass return),
// so the full pipeline can be checked without network access.
process.env.NODE_ENV = "test";
import test from "node:test";
import assert from "node:assert/strict";
import "../public/model.js";
import { classifyLandCover } from "./landcover.js";

const M = globalThis.TGModel;
const LAT = 40.8259, LON = -74.1043;

// helper: square polygon centred at (dx, dy) metres from the site, side s
function square(dx, dy, s) {
  const mLat = 111320, mLon = 111320 * Math.cos((LAT * Math.PI) / 180);
  const pts = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([a, b]) => ({
    lat: LAT + (dy + (b * s) / 2) / mLat, lon: LON + (dx + (a * s) / 2) / mLon
  }));
  return pts;
}

test("land cover is area weighted", () => {
  // 400 x 400 m forest = 160,000 m2 of a 3.14 km2 circle = about 5.1%
  const els = [{ type: "way", tags: { landuse: "forest" }, geometry: square(300, 0, 400) }];
  const lc = classifyLandCover(els, LAT, LON, 1000, 25);
  assert.ok(Math.abs(lc.cover.tree - 0.051) < 0.01, `tree ${lc.cover.tree}`);
  assert.ok(lc.cover.unmapped > 0.9);
});

test("buildings win over the park they sit in", () => {
  const els = [
    { type: "way", tags: { leisure: "park" }, geometry: square(0, 0, 600) },
    { type: "way", tags: { building: "yes" }, geometry: square(0, 0, 200) }
  ];
  const lc = classifyLandCover(els, LAT, LON, 1000, 25);
  assert.ok(Math.abs(lc.cover.roof - 40000 / (Math.PI * 1e6)) < 0.006, `roof ${lc.cover.roof}`);
  assert.ok(Math.abs(lc.cover.grass - 320000 / (Math.PI * 1e6)) < 0.012, `grass ${lc.cover.grass}`);
});

test("roads are buffered by width", () => {
  const mLon = 111320 * Math.cos((LAT * Math.PI) / 180);
  const road = { type: "way", tags: { highway: "primary" }, geometry: [{ lat: LAT, lon: LON - 900 / mLon }, { lat: LAT, lon: LON + 900 / mLon }] };
  const lc = classifyLandCover([road], LAT, LON, 1000, 25);
  // 1.8 km x 14 m = 25,200 m2 = about 0.8% (grid snapping widens it a little)
  assert.ok(lc.cover.paved > 0.005 && lc.cover.paved < 0.02, `paved ${lc.cover.paved}`);
});

test("SCS runoff matches the TR-55 worked value", () => {
  // CN 80, P = 5 in -> Q = 2.89 in (TR-55 Figure 2-1 / Table 2-1)
  assert.ok(Math.abs(M.scsRunoffIn(5, 80) - 2.89) < 0.02);
  assert.equal(M.scsRunoffIn(0.3, 61), 0);
});

test("interventions reduce runoff and heat", () => {
  const cover = { roof: 0.25, paved: 0.3, tree: 0.08, grass: 0.1, water: 0, unmapped: 0.27 };
  const s = M.runStormwaterModel({ cover, pavePct: 50, treePts: 10, harvestPct: 50, soil: "B", designStormIn: 1.25,
    rain: { wetDaysMm: [3, 10, 25, 40, 5, 60], years: 1, annualMeanMm: 1200 } });
  assert.ok(s.newRunoffM3 < s.baseRunoffM3);
  assert.ok(s.annualNewRunoffM3 < s.annualBaseRunoffM3);
  assert.ok(s.harvestPotentialM3 > 0 && s.annualCapturedM3 > 0);
  const e = M.effectiveCover(cover);
  const h = M.runMitigationModel({ airTempF: 85, imperviousPct: e.imperviousPct, canopyPct: e.canopyPct, cover, roofPct: 100, pavePct: 0, treePts: 0, climateMode: "temperate", rsPeak: 900, peakInsolationKwh: 6 });
  assert.ok(h.totalDeltaF > 0 && h.reflectedMWhDay > 0);
});

test("cistern curve rises with size and breakdown sums", () => {
  const c = M.cisternCurve({ wetDaysMm: [3, 10, 25, 40, 5, 60] }, [0.25, 1, 3]);
  assert.ok(c[0].capturePct < c[1].capturePct && c[1].capturePct <= c[2].capturePct);
  const cover = { roof: 0.25, paved: 0.3, tree: 0.08, grass: 0.1, water: 0, unmapped: 0.27 };
  const e = M.effectiveCover(cover);
  const h = M.runMitigationModel({ airTempF: 85, imperviousPct: e.imperviousPct, canopyPct: e.canopyPct, cover, roofPct: 50, pavePct: 50, treePts: 10, climateMode: "temperate" });
  assert.ok(Math.abs(h.roofCoolingF + h.paveCoolingF + h.canopyCoolingF - h.totalDeltaF) < 0.3);
});

test("climate classes", () => {
  assert.equal(M.classifyClimate({ annualTempC: 22, coldestC: 12, warmestC: 34, annualPrecipMm: 200 }), "arid");
  assert.equal(M.classifyClimate({ annualTempC: 27, coldestC: 25, warmestC: 29, annualPrecipMm: 2400 }), "tropical");
  assert.equal(M.classifyClimate({ annualTempC: 12.5, coldestC: 0, warmestC: 25, annualPrecipMm: 1200 }), "humid");
  assert.equal(M.classifyClimate({ annualTempC: 11, coldestC: 4, warmestC: 18, annualPrecipMm: 700 }), "temperate");
  assert.equal(M.classifyClimate({ annualTempC: 4, coldestC: -12, warmestC: 20, annualPrecipMm: 600 }), "cold");
});

test("/api/site assembles every source from mocked upstreams", async () => {
  const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const monthly = (vals) => Object.fromEntries(MONTHS.map((m, i) => [m, vals[i]]).concat([["ANN", 0]]));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
    if (u.includes("nominatim")) return json([{ lat: String(LAT), lon: String(LON), display_name: "Rutherford, NJ, USA",
      address: { town: "Rutherford", state: "New Jersey", country: "United States", country_code: "us" } }]);
    if (u.includes("climatology")) return json({ properties: { parameter: {
      T2M: monthly([-1, 0, 5, 11, 17, 22, 25, 24, 20, 14, 8, 2]),
      T2M_MAX: monthly([3, 5, 10, 17, 23, 28, 30, 29, 25, 19, 12, 6]),
      T2M_MIN: monthly([-5, -4, 0, 5, 11, 16, 20, 19, 15, 9, 4, -2]),
      PRECTOTCORR: monthly([3, 2.9, 3.6, 3.7, 3.6, 3.5, 3.8, 3.7, 3.5, 3.6, 3.3, 3.4]),
      ALLSKY_SFC_SW_DWN: monthly([2.1, 3, 4, 5.1, 5.8, 6.3, 6.2, 5.5, 4.4, 3.2, 2.2, 1.8]),
      RH2M: monthly([65, 63, 60, 60, 66, 68, 70, 72, 72, 69, 67, 67]) } } });
    if (u.includes("PRECTOTCORR")) {
      const s = {}; for (let d = 0; d < 3650; d++) s["d" + d] = d % 3 === 0 ? (d % 30) + 1 : 0;
      return json({ properties: { parameter: { PRECTOTCORR: s } } });
    }
    if (u.includes("daily")) return json({ properties: { parameter: {
      TS: { "20261210": 3.2 }, T2M: { "20261210": 2.1 }, RH2M: { "20261210": 70 }, CLOUD_AMT: { "20261210": 55 } } } });
    if (u.includes("overpass")) return json({ elements: [
      { type: "way", tags: { building: "yes" }, geometry: square(100, 100, 120) },
      { type: "way", tags: { landuse: "forest" }, geometry: square(-400, 0, 300) },
      { type: "node", tags: { natural: "tree" }, lat: LAT + 0.001, lon: LON }
    ] });
    throw new Error("unexpected url " + u);
  };
  const { app } = await import("./index.js");
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const r = await realFetch(`http://127.0.0.1:${port}/api/site?q=Rutherford%20NJ`);
    const d = await r.json();
    assert.equal(r.status, 200, JSON.stringify(d));
    assert.deepEqual(d.errors, {});
    assert.equal(d.site.countryCode, "US");
    assert.equal(d.climatology.climateMode, "humid");
    assert.ok(d.climatology.rsPeak > 700);
    assert.ok(d.rainfall.annualMeanMm > 0 && d.rainfall.p90StormMm > 0);
    assert.ok(d.land.cover.roof > 0 && d.land.cover.tree > 0);
    assert.ok(d.land.samples.length > 500);
    const sw = await (await realFetch(`http://127.0.0.1:${port}/api/stormwater`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cover: d.land.cover, pavePct: 40, harvestPct: 40, treePts: 5, soil: "C", designStormIn: 1.25, rain: d.rainfall }) })).json();
    assert.ok(sw.annualRainMm > 0 && sw.newRunoffM3 <= sw.baseRunoffM3);
    assert.ok(Array.isArray(sw.bySurface) && sw.bySurface.length > 0);
    const r2 = await (await realFetch(`http://127.0.0.1:${port}/api/site?q=Rutherford%20NJ&radius=500`)).json();
    assert.equal(r2.land.radiusMeters, 500);
    assert.ok(r2.land.cells > 4000);
  } finally {
    server.close();
    globalThis.fetch = realFetch;
  }
});
