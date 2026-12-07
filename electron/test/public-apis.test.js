const test = require("node:test");
const assert = require("node:assert/strict");
const { listPublicApis, fetchPublicApi, fetchAllPublicApis } = require("../public-apis");

test("public-apis registry lists 5 zero-auth HTTPS providers", () => {
  const list = listPublicApis();
  assert.equal(list.length, 5);
  assert.ok(list.every((p) => p.auth === "none" && p.url.startsWith("https://")));
});

test("fetchAllPublicApis normalizes items and degrades cleanly per source", async () => {
  const mockHttp = async (url) => {
    if (url.includes("spaceflightnewsapi")) {
      return { results: [{ id: 1, title: "Starship Test", url: "https://example.com/s", news_site: "SpaceNews", summary: "Launch update", published_at: "2026-12-02T12:00:00Z" }] };
    }
    if (url.includes("topstories")) return [101];
    if (url.includes("/item/101")) return { id: 101, title: "HN Story", url: "https://example.com/hn", score: 200, descendants: 50, time: 1796250000 };
    if (url.includes("earthquake.usgs.gov")) {
      return { features: [{ id: "q1", properties: { mag: 6.2, title: "M 6.2 Pacific", url: "https://usgs.gov/q1", place: "Pacific", time: 1796250000000 } }] };
    }
    if (url.includes("api.weather.gov")) throw new Error("simulated timeout");
    if (url.includes("coingecko")) return { bitcoin: { usd: 95000, usd_24h_change: 3.4 } };
    return {};
  };

  const res = await fetchAllPublicApis({ limit: 3, http: mockHttp });
  assert.equal(res.ok, true);
  assert.equal(res.total, 4);
  const quake = res.items.find((i) => i.id === "usgs:q1");
  assert.equal(quake.alertLevel, "red");
  const nws = res.sources.find((s) => s.id === "nws_alerts");
  assert.equal(nws.ok, false);

  const bad = await fetchPublicApi("nope");
  assert.equal(bad.ok, false);
});
