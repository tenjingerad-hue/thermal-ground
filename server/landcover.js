// ---------------------------------------------------------------------------
// Area-weighted land cover from OpenStreetMap geometry.
//
// Lays a regular grid of sample points (default 25 m spacing) over the analysis
// circle, then tests every point against OSM polygons (point-in-polygon) and
// buffered road / tree-row lines (point-to-segment distance). Each point takes
// the highest-priority class that covers it, so the result is a true share of
// AREA, not a count of map features.
// ---------------------------------------------------------------------------

export const CLASSES = ["roof", "paved", "water", "tree", "grass", "builtLand", "unmapped"];
// priority: lower number wins when features overlap
const P = { roof: 1, paved: 2, water: 3, tree: 4, grass: 5, builtLand: 6, unmapped: 9 };

// Typical full carriageway widths (m) by OSM highway type
const ROAD_WIDTH = {
  motorway: 22, trunk: 18, primary: 14, secondary: 12, tertiary: 10,
  motorway_link: 8, trunk_link: 8, primary_link: 8, secondary_link: 8, tertiary_link: 8,
  residential: 8, unclassified: 7, living_street: 6, service: 5, busway: 7,
  pedestrian: 5, footway: 2.5, cycleway: 2.5, path: 2, steps: 2.5, track: 3
};
const UNPAVED = new Set(["unpaved", "dirt", "earth", "grass", "ground", "gravel", "mud", "sand", "woodchips"]);

export function buildOverpassQuery(lat, lon, r) {
  const a = `(around:${r},${lat},${lon})`;
  return `[out:json][timeout:45];
(
  way["building"]${a};
  relation["building"]${a};
  way["highway"]${a};
  way["area:highway"]${a};
  way["amenity"="parking"]${a};
  way["landuse"~"^(forest|orchard|grass|meadow|recreation_ground|village_green|cemetery|allotments|commercial|industrial|retail|railway)$"]${a};
  relation["landuse"~"^(forest|grass|meadow|recreation_ground|commercial|industrial|retail)$"]${a};
  way["natural"~"^(wood|scrub|grassland|heath|water|wetland|tree_row|beach)$"]${a};
  relation["natural"~"^(wood|water|wetland|scrub|grassland)$"]${a};
  way["leisure"~"^(park|garden|pitch|golf_course|nature_reserve|playground)$"]${a};
  relation["leisure"~"^(park|nature_reserve|golf_course)$"]${a};
  way["waterway"="riverbank"]${a};
  node["natural"="tree"]${a};
);
out geom qt;`;
}

function polygonClass(t) {
  if (t.building) return "roof";
  if (t.amenity === "parking" || t["area:highway"] || (t.highway && t.area === "yes")) return UNPAVED.has(t.surface) ? "grass" : "paved";
  if (t.natural === "water" || t.waterway === "riverbank" || t.natural === "wetland") return "water";
  if (t.landuse === "forest" || t.landuse === "orchard" || t.natural === "wood") return "tree";
  if (["scrub", "grassland", "heath"].includes(t.natural)) return "grass";
  if (["grass", "meadow", "recreation_ground", "village_green", "cemetery", "allotments"].includes(t.landuse)) return "grass";
  if (["park", "garden", "golf_course", "nature_reserve"].includes(t.leisure)) return "grass";
  if (t.leisure === "pitch" || t.leisure === "playground") return t.surface && !UNPAVED.has(t.surface) && t.surface !== "artificial_turf" ? "paved" : "grass";
  if (t.natural === "beach") return "grass";
  if (["commercial", "industrial", "retail", "railway"].includes(t.landuse)) return "builtLand";
  return null;
}

function lineSpec(t) {
  if (t.highway && !t.area && ROAD_WIDTH[t.highway] && !UNPAVED.has(t.surface)) return { cls: "paved", width: ROAD_WIDTH[t.highway] };
  if (t.natural === "tree_row") return { cls: "tree", width: 8 };
  return null;
}

function isClosed(g) {
  return g && g.length >= 4 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
}

// Join relation member ways into closed rings (handles multipolygons split into pieces)
function ringsFromMembers(members) {
  const segs = members.filter((m) => m.type === "way" && m.role !== "inner" && m.geometry && m.geometry.length > 1)
    .map((m) => m.geometry.slice());
  const rings = [];
  const key = (p) => `${p.lat},${p.lon}`;
  while (segs.length) {
    let ring = segs.shift();
    let guard = 0;
    while (!isClosed(ring) && guard++ < 500) {
      const end = key(ring[ring.length - 1]);
      const i = segs.findIndex((s) => key(s[0]) === end || key(s[s.length - 1]) === end);
      if (i < 0) break;
      const s = segs.splice(i, 1)[0];
      ring = ring.concat(key(s[0]) === end ? s.slice(1) : s.reverse().slice(1));
    }
    if (isClosed(ring)) rings.push(ring);
  }
  return rings;
}

