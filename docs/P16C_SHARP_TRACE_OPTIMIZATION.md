# P16C — Vercel Sharp trace optimization

## Evidence

The supplied `.next` ZIP contains `next-server.js.nft.json`. Its trace lists:

- `sharp` package files under the pnpm virtual store;
- `@img/colour`;
- the platform-specific `@img/sharp-win32-x64` binary and loader.

The individual `.next/server/app/**/*.nft.json` route traces do not list Sharp. The application source has no direct `sharp` import. This identifies the framework image-optimizer implementation as the trace edge, rather than a route-level application import.

The uploaded build was generated on Windows. Its Windows binary is evidence of the package edge only; it is not evidence of which Linux binary Vercel will package.

## Change

`next.config.ts` now uses `outputFileTracingExcludes` for both the global route trace key (`/*`) and the separate production-server trace key (`next-server`). It excludes Sharp, its platform binaries and `@img/colour`, matching both root `node_modules` paths and pnpm virtual-store paths. The packages are not removed from `package.json` or the lockfile. `next dev` retains its normal optimizer dependency, but a self-hosted production build using these traces would also omit Sharp; this optimization is intended for this Vercel deployment target only.

This is intended for the Vercel deployment target, where Next.js Image Optimization is provided by Vercel's platform. The custom image loader remains unchanged in behaviour: Cloudinary images still use Cloudinary transformations, and other eligible images still request `/_next/image`.

## Verification status

- Static source scan: no direct `sharp` imports in `src/`.
- Supplied build trace: Sharp is in `next-server.js.nft.json`, not individual app route NFT traces.
- Build, Linux trace, Vercel Function size, and image-optimization smoke test: **not run** in this environment.

## Required post-deploy checks

1. Confirm Function bundle size decreases in Vercel Deployment Resources.
2. Open a product page and verify local/allow-listed non-Cloudinary images still load through `/_next/image`.
3. Verify Cloudinary images still load with the expected transformation URL.
4. If image optimization fails or Sharp remains in the Vercel Function trace, revert this exclusion and investigate the Vercel builder's actual trace instead of widening the pattern.
