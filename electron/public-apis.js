// Zero-auth, HTTPS public APIs curated from https://github.com/public-apis/public-apis
// for NouGenNews: Tech/News (Hacker News), Science/Space (Spaceflight News v4),
// Disasters (USGS Earthquakes), Weather Alerts (NWS), and Markets (CoinGecko).
// All endpoints require no API key, use strict timeouts, and normalize to NouGenNews story items.

const PUBLIC_APIS = [
  {
    id: "spaceflight",
    name: "Spaceflight News v4",
    category: "Science & Space",
    auth: "none",
    url: "https://api.spaceflightnewsapi.net/v4/articles/?limit=8",
    parse(json, limit) {
      const rows = Array.isArray(json?.results) ? json.results.slice(0, limit) : [];
      return rows.map((a) => ({
        id: `snapi:${a.id}`,
        title: String(a.title || "").trim(),
        link: String(a.url || ""),
        source: String(a.news_site || "Spaceflight News"),
        desc: String(a.summary || "").slice(0, 300),
        imageUrl: String(a.image_url || ""),
        timestamp: a.published_at ? Date.parse(a.published_at) : Date.now(),
        category: "Science & Space",
        alertLevel: "",
      }));
    },
  },
  {
    id: "hackernews",
    name: "Hacker News Top Stories",
    category: "Tech & News",
    auth: "none",
    url: "https://hacker-news.firebaseio.com/v0/topstories.json",
    async fetchCustom(limit, http) {
      const ids = await http(this.url);
      const top = (Array.isArray(ids) ? ids : []).slice(0, Math.min(limit, 8));
      const items = await Promise.all(
        top.map((id) =>
          http(`https://hacker-news.firebaseio.com/v0/item/${id}.json`).catch(() => null),
        ),
      );
      return items.filter(Boolean).map((it) => ({
        id: `hn:${it.id}`,
        title: String(it.title || "").trim(),
        link: String(it.url || `https://news.ycombinator.com/item?id=${it.id}`),
        source: "Hacker News",
        desc: `Score ${it.score || 0} · ${it.descendants || 0} comments`,
        timestamp: it.time ? it.time * 1000 : Date.now(),
        category: "Tech & News",
        alertLevel: "",
      }));
    },
  },
  {
    id: "usgs_quakes",
    name: "USGS Significant Earthquakes",
    category: "Disasters & Earth",
    auth: "none",
    url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson",
    parse(json, limit) {
      const feats = Array.isArray(json?.features) ? json.features.slice(0, limit) : [];
      return feats.map((f) => {
        const p = f.properties || {};
        const mag = Number(p.mag || 0);
        return {
          id: `usgs:${f.id}`,
          title: String(p.title || `M${mag} Earthquake`),
          link: String(p.url || ""),
          source: "USGS",
          desc: `Magnitude ${mag} · ${p.place || "Unknown location"}`,
          timestamp: Number(p.time) || Date.now(),
          category: "Disasters & Earth",
          alertLevel: mag >= 6.0 ? "red" : mag >= 5.5 ? "breaking" : "",
        };
      });
    },
  },
  {
    id: "nws_alerts",
    name: "NWS Active Weather Alerts",
    category: "Weather & Alerts",
    auth: "none",
    url: "https://api.weather.gov/alerts/active?status=actual",
    parse(json, limit) {
      const feats = Array.isArray(json?.features) ? json.features.slice(0, limit) : [];
      return feats.map((f) => {
        const p = f.properties || {};
        const sev = String(p.severity || "").toLowerCase();
        return {
          id: `nws:${f.id || p.id}`,
          title: String(p.headline || p.event || "Weather Alert"),
          link: String(p["@id"] || "https://alerts.weather.gov/"),
          source: String(p.senderName || "NWS"),
          desc: String(p.areaDesc || "").slice(0, 240),
          timestamp: p.sent ? Date.parse(p.sent) : Date.now(),
          category: "Weather & Alerts",
          alertLevel: sev === "extreme" ? "red" : sev === "severe" ? "breaking" : "",
        };
      });
    },
  },
  {
    id: "coingecko",
    name: "CoinGecko Crypto Pulse",
    category: "Markets",
    auth: "none",
    url: "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true",
    parse(json) {
      if (!json || typeof json !== "object") return [];
      const now = Date.now();
      return Object.entries(json).map(([coin, v]) => {
        const price = Number(v?.usd || 0);
        const chg = Number(v?.usd_24h_change || 0);
        const sign = chg >= 0 ? "+" : "";
        return {
          id: `cg:${coin}`,
          title: `${coin.toUpperCase()} $${price.toLocaleString("en-US")} (${sign}${chg.toFixed(2)}% 24h)`,
          link: `https://www.coingecko.com/en/coins/${coin}`,
          source: "CoinGecko",
          desc: `24h change: ${sign}${chg.toFixed(2)}%`,
          timestamp: now,
          category: "Markets",
          alertLevel: Math.abs(chg) >= 10 ? "breaking" : "",
        };
      });
    },
  },
];

async function defaultHttp(url) {
  const res = await fetch(url, {
    headers: { "user-agent": "NouGenNews/1.0 (public-apis integration)", accept: "application/json" },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function listPublicApis() {
  return PUBLIC_APIS.map(({ id, name, category, auth, url }) => ({ id, name, category, auth, url }));
}

async function fetchPublicApi(id, opts = {}) {
  const spec = PUBLIC_APIS.find((p) => p.id === String(id || "").trim());
  if (!spec) return { ok: false, id, error: `unknown_public_api: ${id}`, items: [] };
  const limit = Math.max(1, Math.min(Number(opts.limit) || 6, 20));
  const http = opts.http || defaultHttp;
  try {
    const items = spec.fetchCustom
      ? await spec.fetchCustom(limit, http)
      : spec.parse(await http(spec.url), limit);
    return { ok: true, id: spec.id, name: spec.name, category: spec.category, count: items.length, items };
  } catch (err) {
    return { ok: false, id: spec.id, name: spec.name, error: String(err?.message || err), count: 0, items: [] };
  }
}

async function fetchAllPublicApis(opts = {}) {
  const ids = Array.isArray(opts.ids) && opts.ids.length ? opts.ids : PUBLIC_APIS.map((p) => p.id);
  const results = await Promise.all(ids.map((id) => fetchPublicApi(id, opts)));
  const items = results.flatMap((r) => r.items || []);
  return {
    ok: results.some((r) => r.ok),
    sources: results.map(({ id, name, ok, count, error }) => ({ id, name, ok, count, ...(error ? { error } : {}) })),
    total: items.length,
    items,
  };
}

async function syncPublicApisToMuse(opts = {}) {
  const feed = await fetchAllPublicApis(opts);
  if (!feed.items.length) return { ok: false, feed, sync: null };
  const museBridge = require("./muse-bridge");
  const prev = museBridge.readSnapshot({ stateFile: opts.stateFile });
  const sync = await museBridge.publishSnapshot(
    { stories: [...feed.items, ...prev.stories], source: "nougennews-public-apis" },
    { stateFile: opts.stateFile, bridgeUrl: opts.bridgeUrl, bridgeToken: opts.bridgeToken },
  );
  return { ok: feed.ok && sync.ok, feed, sync };
}

module.exports = { PUBLIC_APIS, listPublicApis, fetchPublicApi, fetchAllPublicApis, syncPublicApisToMuse };
