# Gujarat Land Deals

Next.js 16 (App Router) + React 19 + TypeScript + Tailwind 4. Charts: Recharts. Map: Leaflet (plain, no react-leaflet).

## Map
- `src/app/page.tsx` – dashboard; `src/app/summary/page.tsx` – summary for relatives. Both render their content client-only (`LandLoader`, `SummaryLoader`)
- Static export (`output: 'export'` → `out/`), hosted on Firebase Hosting (Spark, free): `firebase.json`, `.github/workflows/deploy.yml`. Keep it serverless: no API routes, server actions or dynamic rendering
- `src/lib/land.ts` – e-Chavdi parser, entry-type dictionary, analysis, pin export. No imports: `scripts/build_dataset.mjs` compiles it alone with `typescript` and loads it
- `src/lib/land-storage.ts` – localStorage for imported pages, pins, village centre, my land, nearby settings, seen notices; backup/restore
- `src/lib/overlay.ts` – village map scans: 3-point affine alignment and IndexedDB storage (private, never committed)
- `src/lib/i18n.ts` – English / Gujarati: `useT()` gives `t('English', 'ગુજરાતી')`; `T` in `components/LangToggle.tsx` for server pages. Choice in localStorage; pages prerender in English
- `src/lib/parcels.ts` – survey parcels from the re-survey village map: loads `public/land/<village>/parcels.json` in the browser, places a notice's survey number on a parcel (exact, parent, then original number; ambiguous numbers only via the person's pin)
- `src/lib/geo.ts` – village outline types, KML/KMZ import (shapes and survey pins; private, localStorage)
- `src/data/land/` – `villages.ts` (config), `echavdi.json` and `boundaries.json` (generated; DataMeet, ODbL) and `watch.json` (area watch feed, typed and validated in `src/lib/watch.ts`)
- `scripts/` – `anyror_update.py` (monthly one-command update: fills AnyRoR forms by visible option text, the person types each CAPTCHA; e-Chavdi to `raw/`, 7/12 to git-ignored `private/712/` with change diff; rebuild + optional push from main), `collect_echavdi.py` (save pages while a person browses; helpers reused), `build_dataset.mjs`, `raw/` pages

## Commands (CI runs lint and typecheck)
- `npm run lint`, `npm run typecheck`, `npm run build`
- `npm run data:build` – regenerate `src/data/land/echavdi.json` from `scripts/raw/` (saved `.html` pages and "Dataset JSON" exports from the app)
- `npm run deploy` – build and deploy to Firebase Hosting (project in `.firebaserc`)
- `npm run watch:check` – validate `watch.json` (CI runs it)
- `python scripts/build_parcels.py scripts/private/<village>.kmz` – regenerate the public parcel layer (`public/land/<village>/parcels.json`, `resurvey-map.webp`) and `src/data/land/parcels.json` from a traced village-map KMZ
- `npm run boundaries:build` – regenerate `src/data/land/boundaries.json` from DataMeet's Gujarat village boundaries

## Conventions
- Never automate the AnyRoR CAPTCHA (no OCR, no solving services, no session tricks to skip it). Scripts may fill the rest of the form; a person types every CAPTCHA.
- 7/12 pages and the owner's survey list live in `scripts/private/` (git-ignored). Never commit them or put them in the build.
- Copy is calm and descriptive: no buy/sell advice, valuations or claims about why an entry happened.
- Do not store owner names from notice details.
- "My land" is private: keep it in localStorage only. Never commit a user's survey numbers or put them in the build. Village map scans and imported KML/KMZ shapes likewise stay in the browser unless the owner asks to publish them. Only public layers are committed: village outlines (`boundaries.json`) and the neutral survey-parcel layer (`public/land/`). `build_parcels.py` keeps only survey numbers, map words (Road, Check, Talav…) and geometry: never folder names, styles, notes or other named shapes from the KMZ, and the owner's land is never marked in it (gold highlighting happens in the browser from My land). Keep the source KMZ in `scripts/private/`.
- Every figure carries its source. Edit `echavdi.json` only by re-running the builder.
- Area watch (`watch.json`): area-level public developments only, each with at least one https source. Survey numbers only when a public notice prints them. Never add an owner's own land, prices, offers or other private details; matching against "my land" happens in the browser. Updated weekly by a scheduled task through a PR.
- Every visible string comes in both languages: `t('…', '…')` next to the code, Gujarati in plain everyday words with AnyRoR's own terms (નોંધ, સર્વે નં., ખાતા, બોજો, વારસાઈ, હક્ક કમી). Show e-Chavdi entry types as e-Chavdi writes them. Watch items carry `titleGu` / `summaryGu`.
- Lint forbids calling setState directly inside effects.
