// Top-right weather. Open-Meteo needs no key. The caller always names the city (the renderer defaults it from the
// system time zone), so no IP lookup is made. Cached 15 minutes per city.
const TTL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 8000;

let cache = null; // { key, at, weather }

// WMO weather codes, as Open-Meteo reports them.
function labelFor(code) {
  if (code === 0) return "Clear";
  if (code === 1 || code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "Rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "Snow";
  if (code >= 95 && code <= 99) return "Thunderstorm";
  return "Cloudy";
}

function parseForecast(json, place) {
  const cur = json.current;
  if (!cur) throw new Error("forecast has no current conditions");
  if (typeof cur.temperature_2m !== "number") throw new Error("forecast has no temperature");
  const code = typeof cur.weather_code === "number" ? cur.weather_code : -1;
  return {
    place,
    temp_f: cur.temperature_2m,
    code,
    label: labelFor(code),
    is_day: (cur.is_day ?? 1) === 1,
  };
}

const getJson = async (url, params) => {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  const res = await fetch(u, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`weather service returned ${res.status}`);
  return res.json();
};

async function locate(city, region = "") {
  const c = String(city || "").trim();
  if (!c) throw new Error("a city is required");
  const v = await getJson("https://geocoding-api.open-meteo.com/v1/search", { name: c, count: region ? "10" : "1" });
  const want = String(region || "").trim().toLowerCase();
  const hit = (want && (v.results || []).find((r) => String(r.admin1 || "").toLowerCase() === want)) || (v.results || [])[0];
  if (!hit) throw new Error(`no place named ${c}`);
  if (typeof hit.latitude !== "number") throw new Error("place has no latitude");
  if (typeof hit.longitude !== "number") throw new Error("place has no longitude");
  return [hit.latitude, hit.longitude, hit.name || c, hit.admin1 || ""];
}

async function fetchWeather(city, wantRegion = "") {
  const [lat, lon, place, region] = await locate(city, wantRegion);
  const v = await getJson("https://api.open-meteo.com/v1/forecast", {
    latitude: String(lat),
    longitude: String(lon),
    current: "temperature_2m,weather_code,is_day",
    temperature_unit: "fahrenheit",
  });
  return { ...parseForecast(v, place), region };
}

// OpenWeather's condition ids as the WMO codes the rest of the app reads.
function wmoFromOpenWeather(id) {
  if (id >= 200 && id < 300) return 95;
  if (id >= 300 && id < 400) return 51;
  if (id >= 500 && id < 600) return 61;
  if (id >= 600 && id < 700) return 71;
  if (id >= 700 && id < 800) return 45;
  if (id === 800) return 0;
  return id === 801 || id === 802 ? 2 : 3;
}

function parseOpenWeather(json, fallbackPlace) {
  const temp = json?.main?.temp;
  if (typeof temp !== "number") throw new Error("OpenWeather has no temperature");
  const code = wmoFromOpenWeather(json.weather?.[0]?.id);
  return { place: json.name || fallbackPlace, temp_f: temp, code, label: labelFor(code), is_day: !String(json.weather?.[0]?.icon || "").endsWith("n"), region: "" };
}

// The backup for the corner temperature when Open-Meteo cannot answer. Only used with a key from the keymaker.
async function fetchOpenWeather(city, region, { key = process.env.OPENWEATHER_API_KEY, get = getJson } = {}) {
  if (!key) throw new Error("no OpenWeather key");
  const q = [city, region].filter(Boolean).join(",");
  return parseOpenWeather(await get("https://api.openweathermap.org/data/2.5/weather", { q, units: "imperial", appid: key }), city);
}

async function homeWeather({ city, region = "" }) {
  const key = `${String(city || "").trim().toLowerCase()}|${String(region || "").trim().toLowerCase()}`;
  if (cache && cache.key === key && Date.now() - cache.at < TTL_MS) return cache.weather;
  let weather;
  try { weather = await fetchWeather(city, region); } catch (err) {
    try { weather = await fetchOpenWeather(city, region); } catch { throw err; }
  }
  cache = { key, at: Date.now(), weather };
  return weather;
}

// ---- The full report (weather panel): now, today, the next hours, seven days and air quality ----------------------
// Data by Open-Meteo.com, licensed CC BY 4.0, free for non-commercial use (under 10,000 calls a day): the panel shows
// the credit, and a commercial product built on this would need their paid plan.

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round = (v, d = 0) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

// US AQI bands.
function aqiCategory(aqi) {
  if (aqi == null) return "";
  if (aqi <= 50) return "Good";
  if (aqi <= 100) return "Moderate";
  if (aqi <= 150) return "Unhealthy for sensitive groups";
  if (aqi <= 200) return "Unhealthy";
  if (aqi <= 300) return "Very unhealthy";
  return "Hazardous";
}

// Open-Meteo's forecast and air-quality answers as one flat report. Anything the service leaves null stays null.
// The 15-minute rain steps from the current quarter hour on, in the place's own clock.
function parseMinutely(f) {
  const m = (f && f.minutely_15) || {};
  const times = Array.isArray(m.time) ? m.time : [];
  const rain = Array.isArray(m.precipitation) ? m.precipitation : [];
  const now = String((f && f.current && f.current.time) || "");
  const steps = times.map((time, i) => ({ time, precip_in: rain[i] ?? null }));
  const from = steps.findIndex((s, i) => !steps[i + 1] || steps[i + 1].time > now);
  return from < 0 ? [] : steps.slice(from, from + 12);
}

function parseReport(f, air, place, region = "", { hoursAhead = 48 } = {}) {
  const cur = f && f.current;
  if (!cur || num(cur.temperature_2m) == null) throw new Error("forecast has no current conditions");
  const d = f.daily || {};
  const h = f.hourly || {};
  const code = num(cur.weather_code) ?? -1;
  const times = h.time || [];
  // The hourly list starts at midnight; the panel wants the hours from now on (times are local, so strings compare).
  const from = Math.max(0, times.findIndex((t) => t >= String(cur.time || "")));
  const hours = [];
  for (let i = from; i < times.length && hours.length < hoursAhead; i++) {
    const c = num((h.weather_code || [])[i]) ?? -1;
    hours.push({ time: times[i], temp_f: round(num((h.temperature_2m || [])[i])), precip_chance: num((h.precipitation_probability || [])[i]), code: c, label: labelFor(c), is_day: (h.is_day || [])[i] !== 0 });
  }
  const days = (d.time || []).map((date, i) => {
    const c = num((d.weather_code || [])[i]) ?? -1;
    return {
      date, code: c, label: labelFor(c),
      high_f: round(num((d.temperature_2m_max || [])[i])), low_f: round(num((d.temperature_2m_min || [])[i])),
      precip_chance: num((d.precipitation_probability_max || [])[i]), precip_in: round(num((d.precipitation_sum || [])[i]), 2),
      wind_mph: round(num((d.wind_speed_10m_max || [])[i])), uv_max: round(num((d.uv_index_max || [])[i]), 1),
      sunrise: (d.sunrise || [])[i] || null, sunset: (d.sunset || [])[i] || null,
    };
  });
  const ac = air && air.current;
  const aqi = ac ? num(ac.us_aqi) : null;
  return {
    place, region, timezone: f.timezone || "", updated: cur.time || "",
    now: {
      temp_f: round(cur.temperature_2m), feels_f: round(num(cur.apparent_temperature)), humidity: num(cur.relative_humidity_2m),
      wind_mph: round(num(cur.wind_speed_10m)), gust_mph: round(num(cur.wind_gusts_10m)), precip_in: round(num(cur.precipitation), 2),
      uv: round(num(cur.uv_index), 1), code, label: labelFor(code), is_day: (cur.is_day ?? 1) === 1,
      wind_dir: num(cur.wind_direction_10m), pressure_in: cur.pressure_msl == null ? null : round(num(cur.pressure_msl) * 0.02953, 2), cloud: num(cur.cloud_cover),
      dew_f: round(num(cur.dew_point_2m)), visibility_mi: cur.visibility == null ? null : round(num(cur.visibility) / 5280, 1),
    },
    today: days[0] || null,
    hours,
    days,
    air: aqi == null ? null : { aqi, category: aqiCategory(aqi), pm25: round(num(ac.pm2_5), 1) },
  };
}

// ---- Official severe-weather alerts (WeatherAPI.com) ------------------------------------------------------------
// Open-Meteo has no alerts; WeatherAPI.com carries the national services' warnings. The key lives in the main process
// only (WEATHERAPI_KEY, loaded from the keymaker by the launcher); without it, or on a plan without alerts, there are
// simply none. Alerts by WeatherAPI.com: the panel shows the credit.
const SEVERITY_RANK = { extreme: 4, severe: 3, moderate: 2, minor: 1 };
const clip = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);