export function classifyLandCover(elements, lat, lon, radius = 1000, spacing = 25) {
  const mPerLat = 111320;
  const mPerLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const toXY = (p) => [(p.lon - lon) * mPerLon, (p.lat - lat) * mPerLat];

  const n = Math.ceil(radius / spacing);
  const size = 2 * n + 1;
  const grid = new Uint8Array(size * size).fill(P.unmapped);
  const clsAt = new Array(size * size).fill("unmapped");
  const inCircle = (i, j) => (i - n) ** 2 + (j - n) ** 2 <= n * n;
  const idx = (i, j) => j * size + i;
  const toI = (x) => Math.round(x / spacing) + n;

  const assign = (i, j, cls) => {
    const k = idx(i, j);
    if (P[cls] < grid[k]) { grid[k] = P[cls]; clsAt[k] = cls; }
  };

  const fillPolygon = (ring, cls) => {
    const pts = ring.map(toXY);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const i0 = Math.max(0, toI(minX)), i1 = Math.min(size - 1, toI(maxX));
    const j0 = Math.max(0, toI(minY)), j1 = Math.min(size - 1, toI(maxY));
    for (let j = j0; j <= j1; j++) {
      const py = (j - n) * spacing;
      for (let i = i0; i <= i1; i++) {
        if (!inCircle(i, j)) continue;
        const px = (i - n) * spacing;
        let inside = false;
        for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
          const [xa, ya] = pts[a], [xb, yb] = pts[b];
          if ((ya > py) !== (yb > py) && px < ((xb - xa) * (py - ya)) / (yb - ya) + xa) inside = !inside;
        }
        if (inside) assign(i, j, cls);
      }
    }
  };

  // A buffered line covers grid cells whose centre lies within width/2, or (for narrow
  // features) the single nearest cell, so area is scaled by coverage weight below.
  const lineWeights = []; // fractional coverage contributions for narrow lines
  const fillLine = (geom, cls, width) => {
    const pts = geom.map(toXY);
    const half = Math.max(width / 2, spacing / 2);
    const weight = Math.min(1, width / spacing); // share of a cell a narrow line really covers
    for (let s = 0; s < pts.length - 1; s++) {
      const [x1, y1] = pts[s], [x2, y2] = pts[s + 1];
      const i0 = Math.max(0, toI(Math.min(x1, x2) - half)), i1 = Math.min(size - 1, toI(Math.max(x1, x2) + half));
      const j0 = Math.max(0, toI(Math.min(y1, y2) - half)), j1 = Math.min(size - 1, toI(Math.max(y1, y2) + half));
      const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy || 1;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        if (!inCircle(i, j)) continue;
        const px = (i - n) * spacing, py = (j - n) * spacing;
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
        const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
        if (d <= half) {
          if (weight >= 1) assign(i, j, cls);
          else lineWeights.push([idx(i, j), cls, weight]);
        }
      }
    }
  };

  let features = 0;
  for (const el of elements || []) {
    const t = el.tags || {};
    if (el.type === "node") {
      if (t.natural === "tree" && typeof el.lat === "number") {
        const [x, y] = toXY(el);
        const i = toI(x), j = toI(y);
        if (i >= 0 && j >= 0 && i < size && j < size && inCircle(i, j)) {
          lineWeights.push([idx(i, j), "tree", Math.min(1, (Math.PI * 4 * 4) / (spacing * spacing))]); // ~8 m crown
          features++;
        }
      }
      continue;
    }
    if (el.type === "way" && el.geometry) {
      const pc = polygonClass(t);
      if (pc && isClosed(el.geometry) && !(t.highway && !t.area && !t["area:highway"])) { fillPolygon(el.geometry, pc); features++; continue; }
      const ls = lineSpec(t);
      if (ls) { fillLine(el.geometry, ls.cls, ls.width); features++; }
      continue;
    }
    if (el.type === "relation" && el.members) {
      const pc = polygonClass(t);
      if (!pc) continue;
      for (const ring of ringsFromMembers(el.members)) fillPolygon(ring, pc);
      features++;
    }
  }

  // Tally area shares. Narrow lines / single trees add fractional coverage on top of
  // whatever lower-priority class the cell has.
  const totals = Object.fromEntries(CLASSES.map((c) => [c, 0]));
  const partial = new Map();
  for (const [k, cls, w] of lineWeights) {
    if (P[cls] < grid[k]) {
      const cur = partial.get(k) || {};
      cur[cls] = Math.min(1, (cur[cls] || 0) + w);
      partial.set(k, cur);
    }
  }
  let cells = 0;
  const samples = [];
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    if (!inCircle(i, j)) continue;
    const k = idx(i, j);
    cells++;
    let rest = 1;
    const p = partial.get(k);
    let shown = clsAt[k];
    if (p) {
      let best = 0;
      for (const [cls, w] of Object.entries(p)) {
        const take = Math.min(rest, w); totals[cls] += take; rest -= take;
        if (take > best && take >= 0.5) { best = take; shown = cls; }
      }
    }
    totals[clsAt[k]] += rest;
    if (i % 2 === 0 && j % 2 === 0) {
      const sx = (i - n) * spacing, sy = (j - n) * spacing;
      samples.push([Math.round((lat + sy / mPerLat) * 1e5) / 1e5, Math.round((lon + sx / mPerLon) * 1e5) / 1e5, CLASSES.indexOf(shown)]);
    }
  }

  const frac = {};
  for (const c of CLASSES) frac[c] = cells ? totals[c] / cells : 0;
  // "builtLand" = commercial/industrial land with no finer mapping: count as paved.
  const cover = {
    roof: frac.roof,
    paved: frac.paved + frac.builtLand,
    tree: frac.tree,
    grass: frac.grass,
    water: frac.water,
    unmapped: frac.unmapped
  };
  return { cover, features, cells, spacing, samples, classes: CLASSES };
}
