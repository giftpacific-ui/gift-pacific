#!/usr/bin/env node
/**
 * P16C: READ-ONLY function footprint analyzer. Changes nothing, touches no database, reads no env vars.
 *
 * Usage (after `pnpm build`, and optionally after `npx vercel build`):
 *   node scripts/analyze-function-footprint.mjs [--project .] [--json report.json] [--top 25]
 *
 * Part A reads `.next/server/**.nft.json` (the per-route file traces Vercel packages into Functions).
 * Part B reads `.vercel/output/functions/**.func` (what Vercel actually uploads), if present.
 * It answers: how many distinct Functions exist, how big each is, what is shared, and why routes are split.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const project = path.resolve(opt("project", "."));
const jsonOut = opt("json", "");
const TOP = Number(opt("top", "25"));
const mb = (n) => (n / 1024 / 1024).toFixed(2) + " MB";

function walk(dir, match, out = [], ancestors = new Set()) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return out;
  }
  if (ancestors.has(real)) return out; // symlink CYCLE guard (ancestors only: grouped routes legitimately link to one shared dir)
  const chain = new Set(ancestors).add(real);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = fs.statSync(p).isDirectory(); // Vercel links grouped routes to a shared *.func directory
      } catch {
        isDir = false;
      }
    }
    if (isDir) walk(p, match, out, chain);
    else if (match(p)) out.push(p);
  }
  return out;
}

/** "…/node_modules/.pnpm/@prisma+client@6/node_modules/@prisma/client/x.js" -> "@prisma/client" */
function packageOf(file) {
  const parts = file.split(path.sep);
  const i = parts.lastIndexOf("node_modules");
  if (i < 0) return "(project files)";
  const a = parts[i + 1];
  return a && a.startsWith("@") ? `${a}/${parts[i + 2]}` : a;
}

const sizeCache = new Map();
function statSize(file) {
  if (sizeCache.has(file)) return sizeCache.get(file);
  let s = 0;
  try {
    const real = fs.realpathSync(file);
    const st = fs.statSync(real);
    s = st.isFile() ? st.size : 0;
  } catch {
    s = 0;
  }
  sizeCache.set(file, s);
  return s;
}

// ---------------------------------------------------------------- Part A: nft traces
const serverDir = path.join(project, ".next", "server");
const report = { project, partA: null, partB: null };

if (!fs.existsSync(serverDir)) {
  console.log(`!! ${serverDir} not found. Run \`pnpm build\` first. Part A skipped.\n`);
} else {
  const traces = walk(serverDir, (p) => p.endsWith(".nft.json"));
  const perEntry = [];
  const fileUse = new Map(); // abs file -> count of entries
  const signatures = new Map(); // sig -> [entry names]
  for (const t of traces) {
    let json;
    try {
      json = JSON.parse(fs.readFileSync(t, "utf8"));
    } catch {
      continue;
    }
    const base = path.dirname(t);
    const files = [...new Set((json.files || []).map((f) => path.resolve(base, f)))];
    const seenReal = new Set();
    let bytes = 0;
    for (const f of files) {
      let real = f;
      try {
        real = fs.realpathSync(f);
      } catch {
        /* missing file: ignore */
      }
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      bytes += statSize(f);
      fileUse.set(real, (fileUse.get(real) || 0) + 1);
    }
    const name = path.relative(serverDir, t).replace(/\.nft\.json$/, "");
    perEntry.push({ name, files: seenReal.size, bytes });
    const depsOnly = [...seenReal].filter((f) => f.includes(`${path.sep}node_modules${path.sep}`)).sort();
    const sig = crypto.createHash("sha1").update(depsOnly.join("\n")).digest("hex").slice(0, 12);
    signatures.set(sig, [...(signatures.get(sig) || []), name]);
  }
  perEntry.sort((a, b) => b.bytes - a.bytes);

  const pkgUnique = new Map(); // pkg -> {bytes, entries}
  for (const [file, n] of fileUse) {
    const pkg = packageOf(file);
    const cur = pkgUnique.get(pkg) || { bytes: 0, maxEntries: 0 };
    cur.bytes += statSize(file);
    cur.maxEntries = Math.max(cur.maxEntries, n);
    pkgUnique.set(pkg, cur);
  }
  const pkgRows = [...pkgUnique.entries()].map(([pkg, v]) => ({ pkg, ...v })).sort((a, b) => b.bytes - a.bytes);
  const fileRows = [...fileUse.entries()]
    .map(([file, n]) => ({ file: path.relative(project, file), bytes: statSize(file), entries: n }))
    .sort((a, b) => b.bytes - a.bytes);

  const total = perEntry.reduce((s, e) => s + e.bytes, 0);
  const clusters = [...signatures.entries()].map(([sig, names]) => ({ sig, count: names.length, sample: names[0] }));
  clusters.sort((a, b) => b.count - a.count);

  report.partA = {
    entries: perEntry.length,
    distinctTraceSets: signatures.size,
    sumOfPerEntryBytes: total,
    largest: perEntry.slice(0, TOP),
    smallest: perEntry.slice(-5),
    topPackages: pkgRows.slice(0, TOP),
    topFiles: fileRows.slice(0, TOP),
    clusters: clusters.slice(0, 10),
  };

  console.log("=== PART A: .next/server nft traces ===");
  console.log(`trace files (entries): ${perEntry.length}   distinct node_modules dependency sets: ${signatures.size}`);
  console.log(`naive sum if every entry were its own Function: ${mb(total)}`);
  console.log(`\nLargest entries:`);
  for (const e of perEntry.slice(0, 10)) console.log(`  ${mb(e.bytes).padStart(10)}  ${String(e.files).padStart(6)} files  ${e.name}`);
  console.log(`\nLargest packages (counted once, by trace membership):`);
  for (const p of pkgRows.slice(0, 15)) console.log(`  ${mb(p.bytes).padStart(10)}  in up to ${String(p.maxEntries).padStart(3)} entries  ${p.pkg}`);
  console.log(`\nLargest single files:`);
  for (const f of fileRows.slice(0, 10)) console.log(`  ${mb(f.bytes).padStart(10)}  in ${String(f.entries).padStart(3)} entries  ${f.file}`);
  console.log(`\nMost common identical dependency sets (routes whose node_modules traces are identical):`);
  for (const c of clusters.slice(0, 5)) console.log(`  ${String(c.count).padStart(4)} entries share set ${c.sig} (e.g. ${c.sample})`);
}