function parseAlerts(json) {
  const list = (json && json.alerts && Array.isArray(json.alerts.alert)) ? json.alerts.alert : [];
  const seen = new Set();
  const out = [];
  for (const a of list) {
    const event = clip(a.event, 120) || clip(a.headline, 120);
    if (!event) continue;
    const alert = {
      event,
      headline: clip(a.headline, 300),
      severity: clip(a.severity, 30),
      urgency: clip(a.urgency, 30),
      areas: clip(a.areas, 300),
      effective: clip(a.effective, 40),
      expires: clip(a.expires, 40),
      description: clip(a.desc, 700),
      instruction: clip(a.instruction, 400),
    };
    // The same warning is often listed once per issuing office; one line is enough.
    const id = `${alert.event}|${alert.areas}|${alert.expires}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(alert);
  }
  return out.sort((x, y) => (SEVERITY_RANK[y.severity.toLowerCase()] || 0) - (SEVERITY_RANK[x.severity.toLowerCase()] || 0));
}

// US warnings straight from the National Weather Service: free, keyless, and first to carry a new warning.
function parseNws(json) {
  const seen = new Set();
  const out = [];
  for (const f of (json && Array.isArray(json.features)) ? json.features : []) {
    const p = f.properties || {};
    const event = clip(p.event, 120);
    if (!event) continue;
    const alert = {
      event, headline: clip(p.headline, 300), severity: clip(p.severity, 30), urgency: clip(p.urgency, 30), areas: clip(p.areaDesc, 300),
      effective: clip(p.effective, 40), expires: clip(p.ends || p.expires, 40), description: clip(p.description, 700), instruction: clip(p.instruction, 400),
      source: "National Weather Service",
    };
    const id = `${alert.event}|${alert.areas}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(alert);
  }
  return out.sort((x, y) => (SEVERITY_RANK[y.severity.toLowerCase()] || 0) - (SEVERITY_RANK[x.severity.toLowerCase()] || 0));
}

