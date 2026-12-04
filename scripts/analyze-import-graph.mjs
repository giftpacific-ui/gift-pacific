// P16C: READ-ONLY static import graph. Usage: node scripts/analyze-import-graph.mjs . [out.json]
// Reports which heavy packages each Next entry (page/route/proxy) can reach. Heuristic regex parse; no build needed.
// Read-only static import graph: which heavy packages does each Next entry reach?
import fs from "node:fs"; import path from "node:path";
const root = process.argv[2]; const src = path.join(root, "src");
const exts = [".ts",".tsx",".js",".mjs",".json","/index.ts","/index.tsx"];
function walk(d, out=[]) { for (const f of fs.readdirSync(d,{withFileTypes:true})) { const p=path.join(d,f.name); f.isDirectory()?walk(p,out):out.push(p);} return out; }
const files = walk(src).filter(f=>/\.(ts|tsx)$/.test(f));
const set = new Set(files);
function resolve(spec, from) {
  let base;
  if (spec.startsWith("@/")) base = path.join(src, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const e of ["",...exts]) { const c = base+e; if (set.has(c)) return c; }
  return null;
}
const impRe = /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\)/g;
const info = new Map();
for (const f of files) {
  const t = fs.readFileSync(f,"utf8");
  const typeOnly = new Set();
  for (const m of t.matchAll(/import\s+type\s+[^'"]*?from\s+["']([^"']+)["']/g)) typeOnly.add(m[1]);
  const deps=[], pk=new Set();
  for (const m of t.matchAll(impRe)) {
    const s = m[1]||m[2]||m[3]; if(!s) continue;
    if (typeOnly.has(s)) continue;
    const r = resolve(s,f);
    if (r) deps.push(r); else if (!s.startsWith(".") && !s.startsWith("@/")) {
      const name = s.startsWith("@")? s.split("/").slice(0,2).join("/") : s.split("/")[0]; pk.add(name);
    }
  }
  info.set(f,{deps,pk,client:/^\s*["']use client["']/m.test(t.slice(0,300))});
}
const HEAVY = ["@prisma/client","recharts","cloudinary","nodemailer","sanitize-html","html-to-text","htmlparser2","bcryptjs","jose","zod","react-hook-form","@tanstack/react-query","radix-ui","lucide-react","embla-carousel-react","zustand","slugify","sonner"];
function reach(entry) {
  const seen=new Set([entry]), q=[entry], pk=new Set();
  while(q.length){const f=q.pop(); const i=info.get(f); i.pk.forEach(p=>pk.add(p)); for(const d of i.deps) if(!seen.has(d)){seen.add(d);q.push(d);}}
  return {pk, n:seen.size};
}
const entries = files.filter(f=>/\/(page|route)\.tsx?$/.test(f) || /\/src\/(sitemap|robots)\.ts$/.test(f) || /app\/(sitemap|robots)\.ts$/.test(f) || f.endsWith("/src/proxy.ts"));
// Add layouts reachable per page (root + group layouts)
function layoutsFor(entry){ const out=[]; let d=path.dirname(entry); const appDir=path.join(src,"app"); while(d.startsWith(appDir)){ for(const n of ["layout.tsx"]){const l=path.join(d,n); if(set.has(l)) out.push(l);} d=path.dirname(d);} return out; }
const rows=[];
for (const e of entries) {
  const all=[e,...layoutsFor(e)]; const pk=new Set(); let n=0;
  for(const x of all){const r=reach(x); r.pk.forEach(p=>pk.add(p)); n+=r.n;}
  rows.push({entry:path.relative(src,e), modules:n, heavy:HEAVY.filter(h=>pk.has(h))});
}
const out = {entries: rows, summary:{}};
for (const h of HEAVY) out.summary[h]=rows.filter(r=>r.heavy.includes(h)).length;
out.total=rows.length;
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
console.log("entries:",rows.length);
console.table(out.summary);