// ---------------------------------------------------------------- Part B: .vercel/output
const fnRoot = path.join(project, ".vercel", "output", "functions");
if (!fs.existsSync(fnRoot)) {
  console.log(`\n=== PART B: skipped (${path.relative(project, fnRoot)} not found; run \`npx vercel build\` to produce it) ===`);
} else {
  const funcDirs = walk(fnRoot, (p) => p.endsWith(".vc-config.json")).map((p) => path.dirname(p));
  const byReal = new Map(); // realpath -> {routes:[], config}
  for (const d of funcDirs) {
    let real = d;
    try {
      real = fs.realpathSync(d);
    } catch {
      /* ignore */
    }
    const cfg = JSON.parse(fs.readFileSync(path.join(real, ".vc-config.json"), "utf8"));
    const cur = byReal.get(real) || { routes: [], cfg };
    cur.routes.push(path.relative(fnRoot, d));
    byReal.set(real, cur);
  }
  const dirSize = (dir) => {
    let s = 0;
    for (const f of walk(dir, () => true)) s += statSize(f);
    return s;
  };
  const lambdas = [...byReal.entries()].map(([real, v]) => ({
    dir: path.relative(fnRoot, real),
    routes: v.routes.length,
    bytes: dirSize(real),
    runtime: v.cfg.runtime,
    maxDuration: v.cfg.maxDuration ?? null,
    memory: v.cfg.memory ?? null,
    regions: v.cfg.regions ?? null,
  }));
  lambdas.sort((a, b) => b.bytes - a.bytes);
  const configKey = (l) => `${l.runtime}|maxDuration=${l.maxDuration}|memory=${l.memory}|regions=${JSON.stringify(l.regions)}`;
  const byCfg = new Map();
  for (const l of lambdas) byCfg.set(configKey(l), [...(byCfg.get(configKey(l)) || []), l]);
  const uploaded = lambdas.reduce((s, l) => s + l.bytes, 0);

  report.partB = { routeEntries: funcDirs.length, distinctLambdas: lambdas.length, uploadedBytes: uploaded, lambdas: lambdas.slice(0, TOP) };
  console.log("\n=== PART B: .vercel/output/functions ===");
  console.log(`route entries (*.func): ${funcDirs.length}   DISTINCT Functions (after resolving symlinks): ${lambdas.length}`);
  console.log(`estimated upload footprint (distinct Functions only): ${mb(uploaded)}`);
  console.log(`\nFunctions grouped by Vercel config (a differing config forces a separate group):`);
  for (const [k, ls] of byCfg) console.log(`  ${String(ls.length).padStart(4)} Function(s), ${String(ls.reduce((s, l) => s + l.routes, 0)).padStart(4)} routes  ${k}`);
  console.log(`\nLargest Functions:`);
  for (const l of lambdas.slice(0, 10)) console.log(`  ${mb(l.bytes).padStart(10)}  serves ${String(l.routes).padStart(3)} route(s)  ${l.dir}`);
}

if (jsonOut) {
  fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2));
  console.log(`\nJSON written to ${jsonOut}`);
}
