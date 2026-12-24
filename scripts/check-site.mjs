#!/usr/bin/env node
// Crawl a deployment of this site and report broken pages and local assets.
//
//   node scripts/check-site.mjs <base-url> [baseline-url]
//
// For every folder in the repo that has an index.html, checks that:
//   - /<folder> redirects to /<folder>/   (trailing slash, so ./relative paths work)
//   - /<folder>/ returns 200
//   - every local src/href in that page returns 200
// The homepage (/) and its assets are checked too.
//
// With a baseline URL (e.g. the live GitHub Pages site), the same checks run
// against both, and the report separates problems that are new on <base-url>
// from ones that were already broken on the baseline.
//
// Writes the full results to check-site-report.json in the current directory.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CONCURRENCY = 8;

const [base, baseline] = process.argv.slice(2).map((u) => u && u.replace(/\/+$/, ""));
if (!base) {
  console.error("usage: node scripts/check-site.mjs <base-url> [baseline-url]");
  process.exit(2);
}

// Folders that would be served as pages.
const SKIP = new Set(["node_modules", "scripts", ".git", ".github"]);
const folders = fs
  .readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !SKIP.has(d.name))
  .map((d) => d.name)
  .filter((name) => fs.existsSync(path.join(ROOT, name, "index.html")))
  .sort();

// Local src/href values in a page: not absolute URLs, anchors, mailto, data, js.
function localRefs(html) {
  const refs = new Set();
  for (const m of html.matchAll(/\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    const v = m[1].trim();
    if (!v || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\{\{)/i.test(v)) continue;
    refs.add(v);
  }
  return [...refs];
}

// For protected Vercel previews: CHECK_SITE_COOKIE="_vercel_jwt=..." (get it by
// opening a share link, e.g. curl -sI "<preview>/?_vercel_share=..." | grep set-cookie).
// Sent only to <base-url>, never to the baseline.
const COOKIE = process.env.CHECK_SITE_COOKIE;

async function get(url, redirect = "follow") {
  const headers = COOKIE && url.startsWith(base + "/") ? { cookie: COOKIE } : {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { redirect, headers, signal: AbortSignal.timeout(20000) });
      const body = redirect === "follow" && /html/.test(res.headers.get("content-type") || "")
        ? await res.text()
        : (await res.arrayBuffer(), "");
      return { status: res.status, location: res.headers.get("location"), body };
    } catch (e) {
      if (attempt === 2) return { status: 0, error: String(e.cause?.code || e.message), body: "" };
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

async function pool(items, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (i < items.length) {
        const n = i++;
        out[n] = await fn(items[n]);
      }
    })
  );
  return out;
}

// Returns a list of problems for one site, keyed so two sites can be compared.
async function checkSite(site) {
  const problems = new Map(); // key -> description
  const assetCache = new Map();

  async function checkAsset(url, page) {
    const pathKey = new URL(url).pathname + new URL(url).search;
    if (!assetCache.has(pathKey)) assetCache.set(pathKey, get(url));
    const r = await assetCache.get(pathKey);
    if (r.status !== 200) {
      problems.set(`asset ${page} -> ${pathKey}`, `${r.status || r.error}`);
    }
  }

  const pages = ["", ...folders];
  await pool(pages, async (folder) => {
    const pagePath = folder ? `/${folder}/` : "/";

    if (folder) {
      const r = await get(`${site}/${folder}`, "manual");
      const loc = r.location ? new URL(r.location, `${site}/`).pathname : null;
      if (!(r.status >= 300 && r.status < 400 && loc === pagePath)) {
        problems.set(`redirect /${folder}`, `${r.status || r.error} -> ${loc ?? "(no redirect)"}`);
      }
    }

    const page = await get(`${site}${pagePath}`);
    if (page.status !== 200) {
      problems.set(`page ${pagePath}`, `${page.status || page.error}`);
      return;
    }
    const refs = localRefs(page.body);
    await Promise.all(refs.map((ref) => checkAsset(new URL(ref, `${site}${pagePath}`).href, pagePath)));
  });

  return problems;
}

console.log(`Checking ${folders.length + 1} pages on ${base}${baseline ? ` (baseline ${baseline})` : ""}...`);
const [now, before] = await Promise.all([checkSite(base), baseline ? checkSite(baseline) : null]);

const report = { base, baseline: baseline ?? null, pages: folders.length + 1, new: {}, alreadyBroken: {}, fixed: {} };
for (const [k, v] of now) (before && before.has(k) ? report.alreadyBroken : report.new)[k] = v;
if (before) for (const [k, v] of before) if (!now.has(k)) report.fixed[k] = v;

fs.writeFileSync("check-site-report.json", JSON.stringify(report, null, 2) + "\n");

const print = (title, obj) => {
  const entries = Object.entries(obj);
  console.log(`\n${title}: ${entries.length}`);
  for (const [k, v] of entries.sort()) console.log(`  ${k}  [${v}]`);
};
print(baseline ? "New problems" : "Problems", report.new);
if (baseline) {
  print("Already broken on baseline", report.alreadyBroken);
  print("Broken on baseline, OK now", report.fixed);
}
console.log("\nFull report: check-site-report.json");
process.exit(Object.keys(report.new).length ? 1 : 0);