async function fetchNws(lat, lon, http = require("./safe").fetchSafe) {
  try {
    const res = await http(`https://api.weather.gov/alerts/active?point=${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`, { headers: { Accept: "application/geo+json", "User-Agent": "NouGenNews" } });
    return res.ok ? parseNws(await res.json()) : [];
  } catch { return []; }
}

// The outlines of warnings in force at a point, for the map. County-wide alerts carry no outline and are left out.
function parseNwsShapes(json) {
  const out = [];
  for (const f of (json && Array.isArray(json.features)) ? json.features : []) {
    const g = f.geometry;
    const polys = g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? g.coordinates : [];
    for (const p of polys) if (Array.isArray(p[0]) && p[0].length > 2) out.push({ event: clip(f.properties?.event, 120), ring: p[0] });
  }
  return out;
}

async function warningShapes(lat, lon, http = require("./safe").fetchSafe) {
  try {
    const res = await http(`https://api.weather.gov/alerts/active?point=${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`, { headers: { Accept: "application/geo+json", "User-Agent": "NouGenNews" } });
    return res.ok ? parseNwsShapes(await res.json()) : [];
  } catch { return []; }
}

// Alerts for a point, or [] on any failure (no key, no alerts on the plan, network down). Never throws.
async function fetchAlerts(lat, lon, { key = process.env.WEATHERAPI_KEY, get = getJson } = {}) {
  if (!key) return [];
  try {
    return parseAlerts(await get("https://api.weatherapi.com/v1/forecast.json", { key, q: `${lat},${lon}`, days: "1", alerts: "yes", aqi: "no" }));
  } catch { return []; }
}

