// Evidence collector for the IG loop: corroboration only, never post output.
// Fetches each source page, pulls og:image / og:video / twitter:image, saves them under <post>/evidence/,
// and writes evidence/manifest.json (url, type, source, timestamp, license guess, claim) plus the claims
// no second independent source supports.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const META_RE = /<meta\s+[^>]*?(?:property|name)=["'](og:image|og:video(?::url)?|twitter:image)["'][^>]*?content=["']([^"']+)["'][^>]*>/gi;
const META_RE_REV = /<meta\s+[^>]*?content=["']([^"']+)["'][^>]*?(?:property|name)=["'](og:image|og:video(?::url)?|twitter:image)["'][^>]*>/gi;

export function extractMedia(html, pageUrl) {
  const out = new Map();
  const add = (key, url) => {
    try {
      const abs = new URL(url.replace(/&amp;/g, "&"), pageUrl).href;
      if (!out.has(abs)) out.set(abs, { url: abs, type: key.startsWith("og:video") ? "video" : "image", meta: key });
    } catch (_) { /* bad url, skip */ }
  };
  for (const m of String(html).matchAll(META_RE)) add(m[1].toLowerCase(), m[2]);
  for (const m of String(html).matchAll(META_RE_REV)) add(m[2].toLowerCase(), m[1]);
  return [...out.values()];
}

// Commercial news media is presumed all-rights-reserved unless the host says otherwise.
export function guessLicense(url) {
  const h = new URL(url).hostname;
  if (/wikimedia\.org$/.test(h)) return "check-commons-metadata";
  if (/(^|\.)nasa\.gov$/.test(h) || /\.gov$/.test(h)) return "public-domain-likely (US gov)";
  return "all-rights-reserved (presumed)";
}

function host(u) { return new URL(u).hostname.replace(/^www\./, ""); }

// claims: [{ claim, sources: [url...] }] -> those with fewer than 2 distinct source hosts.
export function unsupportedClaims(claims) {
  return claims.filter((c) => new Set((c.sources || []).map(host)).size < 2).map((c) => c.claim);
}

export async function collectEvidence({ postDir, sources, claims = [], extra = [], fetchImpl = fetch }) {
  const dir = path.join(postDir, "evidence");
  fs.mkdirSync(dir, { recursive: true });
  const items = [];
  const errors = [];
  for (const src of sources) {
    try {
      const res = await fetchImpl(src, { headers: { "user-agent": "NouGenIGLoop/0.1 (evidence)" } });
      const html = await res.text();
      for (const m of extractMedia(html, src)) {
        let file = null;
        try {
          const r = await fetchImpl(m.url);
          if (r.ok) {
            const ext = (path.extname(new URL(m.url).pathname) || (m.type === "video" ? ".mp4" : ".jpg")).slice(0, 6);
            file = `${host(src)}_${items.length}${ext}`;
            fs.writeFileSync(path.join(dir, file), Buffer.from(await r.arrayBuffer()));
          }
        } catch (e) { errors.push({ url: m.url, error: String(e.message || e) }); }
        items.push({
          url: m.url, type: m.type, source: src, file, timestamp: new Date().toISOString(),
          license_guess: guessLicense(m.url),
          supports: claims.filter((c) => (c.sources || []).includes(src)).map((c) => c.claim),
          use_in_post: false,
        });
      }
    } catch (e) { errors.push({ url: src, error: String(e.message || e) }); }
  }
  const manifest = {
    purpose: "corroboration only; nothing here may appear in post output",
    generated_at: new Date().toISOString(),
    sources, claims, items: [...items, ...extra], errors,
    unsupported_claims: unsupportedClaims(claims),
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [postDir, specFile] = process.argv.slice(2);
  const spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
  collectEvidence({ postDir, ...spec }).then((m) => console.log(JSON.stringify({
    items: m.items.length, errors: m.errors.length, unsupported_claims: m.unsupported_claims,
  }, null, 2)));
}
