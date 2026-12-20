# Thermal Ground — Urban Heat & Stormwater Engineering Tool

Search any place on Earth. Thermal Ground pulls NASA POWER satellite climate data, measures land cover from OpenStreetMap on a 25 m grid, and runs two physics models: a surface energy balance for heat and the NRCS curve number method for stormwater. Sliders for cool roofs, permeable pavement, tree canopy and rainwater harvesting show the cooling and runoff reduction for that exact site.

**Live demo:** _add your deployed URL here_

## What it does

- **Global search** with OpenStreetMap Nominatim, or click any point on the map
- **Live NASA POWER data** per site:
  - most recent daily Earth skin temperature and air temperature
  - long-term monthly normals for temperature, rainfall and solar radiation
  - 10 full years of daily rainfall
- **Climate classification**: a simplified Köppen scheme picks tropical, arid, humid subtropical, temperate or cold from the site's own normals
- **Area-weighted land cover**: about 5,000 grid points across a 1 km radius are tested against OSM buildings, roads (buffered by width), parking, water, woods, single trees and green space
- **Heat model**: `ΔQ = Rs · Δα` and `ΔTs = ΔQ / h`, with peak irradiance taken from the site's sunniest month, plus canopy shading and transpiration
- **Stormwater model**: TR-55 curve numbers by surface and soil group (A to D), `Q = (P − Ia)² / (P − Ia + S)`, run on every wet day in the 10-year record and on a design storm that defaults to the site's 90th percentile day
- **Rainwater harvesting**: annual roof harvest potential and cistern capture, converted to how many people's indoor water use it could supply
- **Professional workspace**: controls on the left, map in the middle, results tabs on the right (Overview, Heat, Stormwater, Rainwater, Compare)
- **Saved scenarios** compared side by side, with the best value in each row highlighted
- **Cistern sizing curve** and **monthly harvest chart** simulated from the site's own rainfall record
- **Runoff by surface** table and a **cooling breakdown** by measure
- **Editable assumptions** (cool roof albedo, unmapped impervious share, harvest efficiency) and an **adjustable radius** (500 m to 2 km)
- **Shareable links** that reopen the same site and scenario, plus CSV, JSON and print-to-PDF export
- **Plain-language summary** of every result
- US / metric units and an offline example site (clearly labeled as made-up numbers)

## Architecture

```
uhi-fullstack/
├── server/
│   ├── index.js        Express API: geocode, climate, climatology, rainfall, landcover, site, mitigate, stormwater
│   ├── landcover.js    Overpass query + 25 m grid area classification
│   ├── test.js         7 tests with mocked NASA / OSM responses (npm test)
│   └── package.json
└── public/
    ├── index.html      Frontend (vanilla JS, Leaflet, SVG chart)
    └── model.js        Shared heat + hydrology model, loaded by both the browser and the server
```

`model.js` is the single source of truth for every equation. The browser runs it for instant slider feedback, and the API runs the same file for `/api/mitigate` and `/api/stormwater`.

### API

| Route | Method | Returns |
|---|---|---|
| `/api/geocode?q=` | GET | Coordinates and place details, worldwide |
| `/api/climate?lat=&lon=` | GET | Latest skin and air temperature |
| `/api/climatology?lat=&lon=` | GET | Monthly normals, climate class, peak irradiance |
| `/api/rainfall?lat=&lon=` | GET | 10-year daily rainfall statistics and wet-day series |
| `/api/landcover?lat=&lon=` | GET | Area shares and map samples |
| `/api/site?q=` or `?lat=&lon=` | GET | All of the above in one call, with per-source errors |
| `/api/mitigate` | POST | Heat model result |
| `/api/stormwater` | POST | Stormwater model result |
| `/api/health` | GET | Health check |

## Run locally

```bash
cd server
npm install
npm test
npm start
```

Open `http://localhost:8787`. No API keys are needed.

## Deploy free on Render

Step-by-step guide with screenshots-level detail: see `DEPLOY.md`.


1. Push this folder to a GitHub repo
2. Render → New → Web Service → connect the repo
3. Root directory `server`, build `npm install`, start `npm start`
4. In Render's custom domain settings, add `thermoground.com` and copy the DNS records it shows into your domain registrar

## Data sources

- NASA POWER (power.larc.nasa.gov): TS, T2M, RH2M, CLOUD_AMT, T2M_MAX, T2M_MIN, PRECTOTCORR, ALLSKY_SFC_SW_DWN
- OpenStreetMap contributors via Nominatim and Overpass
- USDA NRCS TR-55, Urban Hydrology for Small Watersheds (curve numbers, runoff equation)
- US EPA Heat Island Reduction Program and EPA WaterSense (82 gallons per person per day indoor use)
- Leaflet and CARTO dark basemap

## Limits

- NASA POWER cells are about 50 km wide, so climate values describe the region, not one block
- Surface temperature is modeled, not a Landsat or ECOSTRESS thermal image
- OSM completeness varies, so the unmapped share is always shown; unmapped land is treated as 38% impervious residential lots (TR-55)
- Daily rainfall cannot capture intensity within a day, so peak flow rates are not modeled
- For planning and education, not engineering design approval