let alertCache = null; // { key, at, alerts }
async function weatherAlerts({ city, region = "" }, { get, key, now = Date.now } = {}) {
  const k = `${String(city || "").trim().toLowerCase()}|${String(region || "").trim().toLowerCase()}`;
  if (alertCache && alertCache.key === k && now() - alertCache.at < 2 * 60 * 1000) return alertCache.alerts;
  const [lat, lon] = await locate(city, region);
  const nws = get ? [] : await fetchNws(lat, lon);
  const alerts = nws.length ? nws : await fetchAlerts(lat, lon, { get, key });
  alertCache = { key: k, at: now(), alerts };
  return alerts;
}

// ---- Marine conditions (WeatherAPI.com, same key; coastal places only) --------------------------------------------
const M_TO_FT = 3.28084;
const compass16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (deg) => (deg == null ? "" : compass16[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]);

// The hour of WeatherAPI's marine answer nearest "now" (its clock is the place's), or null.
function parseMarine(json, nowLocal = "") {
  const hours = (((json && json.forecast && json.forecast.forecastday) || [])[0] || {}).hour || [];
  if (!hours.length) return null;
  const want = String(nowLocal).replace("T", " ").slice(0, 13);
  const h = hours.find((x) => String(x.time || "").slice(0, 13) === want) || hours[0];
  const wave = num(h.sig_ht_mt);
  if (wave == null && num(h.swell_ht_ft) == null && num(h.water_temp_f) == null) return null;
  return {
    wave_ft: wave == null ? null : round(wave * M_TO_FT, 1),
    swell_ft: round(num(h.swell_ht_ft), 1), swell_dir: compass(num(h.swell_dir)), swell_period_s: round(num(h.swell_period_secs), 1),
    water_f: round(num(h.water_temp_f)),
  };
}

async function fetchMarine(lat, lon, nowLocal, { key = process.env.WEATHERAPI_KEY, get = getJson } = {}) {
  if (!key) return null;
  try { return parseMarine(await get("https://api.weatherapi.com/v1/marine.json", { key, q: `${lat},${lon}`, days: "1" }), nowLocal); } catch { return null; }
}

// ---- Radar frames (RainViewer; no key). The page draws the tiles itself; this only says which frames exist. ---------
let radarCache = null; // { at, radar }
async function radarFrames({ get = getJson, now = Date.now } = {}) {
  if (radarCache && now() - radarCache.at < 5 * 60 * 1000) return radarCache.radar;
  const j = await get("https://api.rainviewer.com/public/weather-maps.json", {});
  const host = String((j && j.host) || "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(host)) throw new Error("radar service gave no tile host");
  const frame = (f) => ({ time: Number(f.time) * 1000, path: String(f.path || "") });
  const ok = (f) => f && Number.isFinite(Number(f.time)) && /^\/[A-Za-z0-9/_-]+$/.test(String(f.path || ""));
  const past = ((j.radar && j.radar.past) || []).filter(ok).map(frame);
  const nowcast = ((j.radar && j.radar.nowcast) || []).filter(ok).map(frame);
  // Every other frame keeps the loop smooth at half the downloads.
  const thin = (a) => a.filter((_, i) => i % 2 === (a.length - 1) % 2);
  const radar = { host, frames: [...thin(past), ...thin(nowcast)].slice(-10), nowcastFrom: nowcast.length ? nowcast[0].time : null };
  if (!radar.frames.length) throw new Error("radar service listed no frames");
  radarCache = { at: now(), radar };
  return radar;
}

const reportCache = new Map(); // key -> { at, report }, newest last, for the saved places
const REPORT_PLACES = 24;
const FRESH_MS = 10 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;

// Pollen in grains/m3, highest first. Open-Meteo gives it for Europe only in season; elsewhere every value is null and
// the answer is null, never a claim of zero.
function parsePollen(air) {
  const c = (air && air.current) || {};
  const rows = ["alder", "birch", "grass", "mugwort", "olive", "ragweed"].filter((n) => c[`${n}_pollen`] != null).map((name) => ({ name, value: Math.round(c[`${name}_pollen`]) }));
  return rows.some((r) => r.value > 0) ? rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value) : null; // all zero is out of season: nothing to say
}

