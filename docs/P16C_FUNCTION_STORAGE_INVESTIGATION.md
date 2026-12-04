# P16C: Vercel Function Storage investigation

Status: **Step 1 (static investigation) complete. Steps 2 to 4 (build, measure, verify) could not be run in the environment this was prepared in. No runtime code was changed.**

## 0. Limitations

The environment used for this investigation had no network access, no `node_modules` and no pnpm. Therefore:

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm lint`, `pnpm typecheck` and the tests were **not run**.
- No `.next/` or `.vercel/output/` exists, so **no Function count, bundle size or trace was measured**. Every size below is either a number you supplied (134 Functions, ~37.1 MB) or labelled as an estimate.
- Vercel's own packaging (grouping, symlinking, how the dashboard counts storage) cannot be reproduced locally in any case. Only `vercel build` approximates it, and only a new deployment shows the real number.

Per the brief ("do not change code until the cause is supported by evidence") the only addition is a read-only measurement tool, `scripts/analyze-function-footprint.mjs`. Nothing in `src/`, `prisma/`, `next.config.ts` or `package.json` was modified.

## 1. What the source proves

| Question | Finding | Evidence |
|---|---|---|
| Stack | Next.js 16.3.3, App Router only (no `pages/`), React 19, Prisma 6.19.3, pnpm 11, Node 22 | `package.json`, tree |
| `vercel.json` | None exists, so no `functions` overrides, no `includeFiles`/`excludeFiles` | file listing |
| `next.config.ts` | No `outputFileTracingRoot` / `Includes` / `Excludes`, no `serverExternalPackages`, no `output: "standalone"`. Only headers, one rewrite, image config | file read |
| Entry points | 108 pages + 21 route handlers + `sitemap.ts` + `robots.ts` + `proxy.ts` = **132**, within 2 of the 134 reported (the remainder is probably `_not-found` or similar; unverified) | route scan |
| Why almost every route is a Function | All 75 admin pages sit under `admin/(dashboard)/layout.tsx` (`force-dynamic`); `account/layout.tsx` is `force-dynamic`; the **root layout** `generateMetadata()` calls `getStoreSettings()` (database), and the shop layout calls `getSession()` and `getActiveBanners()`. Dynamic routes cannot be prerendered, so each needs server code | `layout.tsx` files |
| Is Prisma needed everywhere? | **Yes.** A static import-graph over `src/` shows `@prisma/client` is reachable from **131 of 131** entries, including `/about` and `robots.ts`, via the root layout. It cannot be removed from any route without changing behaviour | `node scripts/analyze-import-graph.mjs .` (reproducible, no build needed) |
| Are heavy libraries leaking into unrelated routes? | **No.** Reach by entry: `recharts` 1 (admin dashboard home), `embla-carousel-react` 1 (home), `cloudinary` 11 (admin media pages), `sanitize-html` / `html-to-text` / `htmlparser2` 5, `nodemailer` 15. There is no image, PDF, CSV or spreadsheet library in `package.json`. This hypothesis is **rejected** | graph + `package.json` |
| Does app code widen file tracing? | **No.** `src/` contains no `fs` import, no `process.cwd()`, no `__dirname`/`import.meta`, no non-literal dynamic `import()`, and no import from `tests/`, `scripts/`, `docs/` or `prisma/seed`. `public/` is 1.6 MB. This hypothesis is **rejected** for application code | grep |
| Route config that splits Functions | `maxDuration = 60` on **11** entries (6 admin pages: `abandoned-carts`, `email-marketing/{campaigns, campaigns/new, campaigns/[id], queue}`, `incomplete-checkouts/reminders`; 5 handlers: `courier/reconcile`, `email/campaigns/dispatch`, `email/queue`, `fraud/maintenance`, `tracking/retry`). No `runtime`, `preferredRegion` or memory settings anywhere | grep |
| Middleware | `src/proxy.ts` (Next 16 Node-runtime proxy) imports `redirect.service` and `lib/auth/session`, so it is one Function and also carries Prisma. Required for redirects and admin/account gating; not to be touched | file read |

## 2. Why every Function is ~37 MB (and why that is probably not a bug)

Every entry reaches Prisma, `@tanstack/react-query`, `sonner`, Radix, `zod` and the Next server runtime. Identical sizes across unrelated routes are therefore **expected**, not evidence of accidental duplication in app code. The most plausible dominant contributors are the Prisma query engine library for Linux (on the order of 15 to 20 MB), `@prisma/client` runtime files, and the Next/React server runtime. **This composition is an estimate from known package sizes, not a measurement.** `sharp` is listed in the lockfile (optional dependency of Next, `allowBuilds: sharp: false` only disables its install script, not its prebuilt `@img/*` binaries); whether Next's trace pulls those binaries into each Function is **unverified and is the first thing to check** in the measurement below.

## 3. The two claims that need data before any code change

**H1: "134 Functions" may be 134 *routes* mapped onto far fewer Lambdas.** The Vercel Next.js builder groups routes with identical configuration into shared Lambdas (limited by size and keyed by config such as `maxDuration`), and a Resources view that lists per-route rows would show the same size on every member of a group. Near-identical sizes (37.1 MB for most, 34 to 35 MB for some) fit that pattern, and the `maxDuration = 60` routes would form a separate group. If true, reducing route count would not reduce storage, and `maxDuration` removal would at most merge 1 to 2 groups. **Test:** the "DISTINCT Functions" line in Part B of the tool (section 5).

**H2: the 8 GB is mostly retained deployments, not the current build.** Arithmetic only: 134 × 37.1 MB ≈ 4.9 GB. If that were one deployment's footprint, 8 GB implies more than one retained deployment is being counted; if H1 holds, one deployment is far smaller than 4.9 GB and 8 GB is almost certainly accumulated history. **I cannot see your Vercel account, so this is unproven.** Per the brief: code optimisation cannot reclaim storage already retained for old deployments. Check Usage / Settings → Deployment Retention and delete old or orphaned deployments; do not expect a code change to do that.

## 4. Candidate changes (NOT applied; each needs the section 5 data first)

| # | Change | Expected effect | Risk | Apply only if |
|---|---|---|---|---|
| C1 | Remove `maxDuration = 60` from the 11 entries | Could merge 1 to 2 Lambda groups (H1) | **High**: these run campaign sends, queue dispatch, fraud maintenance, tracking retry. If the project is not on Fluid Compute the default is 10 s and sends would time out. Touches P13/P14/P15e behaviour, which is out of scope | Part B shows the 60 s group is a large share of distinct Lambdas **and** you confirm the project's default duration. Otherwise leave as is |
| C2 | `outputFileTracingExcludes` for `@img/sharp-*` / `sharp-libvips` | Could remove ~10 to 20 MB per Lambda if Part A shows those files in traces | Low-medium: `next/image` optimisation on Vercel is platform-side, but verify image routes after deploy | Part A lists `@img/sharp-libvips-linux-x64` in the top packages |
| C3 | `outputFileTracingExcludes` for Prisma files not used at runtime (for example non-Linux engines or the `prisma` CLI) | Variable | Medium: the brief forbids blind Prisma exclusions | Part A shows a Prisma file that is provably unused |
| C4 | Delete old deployments / lower retention | Directly reduces the retained total | None to code | H2 |

Not recommended: Edge runtime, removing routes, `serverExternalPackages` experiments, or any change to `proxy.ts`.

## 5. How to finish Steps 2 to 4 (about 10 minutes)

```bash
pnpm install --frozen-lockfile
pnpm build
node scripts/analyze-function-footprint.mjs --json before-nft.json     # Part A: per-route traces
npx vercel pull --environment=preview && npx vercel build               # Part B: the actual Function output
node scripts/analyze-function-footprint.mjs --json before-vercel.json
pnpm lint && pnpm typecheck && pnpm test
```

`vercel pull` only downloads variables; it modifies nothing in Vercel. Do not use `--prod` flags that deploy. Send me `before-vercel.json` (or paste the console output) and I will apply only the changes the data justifies, then produce before/after figures.

How to read it:
- **Part B "DISTINCT Functions"** is the number that matters. Far below 134 confirms H1; about 134 means one Lambda per route.
- **"Functions grouped by config"** shows exactly how much `maxDuration` splits things.
- **Part A "Largest packages"** shows what the ~37 MB is made of, and whether `@img/sharp-*` is in it.

The section 1 import-graph numbers can be reproduced with `node scripts/analyze-import-graph.mjs .` (heuristic regex parse, not a bundler).

## 6. Smoke-test checklist for the eventual deployment

Login, register, forgot/reset password, OAuth start/callback, `/`, `/shop`, `/products/[slug]`, `/boxes/[slug]`, `/search`, cart, `/checkout`, order confirmation, bKash callback/IPN, courier webhook, `/account` (orders, invoice, wishlist, settings), `/admin/login`, admin dashboard, products, orders, email-marketing (campaigns, queue, analytics), `/api/email/t/o/[token]` and `/t/c/[token]` (open/click tracking), unsubscribe, cart/checkout recovery links, `/sitemap.xml`, `/robots.txt`, an admin-managed redirect, and `/docs` redirect to `/` outside demo.

## 7. Honest summary

- Root cause of **134 Functions**: confirmed from source. Nearly every route is dynamic by design (database-backed root layout, `force-dynamic` admin/account layouts), plus route handlers.
- Root cause of **~37 MB each and the 8 GB**: **not proven.** Source analysis rejects duplicated heavy libraries and app-driven over-tracing, and leaves two unmeasured explanations (H1 grouping display, H2 retained deployments) plus one specific trace question (sharp binaries).
- Storage reduction: **not claimed.**
