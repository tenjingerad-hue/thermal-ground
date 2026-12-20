/* ==========================================================================
   THERMAL GROUND — shared physics + hydrology model
   One file, loaded by BOTH the browser (<script src="model.js">) and the
   Node backend (import "../public/model.js"), so the numbers on screen and
   the numbers from the API always come from the same equations.
   ========================================================================== */
(function () {
  const M = {};

  // ---------- constants ----------
  M.ALBEDO = { darkRoof: 0.10, coolRoof: 0.65, asphalt: 0.09, permeable: 0.35 };

  // Rs = typical clear-sky peak shortwave (W/m2), used when site solar data is missing.
  // h = combined surface heat transfer coefficient (W/m2K): convection (about 10-18)
  // + linearized longwave radiation 4*eps*sigma*T^3 (about 6) + conduction into the
  // surface (about 3-5). Lower in still, humid air, higher in dry or windy climates.
  // etFactor scales evapotranspiration cooling with humidity.
  M.CLIMATE_PARAMS = {
    tropical:  { Rs: 900, h: 21, etFactor: 1.25, label: "Tropical" },
    arid:      { Rs: 950, h: 25, etFactor: 0.55, label: "Arid" },
    humid:     { Rs: 820, h: 21, etFactor: 1.15, label: "Humid subtropical" },
    temperate: { Rs: 780, h: 24, etFactor: 0.85, label: "Temperate" },
    cold:      { Rs: 700, h: 27, etFactor: 0.70, label: "Cold / continental" }
  };

  // TR-55 assumption for land OpenStreetMap leaves unmapped (mostly yards and lots):
  // treated like 1/4-acre residential land, 38% impervious (USDA NRCS TR-55, Table 2-2a).
  M.UNMAPPED_IMPERVIOUS = 0.38;
  M.UNMAPPED_ROOF_SHARE = 0.45; // share of that impervious area that is roof

  // SCS / NRCS curve numbers (TR-55, Table 2-2a), by hydrologic soil group A-D
  M.CURVE_NUMBERS = {
    impervious: { A: 98, B: 98, C: 98, D: 98 },
    water:      { A: 100, B: 100, C: 100, D: 100 },
    woods:      { A: 30, B: 55, C: 70, D: 77 },   // woods, good condition
    grass:      { A: 39, B: 61, C: 74, D: 80 },   // open space, good condition
    unmapped:   { A: 61, B: 75, C: 83, D: 87 },   // residential 1/4 acre, 38% impervious
    permeable:  { A: 49, B: 69, C: 79, D: 84 }    // permeable pavement, modeled as open space fair condition
  };

  M.CISTERN_STORAGE_IN = 1.0;   // cisterns sized to hold 1 inch of roof runoff
  M.HARVEST_EFFICIENCY = 0.8;   // roof runoff coefficient incl. first-flush loss
  M.GAL_PER_PERSON_DAY = 82;    // EPA WaterSense, average indoor use per person
  M.M3_TO_GAL = 264.172;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
  const r1 = (n) => Math.round(n * 10) / 10;
  const r2 = (n) => Math.round(n * 100) / 100;
  M.clamp = clamp; M.r1 = r1; M.r2 = r2;
  M.cToF = (c) => c * 9 / 5 + 32;

  // ---------- climate ----------
  // Simplified Koppen classification from monthly normals.
  M.classifyClimate = function ({ annualTempC, coldestC, warmestC, annualPrecipMm, lat }) {
    if ([annualTempC, coldestC, warmestC, annualPrecipMm].some((v) => typeof v !== "number" || Number.isNaN(v))) {
      const a = Math.abs(lat || 40);
      if (a < 15) return "tropical";
      if (a < 33) return "humid";
      if (a > 55) return "cold";
      return "temperate";
    }
    const dryThreshold = 20 * annualTempC + 140; // Koppen B threshold, even rainfall
    if (annualPrecipMm < dryThreshold) return "arid";
    if (coldestC >= 18) return "tropical";
    if (coldestC <= -3) return "cold";
    if (warmestC >= 22 && annualPrecipMm >= 900) return "humid";
    return "temperate";
  };

  // Peak irradiance from the sunniest month's daily insolation (kWh/m2/day).
  // Daily energy spread over ~12 daylight hours with a half-sine profile:
  // peak = mean * pi/2.
  M.peakIrradiance = function (maxMonthKwh) {
    if (typeof maxMonthKwh !== "number" || !(maxMonthKwh > 0)) return null;
    return Math.round(clamp((maxMonthKwh * 1000 / 12) * Math.PI / 2, 450, 1050));
  };

  // ---------- land cover ----------
  // cover = fractions (0-1) of the analysis circle: roof, paved, tree, grass, water, unmapped
  M.effectiveCover = function (cover) {
    const c = Object.assign({ roof: 0, paved: 0, tree: 0, grass: 0, water: 0, unmapped: 0 }, cover || {});
    const unImp = c.unmapped * M.UNMAPPED_IMPERVIOUS;
    return {
      roof: c.roof + unImp * M.UNMAPPED_ROOF_SHARE,
      paved: c.paved + unImp * (1 - M.UNMAPPED_ROOF_SHARE),
      imperviousPct: 100 * (c.roof + c.paved + unImp),
      canopyPct: 100 * c.tree
    };
  };

  // Empirical surface temperature estimate (deg F) from air temperature and cover.
  M.computeSurfaceTempF = function (airTempF, imperviousPct, canopyPct) {
    return airTempF + (imperviousPct / 100) * 28 - (canopyPct / 100) * 14;
  };

  // ---------- heat mitigation ----------
  M.runMitigationModel = function (o) {
    const params = M.CLIMATE_PARAMS[o.climateMode] || M.CLIMATE_PARAMS.temperate;
    const Rs = o.rsPeak || params.Rs;
    const roofPct = clamp(o.roofPct, 0, 100), pavePct = clamp(o.pavePct, 0, 100), treePts = clamp(o.treePts, 0, 40);

    // Fractions of the whole site that are roof / pavement. From mapped land cover when we
    // have it, otherwise a 40/60 split of the impervious share.
    let roofFrac, paveFrac;
    if (o.cover) {
      const e = M.effectiveCover(o.cover);
      roofFrac = e.roof; paveFrac = e.paved;
    } else {
      roofFrac = 0.4 * (o.imperviousPct / 100); paveFrac = 0.6 * (o.imperviousPct / 100);
    }
    const roofShare = roofFrac * roofPct / 100;
    const paveShare = paveFrac * pavePct / 100;

    const albedoDelta = (M.ALBEDO.coolRoof - M.ALBEDO.darkRoof) * roofShare + (M.ALBEDO.permeable - M.ALBEDO.asphalt) * paveShare;
    const fluxDeltaWm2 = Rs * albedoDelta;
    const albedoCoolingC = fluxDeltaWm2 / params.h;
    const paveEvapC = paveShare * 0.6 * params.etFactor;
    const canopyCoolingC = treePts * 0.11 * params.etFactor;
    const totalDeltaF = (albedoCoolingC + paveEvapC + canopyCoolingC) * 9 / 5;
    const roofAlbedoC = (Rs * (M.ALBEDO.coolRoof - M.ALBEDO.darkRoof) * roofShare) / params.h;
    const paveC = (Rs * (M.ALBEDO.permeable - M.ALBEDO.asphalt) * paveShare) / params.h + paveEvapC;

    const baselineSurfF = M.computeSurfaceTempF(o.airTempF, o.imperviousPct, o.canopyPct);

    // Solar energy reflected on a peak-month day: E = delta_albedo * H * A
    const area = o.siteAreaM2 || Math.PI * 1000 * 1000;
    const reflectedMWhDay = o.peakInsolationKwh ? (albedoDelta * o.peakInsolationKwh * area) / 1000 : null;

    return {
      baselineSurfF: r1(baselineSurfF),
      newSurfF: r1(baselineSurfF - totalDeltaF),
      totalDeltaF: r1(totalDeltaF),
      albedoDelta: Math.round(albedoDelta * 1000) / 1000,
      fluxDeltaWm2: Math.round(fluxDeltaWm2),
      canopyCoolingF: r1(canopyCoolingC * 9 / 5),
      roofCoolingF: r1(roofAlbedoC * 9 / 5),
      paveCoolingF: r1(paveC * 9 / 5),
      roofAreaShare: roofFrac, paveAreaShare: paveFrac,
      reflectedMWhDay: reflectedMWhDay === null ? null : r1(reflectedMWhDay),
      rsUsed: Rs,
      climate: params.label
    };
  };

  // ---------- stormwater (SCS curve number method) ----------
  M.scsRunoffIn = function (P, CN) {
    if (!(P > 0)) return 0;
    if (CN >= 100) return P;
    const S = 1000 / CN - 10;
    const Ia = 0.2 * S;
    return P <= Ia ? 0 : ((P - Ia) * (P - Ia)) / (P - Ia + S);
  };

  // Splits the site into hydrologic units after interventions are applied.
  M.hydroUnits = function (cover, iv, soil) {
    const c = Object.assign({ roof: 0, paved: 0, tree: 0, grass: 0, water: 0, unmapped: 0 }, cover || {});
    const g = ["A", "B", "C", "D"].includes(soil) ? soil : "B";
    const CN = M.CURVE_NUMBERS;
    const pave = clamp(iv.pavePct, 0, 100) / 100;
    const harvest = clamp(iv.harvestPct, 0, 100) / 100;
    let newTrees = clamp(iv.treePts, 0, 40) / 100;

    // New trees go on pervious ground first (unmapped yards, then grass).
    let unmapped = c.unmapped, grass = c.grass;
    const fromUnmapped = Math.min(newTrees, unmapped); unmapped -= fromUnmapped; newTrees -= fromUnmapped;
    const fromGrass = Math.min(newTrees, grass); grass -= fromGrass;
    const tree = c.tree + fromUnmapped + fromGrass;

    return {
      soil: g,
      storageIn: iv.cisternIn > 0 ? clamp(iv.cisternIn, 0.1, 6) : M.CISTERN_STORAGE_IN,
      units: [
        { key: "roofHarvested", frac: c.roof * harvest, cn: CN.impervious[g], cistern: true },
        { key: "roof", frac: c.roof * (1 - harvest), cn: CN.impervious[g] },
        { key: "paved", frac: c.paved * (1 - pave), cn: CN.impervious[g] },
        { key: "permeable", frac: c.paved * pave, cn: CN.permeable[g] },
        { key: "tree", frac: tree, cn: CN.woods[g] },
        { key: "grass", frac: grass, cn: CN.grass[g] },
        { key: "water", frac: c.water, cn: CN.water[g] },
        { key: "unmapped", frac: unmapped, cn: CN.unmapped[g] }
      ]
    };
  };

  // Area-weighted runoff depth (inches) for one storm of P inches.
  // Returns { runoff, captured } — captured = roof runoff stored in cisterns.
  M.stormRunoff = function (hu, P) {
    let runoff = 0, captured = 0;
    for (const u of hu.units) {
      if (!(u.frac > 0)) continue;
      const q = M.scsRunoffIn(P, u.cn);
      if (u.cistern) {
        const stored = Math.min(q, hu.storageIn || M.CISTERN_STORAGE_IN);
        captured += u.frac * stored;
        runoff += u.frac * (q - stored);
      } else runoff += u.frac * q;
    }
    return { runoff, captured };
  };

  // Full stormwater analysis.
  // rain = { wetDaysMm: [...], years, annualMeanMm }  (optional, enables annual results)
  M.runStormwaterModel = function ({ cover, roofPct, pavePct, treePts, harvestPct, soil, designStormIn, rain, siteAreaM2, cisternIn }) {
    const area = siteAreaM2 || Math.PI * 1000 * 1000;
    const P = clamp(designStormIn || 1, 0.1, 12);
    const base = M.hydroUnits(cover, { pavePct: 0, treePts: 0, harvestPct: 0 }, soil);
    const scen = M.hydroUnits(cover, { pavePct, treePts, harvestPct, cisternIn }, soil);
    const inToM3 = (d) => d * 0.0254 * area;

    const b = M.stormRunoff(base, P), s = M.stormRunoff(scen, P);
    const out = {
      soil: base.soil,
      designStormIn: r2(P),
      baseRunoffIn: r2(b.runoff),
      newRunoffIn: r2(s.runoff),
      baseRunoffM3: Math.round(inToM3(b.runoff)),
      newRunoffM3: Math.round(inToM3(s.runoff)),
      stormCapturedM3: Math.round(inToM3(s.captured)),
      runoffReductionPct: b.runoff > 0 ? r1(100 * (1 - s.runoff / b.runoff)) : 0,
      runoffCoefficient: r2(b.runoff / P),
      // which surfaces make the design-storm runoff today
      bySurface: base.units.filter((u) => u.frac > 0 && u.key !== 'roofHarvested').map((u) => {
        const q = M.scsRunoffIn(P, u.cn) * u.frac;
        return { key: u.key, areaPct: r1(u.frac * 100), cn: u.cn, runoffM3: Math.round(inToM3(q)), sharePct: b.runoff > 0 ? r1(100 * q / b.runoff) : 0 };
      }).sort((x, y) => y.runoffM3 - x.runoffM3)
    };

    if (rain && Array.isArray(rain.wetDaysMm) && rain.years > 0) {
      let bAnn = 0, sAnn = 0, capAnn = 0;
      for (const mm of rain.wetDaysMm) {
        const p = mm / 25.4;
        bAnn += M.stormRunoff(base, p).runoff;
        const r = M.stormRunoff(scen, p);
        sAnn += r.runoff; capAnn += r.captured;
      }
      bAnn /= rain.years; sAnn /= rain.years; capAnn /= rain.years;
      const annualRainIn = (rain.annualMeanMm || 0) / 25.4;
      const roofAreaM2 = (cover.roof || 0) * area;
      const harvestPotentialM3 = roofAreaM2 * (rain.annualMeanMm || 0) / 1000 * M.HARVEST_EFFICIENCY;
      const capturedM3 = inToM3(capAnn);
      Object.assign(out, {
        annualRainMm: Math.round(rain.annualMeanMm || 0),
        annualBaseRunoffM3: Math.round(inToM3(bAnn)),
        annualNewRunoffM3: Math.round(inToM3(sAnn)),
        annualRunoffReductionPct: bAnn > 0 ? r1(100 * (1 - sAnn / bAnn)) : 0,
        annualRunoffShareOfRainPct: annualRainIn > 0 ? r1(100 * bAnn / annualRainIn) : null,
        annualCapturedM3: Math.round(capturedM3),
        harvestPotentialM3: Math.round(harvestPotentialM3),
        capturedPeopleSupplied: Math.round((capturedM3 * M.M3_TO_GAL) / (M.GAL_PER_PERSON_DAY * 365)),
        potentialPeopleSupplied: Math.round((harvestPotentialM3 * M.M3_TO_GAL) / (M.GAL_PER_PERSON_DAY * 365))
      });
    }
    return out;
  };

  // Share of yearly roof runoff a cistern of each size would capture (per storm, then emptied).
  M.cisternCurve = function (rain, sizesIn) {
    if (!rain || !Array.isArray(rain.wetDaysMm) || !rain.wetDaysMm.length) return null;
    const qs = rain.wetDaysMm.map((mm) => M.scsRunoffIn(mm / 25.4, 98));
    const total = qs.reduce((a, b) => a + b, 0) || 1;
    return sizesIn.map((s) => ({ sizeIn: s, capturePct: r1(100 * qs.reduce((a, q) => a + Math.min(q, s), 0) / total) }));
  };

  // Rainfall statistics from a daily series (mm/day).
  M.rainStats = function (dailyMm, years) {
    const valid = dailyMm.filter((v) => typeof v === "number" && v >= 0);
    const total = valid.reduce((a, b) => a + b, 0);
    const storms = valid.filter((v) => v >= 2.54).sort((a, b) => a - b); // events >= 0.1 in
    const pct = (p) => storms.length ? storms[Math.min(storms.length - 1, Math.floor(p * storms.length))] : null;
    return {
      years,
      annualMeanMm: years > 0 ? total / years : 0,
      wetDaysMm: valid.filter((v) => v >= 0.1).map((v) => Math.round(v * 10) / 10),
      p90StormMm: pct(0.9),
      p95StormMm: pct(0.95),
      maxDayMm: valid.length ? Math.max(...valid) : null,
      stormDaysPerYear: years > 0 ? Math.round(storms.length / years) : null
    };
  };

  globalThis.TGModel = M;
})();