// The usual high for this calendar date: the mean daily high of the same date over the last five years.
const CLIMATE_YEARS = 5;
const normalCache = new Map();
async function fetchNormal(lat, lon, date, { get = getJson } = {}) {
  const m = String(date || "").match(/^(\d{4})-(\d\d-\d\d)$/);
  if (!m) return null;
  const k = `${lat},${lon},${m[2]}`;
  if (normalCache.has(k)) return normalCache.get(k);
  const years = Array.from({ length: CLIMATE_YEARS }, (_, i) => Number(m[1]) - 1 - i);
  const highs = await Promise.all(years.map(async (y) => {
    const day = `${y}-${m[2]}`;
    try {
      const r = await get("https://archive-api.open-meteo.com/v1/archive", { latitude: lat, longitude: lon, start_date: day, end_date: day, daily: "temperature_2m_max", temperature_unit: "fahrenheit", timezone: "auto" });
      const v = r && r.daily && r.daily.temperature_2m_max && r.daily.temperature_2m_max[0];
      return typeof v === "number" ? v : null;
    } catch { return null; }
  }));
  const got = highs.filter((v) => v != null);
  const normal = got.length >= 3 ? { high_f: Math.round(got.reduce((a, b) => a + b, 0) / got.length), years: got.length } : null; // too few years is no average
  if (normal) {
    normalCache.set(k, normal);
    if (normalCache.size > 200) normalCache.delete(normalCache.keys().next().value);
  }
  return normal;
}

async function fetchReport(city, wantRegion = "", { get = getJson, key } = {}) {
  const [lat, lon, place, region] = await locate(city, wantRegion);
  const where = { latitude: String(lat), longitude: String(lon) };
  const [f, air, alerts, marine] = await Promise.all([
    get("https://api.open-meteo.com/v1/forecast", {
      ...where,
      current: "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation,uv_index,pressure_msl,cloud_cover,dew_point_2m,visibility",
      hourly: "temperature_2m,precipitation_probability,weather_code,is_day",
      minutely_15: "precipitation", forecast_minutely_15: "16",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,uv_index_max,wind_speed_10m_max,sunrise,sunset",
      temperature_unit: "fahrenheit", wind_speed_unit: "mph", precipitation_unit: "inch", timezone: "auto", forecast_days: "16", forecast_hours: "72",
    }),
    // Air quality is a nicety: if it fails the report still arrives, without it.
    get("https://air-quality-api.open-meteo.com/v1/air-quality", { ...where, current: "us_aqi,pm2_5,alder_pollen,birch_pollen,grass_pollen,mugwort_pollen,olive_pollen,ragweed_pollen", timezone: "auto" }).catch(() => null),
    fetchAlerts(lat, lon, { get, key }),
    fetchMarine(lat, lon, "", { get, key }),
  ]);
  const report = { ...parseReport(f, air, place, region), minutely: parseMinutely(f) };
  // The marine call ran in parallel without the place's clock; pick the matching hour now that it is known.
  const marineNow = marine && report.updated ? marine : marine;
  const normal = report.today ? await fetchNormal(lat, lon, report.today.date, { get }) : null;
  return { ...report, lat, lon, alerts, marine: marineNow, pollen: parsePollen(air), normal };
}

// The report for a place, cached ten minutes per place. When a fetch fails, a report under a day old is served marked
// stale with its age, so a dropped connection shows the last known weather labelled as such; older than that it fails.
async function weatherReport({ city, region = "" }, { get, key, now = Date.now } = {}) {
  const cacheKey = `${String(city || "").trim().toLowerCase()}|${String(region || "").trim().toLowerCase()}`;
  const hit = reportCache.get(cacheKey);
  if (hit && now() - hit.at < FRESH_MS) return hit.report;
  let report;
  try {
    report = await fetchReport(city, region, { get, key });
  } catch (e) {
    if (hit && now() - hit.at < STALE_MS) return { ...hit.report, stale: true, staleMinutes: Math.round((now() - hit.at) / 60000) };
    throw e;
  }
  reportCache.delete(cacheKey);
  reportCache.set(cacheKey, { at: now(), report });
  if (reportCache.size > REPORT_PLACES) reportCache.delete(reportCache.keys().next().value);
  return report;
}

module.exports = { parseNwsShapes, warningShapes, parsePollen, fetchNormal, parseMinutely, parseOpenWeather, fetchOpenWeather, parseNws, homeWeather, labelFor, parseForecast, locate, parseReport, aqiCategory, weatherReport, parseAlerts, fetchAlerts, weatherAlerts, parseMarine, compass, radarFrames };
