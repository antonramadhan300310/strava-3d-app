# AGENTS.md

Personal 3D Activity Tracker — Next.js 14 App Router + Capacitor (Android) + MapLibre.
UI copy is Indonesian; code and identifiers are English.

## Commands

```bash
npm run dev                 # dev server on :3000
npm run build               # static export to out/ (next.config.mjs output: 'export')
npx tsc --noEmit            # typecheck
npx cap sync android        # copies out/ into android/app/src/main/assets/public
```

`npm run build` rewrites `.next/`, which breaks a running `next dev` process. Kill the
dev server before building, and delete `.next/` before restarting it afterwards.

## Environment

- `NEXT_PUBLIC_MAPTILER_KEY` — unset falls back to a flat dark style (`FALLBACK_STYLE`
  in `FlyoverMap.tsx`); the route still renders, terrain does not.
- `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` — both required, otherwise
  the Activities feed shows a "belum dikonfigurasi" notice instead of data.

## Architecture

- `src/lib/allmovaBrand.ts` + `src/components/AllmovaLogo.tsx` — the single source of the ALLMOVA
  identity. `allmovaBrand.ts` owns the lime `#D5FF24 → #69D900` and white `#FFFFFF → #D9E0E2`
  gradients, the four mark paths, the `ΛLLMOVA` wordmark geometry, `allmovaMarkSvg` /
  `allmovaMarkDataUrl`, and `drawAllmovaLogoOnCanvas` / `drawAllmovaMarkOnCanvas`. The React
  component exposes `full`, `compact` and `icon-only` variants; every screen (auth, activities
  header, share sheet) and every export (poster watermark, transparent sticker, MP4 watermark)
  reads the same geometry, so the logo cannot drift between UI and canvas. `src/app/icon.svg` is
  the same mark on the charcoal tile, and `scripts/generate-android-brand-assets.mjs` rasterises
  those same four paths into the Android launcher/splash PNGs. The web/JS side stays OTA-safe
  (SVG/Canvas only); the native copies below ship with a new APK.
- `src/components/AllmovaSplash.tsx` + `src/components/BootSplash.tsx` — branded loading screen
  (new logo + indeterminate lime bar + Indonesian status). `BootSplash` is server-rendered in
  `layout.tsx` so the static export's first paint is branded; `AppShell` sets
  `window.__allmovaAppReady` and dispatches `allmova:app-ready` at module load, and `BootSplash`
  also has an 8 s fallback so a failed bundle cannot trap the user. `AllmovaSplash` is reused by
  the `next/dynamic` fallback in `src/app/page.tsx` and by `AppShell`'s `SplashScreen` while the
  auth session restores.
- `src/components/AppShell.tsx` — tab state and overlay composition (`routes`, `record`,
  `activities`). The map stays mounted across tabs; `active` only toggles its interactivity.
- `src/lib/flyover.ts` — turf-based route maths: `buildFlyoverPath`, `pointAt`,
  `elevationAt`, `bearingAt` (look-ahead heading), `lerpBearing` (shortest-path smoothing).
- `src/lib/routePlannerEngine.ts` — `planRoute(waypoints, sportMode, routingMode)` for a whole
  multi-point plan and `planRouteSegment(from, to, sportMode, routingMode)` for one leg.
  `snap` posts per-sport `costing`/`costing_options` to Valhalla, decodes its shape at
  precision 6, then falls back to OSRM and finally to a densified straight geodesic.
  `straight`/legacy `offtrail` skips the routers entirely. `planRouteSegment` applies the
  switchback-safe guard (`shouldFallbackToStraight`: >4× the direct distance **and** >1.5 km
  longer) before attaching elevations, so a natural 2×–3.5× zig-zag survives while a road detour
  becomes a straight leg. Elevation comes from Open-Meteo (≤80 samples, zeroes offline);
  `elevationGainOf`/`elevationLossOf` smooth before summing so DEM steps do not inflate the
  climb; `route3dDistanceMeters` sums `sqrt(Δd² + Δz²)` with a 1.5 m noise deadband.
  `estimateSportMetrics` holds the speed/pace formulas and the Hike **Naismith** rule
  (4.5 km/h + 10 min per 100 m ascent + a light descent penalty), feeding both the Routes
  summary card and the duration saved with a route.
- `src/lib/routeSegments.ts` — per-leg planner state. `SegmentPlanState` keeps `waypoints`,
  one `segmentModes` entry per leg and the resolved `PlannedSegment[]`; `appendWaypoint` records
  the current toggle only for the new leg, so switching between **Ikuti Jalur** (`snap`) and
  **Garis Lurus (Off-Trail)** (`straight`) never rewrites earlier legs. `undoLastWaypoint`
  removes one waypoint + one leg by reference. `mergeSegmentCoordinates` joins the legs and
  de-duplicates the shared joints (~1e-6° tolerance, Valhalla's polyline rounding);
  `summarizeRoutingMode` writes `snap`/`offtrail`/`hybrid`; `routeSegmentsForMap` feeds
  `MapView`'s solid (`snap`) and dashed (`straight`) route layers.
- `src/lib/routeCoordinates.ts` — `normalizeRouteCoordinates(raw)` is the single reader for a
  stored polyline: `[lat,lng]` tuples (what the `allmova-landing` admin panel writes),
  `[lng,lat]` tuples, `{ lat, lng }` / `{ latitude, longitude }` / `{ lat, lon }` objects,
  JSON strings and GeoJSON (geometry, Feature, FeatureCollection, MultiLineString). Axis order
  is decided by out-of-range values first (`|v| > 90` can only be a longitude), then by sign,
  then by source order; a wrong guess loses points to the range check and the other reading
  wins. Output is always GeoJSON `[lng, lat, ele]`. `isValidLngLat` / `isValidRouteCoordinates`
  guard every MapLibre call: `new LngLat()` throws above 90° latitude, which is what blanked
  the screen when a `[lat, lng]` row reached the map.
- `src/lib/placeSearch.ts` + `src/lib/geocoding.ts` — route place search. `placeSearch` is the
  pure, network-free layer: `resolvePlaceInput(raw)` returns an instant pasted coordinate
  (`-6.8915, 107.6107`, space-separated or in parentheses, range-checked), a Google Maps URL
  match (`!3d!4d` pin first, then `/@lat,lng`, then `?q`/`?ll`/`?destination`), a friendly
  notice for short `maps.app.goo.gl` / `goo.gl/maps` links (no coordinates inside, CORS-blocked),
  or a text query; `/maps/place/<name>/` becomes `"<name> (Google Maps)"`. It also expands the
  Indonesian abbreviations people type (`Jl.`/`Jln.` → Jalan, `Komp.` → Komplek, `Gg.` → Gang,
  `Gn.` → Gunung, `Kec.` → Kecamatan, `Kab.` → Kabupaten, `RSU`/`RSUD` → Rumah Sakit) and owns
  `haversineMeters` + `formatDistanceMeters` (`2,4 km`). `geocoding.ts` does the network part:
  Photon first with `bbox=95.0,-11.0,141.0,6.0` and `lat`/`lon` bias, 6 s timeout, then
  Nominatim (`countrycodes=id`, `accept-language=id`, `viewbox` around the map centre);
  results are de-duplicated, ranked by name relevance then distance, capped at 5 and carry a
  distance label. Short links are followed server-side: `resolveShortMapLink(rawUrl, signal)`
  calls `https://allmova.vercel.app/api/resolve-map-link?url=…` (6 s timeout, abortable) and
  returns a ready `CoordinateMatch` (badge **Koordinat / Link Maps**, label from the payload or
  `"Lokasi Google Maps"`), or `{ ok: false, reason: 'unavailable' | 'aborted' }` — it never
  throws, so an offline device just sees the friendly fallback message. `RouteSearchBar`
  debounces 300 ms with an `AbortController`, shows the instant paste card (badge
  **Koordinat / Link Maps**) with its distance from the map centre above the results, shows
  "Membaca link Google Maps..." while a short link resolves, offers a Paste/X button, and
  renders the dropdown in a `createPortal` (`z-[9998]`) so map controls and `BottomNav` cannot
  cover it.
- `src/lib/gpx.ts` — import/export of GPX. `parseGpx` is a DOM-free tolerant scanner (not
  `DOMParser`, so it also runs in the Node tests): it accepts any namespace prefix and reads
  `<trkpt>`, `<rtept>` and `<wpt>` (self-closing points included), then normalises through
  `normalizeRouteCoordinates` so the output is `[lng, lat, ele]` and out-of-range points are
  dropped. Empty text, a missing `<gpx>` root, zero points and fewer than two valid points
  each raise a distinct Indonesian message. `readGpxFile` adds the 25 MB guard and decides
  validity from the `.gpx` extension **or** the `<gpx>` tag, because Android reports GPX files
  as `application/octet-stream`; the picker's `accept` therefore lists `.gpx,.xml,…` plus
  `*/*` and the overlay clears `input.value` before reading so the same file can be picked
  again. `buildGpx` writes GPX 1.1 (`trkpt` + `ele` + `<allmova:*>` extensions) and
  `gpxFileName` slugs the title.
- `src/lib/exportGpx.ts` — native exports never rely on `<a download>` (the WebView blocks
  blob downloads): the file is written to `Directory.Cache`, then `saveFileToDownloads`
  (native bridge → `AllmovaTrackingPlugin.saveFileToDownloads`, MediaStore `Downloads` with
  `RELATIVE_PATH Download/ALLMOVA` on API 29+, legacy public dir + media scan below that)
  publishes it. `exportGpxFile` resolves `{ location: 'downloads' | 'share' | 'browser' }`
  and falls back to the share sheet when the bridge is unavailable; `gpxExportMessage` turns
  that into the toast, and `shareGpxFile` is the explicit Strava/WhatsApp share action.
  Web keeps `Blob` + `<a download>`.
- `src/lib/curatedRoutes.ts` + `src/hooks/useCuratedRoutes.ts` — the `Rekomendasi` sub-tab
  reads `curated_routes` (`is_active = true`, `created_at desc`, sport chips + name/city
  search). `toCuratedRoute` runs the raw value through `normalizeRouteCoordinates` (hex WKB
  falls back to `parseActivityGeometry`), derives a missing distance/difficulty, and drops
  rows without a polyline; `fetchCuratedRoutes` returns `{ routes, invalidCount }` so the list
  can warn "N rute disembunyikan…" instead of rendering a broken card. `miniRoutePolyline`
  centres a zero-span axis and degrades to a centred dash when every point is identical, so
  the SVG preview never becomes a vertical line or a NaN `points` attribute.
  `toCuratedGuideRoute` converts to the lat-first `GuideRoute` so "Ikuti Rute" reuses the
  Follow Route engine; "Simpan" copies the row into `activities` via `savePlannedRoute`
  with `curated_route_id` in the GeoJSON properties for duplicate detection. Migration:
  `supabase/migrations/20261126010000_curated_routes.sql` (public read of active rows,
  no client writes). The Routes tab's segmented control lives in `RouteBuilderOverlay`
  (`RoutesSubTab`), and AppShell gates map taps to the `Rute Saya` sub-tab.
  `CuratedRouteList` validates the coordinates on every follow/save (toast "Koordinat rute
  tidak valid") and wraps the cards in an error boundary.
- `src/lib/gpsFilter.ts` — the recording pipeline: a single 100 m accuracy gate (a 50–85 m
  jacket-pocket fix is recorded; cell/Wi-Fi positions above 100 m are refused — the same limit
  as `AllmovaTrackingService`), spike rejection at 90 km/h cycling / 35 run / 20 walk-hike
  (implied speed over a 1 s floor plus an absolute jump cap inside 2 s) applied **only when
  `dt <= 15 s`**. A longer gap is a lost
  signal, not a teleport: the first valid fix afterwards is accepted untouched as the new
  reference, so a tunnel or a pocket cannot lock the rest of the track. There is no lateral
  gate, no drift gate and no predictor-corrector, so consecutive fixes are never blocked.
  `push(fix, { backfill: true })` is the native-buffer replay path: a historical fix older
  than the newest accepted one is inserted at its chronological position (duplicates with the
  same timestamp are still `stale`) instead of being rejected, so a live fix that arrives
  before the buffer can never erase the screen-off stretch. A **cold-start anchor validation** keeps a
  cached first fix out of the track: a fix that jumps > 150 m from the only point recorded so far at
  > 120 km/h (or above the sport's spike limit) is held instead of locked, and once the next fix agrees
  with it the stale point #1 is dropped and the held fix becomes the real start, so the jump never
  reaches the distance or the average speed. `dropColdStartOutlier` repeats the check in
  `cleanupRecordedPolyline` as a save-time safety net. `trackGapWarning` flags a
  multi-minute recording with ≤ 3 points or a > 1.5 km jump between consecutive points.
  A light accuracy-weighted EMA (`smoothingAlpha` 0.25 → 0.95) follows corners and smooths a
  pocket fix harder than a clean one. Altitudes go through a 5-fix average and
  `smoothedElevationGain` sums only steps beyond a 2.5 m deadband, so a flat road adds no
  climb. The rejected accuracy fix never becomes the speed reference, otherwise one cell fix
  would read as a 700 km/h jump. When `coords.speed` is `null` **or 0** the speed is measured
  from net displacement (min of a 1 s and a 3 s window) — Android reports 0 both for "standing"
  and "no Doppler", and this is what lets auto-pause notice a restart.
  `GpsFilterResult.instantSpeedKmh` is the unsmoothed value the state machine consumes;
  `speedKmh` is the smoothed one for the HUD.
  `cleanupRecordedPolyline` collapses a stationary tail (45 s inside a 12 m cluster whose
  implied tail speed stays under 3 km/h, so a slow hike is not truncated) and runs an RDP pass
  at 1.5 m **plus a 4 s time-density floor** when *Selesai & Simpan* is pressed. The floor is
  what keeps the HUD speed alive: a purely geometric RDP deletes every fix on a straight road,
  and two vertices ten minutes apart mean one constant speed for the whole clip; corners
  deviate far more and are always kept. `createAutoPauseTracker` is the pure state machine: below 2.5 km/h (bike) or 1.5
  (run/walk/hike) for 5 s → `paused`, resume needs +1 km/h of hysteresis.
- `src/lib/recordingClock.ts` — the wall-clock duration model (`recordingStartedAt`,
  `totalPausedMs`, open pause window). `active = now - startedAt - pausedMs`, so a frozen
  `setInterval` can no longer freeze the timer while distance keeps growing (that produced a
  ~400 km/h average). `restoreFrom` rebuilds a session from `startedAt` + `activeMs`, and a
  backwards clock step can never yield a negative duration.
- `src/hooks/useActivityRecorder.ts` owns the `auto-paused` phase: the clock is paused and the
  watcher, the foreground service and the wake lock keep running so the next fix can resume
  the session by itself. Fixes that arrive while idle (preview) or manually paused never
  enter the filter; auto-paused fixes always do. `start()` records the exact Start tap in
  `recordingStartTimeRef`, empties the native buffer and rebuilds the filter before the session
  accepts samples, and `handleSample()` refuses every fix (live **or** buffer) that is older than
  that timestamp minus a 3 s jitter tolerance (`isFixBeforeSessionStart`), so the last known
  location of the previous ride can never become point #1. `visibilitychange`/`focus`/`online` recompute
  the duration from the wall clock and drain the native buffer. `src/lib/recorderSettings.ts`
  stores the toggle (`allmova_auto_pause`, default on); disabling it while auto-paused resumes
  immediately, otherwise nothing would notice the speed rising again. `finish()` no longer
  auto-snaps to Valhalla: `cleanupRecordedPolyline` is the final geometry, then
  `enrichRecordedTrack` only adds DEM elevations and timestamps, so the saved track stays on
  the GPS line (a flyover is not re-routed onto the street below). `finish()` drains the native
  buffer **before** `stopBackgroundService()`/`stopWatch()` and once more afterwards, so the
  last locked-screen fixes are never lost. `drainNativeBuffer()` replays through
  `replayNativeFixBatch` (`src/lib/nativeBufferReplay.ts`) and advances the cursor only past
  the fixes it actually processed — a batch that throws is retried instead of skipped. Buffer
  fixes are pushed with `{ backfill: true }`, judged by their own timestamps for auto-pause and
  always appended to `pointsRef`, even while auto-paused. When the APK has no native engine the
  live freshness gate (`MAX_FIX_AGE_MS`) no longer discards the background plugin's backlog
  after the screen wakes; those old fixes are backfilled too.
- `src/lib/valhalla.ts` — `snapRouteToRoad` (manual "Rapikan Rute" only) rejects a map match
  when its length ratio leaves 0.25–4 **or** when the snapped shape drifts from the recorded
  trace (`measureTrackDeviation`: mean > 20 m or max > 50 m, local equirectangular
  point-to-segment distance). `enrichRecordedTrack` adds elevations/timestamps without moving
  any point and is what Finish uses. Missing GPS altitudes stay `null` through the pipeline
  (`TrackCoordinate`), `/height` samples are validated (`readDemHeights` drops non-finite pairs
  and a truncated answer never repeats the last height), and every result carries
  `elevationSource` (`dem | gps | unavailable`) which is saved as `properties.elevation_source`.
  `fillMissingAltitudes` carries the nearest known value for storage only; `calculateElevationGain`
  skips `null` so one valid altitude yields 0 m instead of a sea-level cliff.
  `fetchRoute` is the planner.
- `src/lib/announcements.ts` + `src/context/AnnouncementsContext.tsx` +
  `src/components/NotificationBell.tsx` — admin broadcasts from `public.announcements`
  (`is_active`, `created_at desc`, limit 20). The mapper accepts the panel's aliases
  (`message`/`published_at`/`level`), drops inactive or empty rows, and a row without a title
  borrows the start of the body. Optional CTA columns (`action_type`, `action_url`,
  `action_label`) map to `Announcement.actionType` (`ota_check` | `url` | `tab`); an
  `action_url` alone becomes a `url` card, non-http(s) links and a `tab` without a valid target
  are dropped, and `kind: 'ota'` gets the neon accent. `AnnouncementsProvider` fetches once the
  account is authenticated (app open), then subscribes to
  `supabase.channel('announcements-realtime')` (`postgres_changes`, `event: '*'`) and folds
  INSERT/UPDATE/DELETE through `applyAnnouncementChange`, so the badge updates without opening
  the sheet; the subscription is removed on logout/unmount and the sheet still calls `refresh()`
  as a fallback for a dropped socket. `lastSeenAnnouncement` lives in per-account storage
  (`tracker3d_last_seen_announcement_v1`), is written when the sheet opens (not when it closes)
  and drives the red badge on both bells. The bell is rendered as `MapView`'s
  `topRightAccessory` and in the Activities header, so the two cannot disagree. A CTA closes the
  sheet and fires a window intent from `src/lib/appEvents.ts`: `ota_check` → `allmova:ota-check`
  (handled by `OtaUpdateManager`'s manual pass, which reuses the ready/failure banners), `url` →
  `openAnnouncementUrl` (Custom Tab on native, `window.open` on web), `tab` →
  `allmova:navigate-tab` (handled by `AppShell.changeTab`, so the Pro gate still applies).
  The panel is a `createPortal` to `document.body` at `z-[9999]`, anchored below the
  safe-area top inset with `max-h-[70vh]`; the Activities tab's `z-10` stacking context would
  otherwise clip a nested overlay under `BottomNav` (`z-20`).
  Migrations: `supabase/migrations/20261128010000_announcements.sql` (table, idempotent, public
  read of active rows, no client writes) and
  `20261217000000_announcements_actions_realtime.sql` (action columns, `kind` also accepts
  `'ota'`, table added to `supabase_realtime`).

- `src/lib/pushNotifications.ts` + `src/hooks/usePushNotifications.ts` +
  `supabase/functions/send-announcement-push/index.ts` — **Fase 2: FCM push** for announcements.
  `startPushNotifications({ userId, onAnnouncementPush })` is native-only (`Capacitor.isNativePlatform()`):
  before registering it asks the native `AllmovaNotifications.isFirebaseConfigured()` guard
  (`android/app/src/main/java/com/allmova/app/AllmovaNotificationsPlugin.java`), which returns
  `{ configured, reason }` where `reason` is `ready`, `missing_google_app_id` (no
  `google-services.json` at build time) or `firebase_not_initialized` (the resource exists but
  `FirebaseApp.getApps()` is empty, checked reflectively because the app module does not compile
  against firebase-common). `parseFirebaseStatus` only trusts an explicit boolean, so a malformed
  answer means "unknown" and FCM stays off. Registration then goes through
  `AllmovaNotifications.registerForPush()`, a native wrapper that invokes the PushNotifications
  plugin's `register` inside a `try/catch`: Capacitor runs plugin methods on a handler thread and
  rethrows any exception as an uncaught `RuntimeException`, so a bare `PushNotifications.register()`
  with `Default FirebaseApp is not initialized` force-closes the app and JavaScript `try/catch`
  cannot stop it. The token still arrives on the PushNotifications `registration` event. Older
  APKs without the guard plugin report `null` and also skip registration. It then creates
  the Android channel `allmova_general` (importance HIGH/4, lime light), requests permission,
  then registers. The `registration` listener upserts `public.user_push_tokens`
  (`onConflict: 'token'`, delete-then-insert fallback when the token still belongs to a previous
  account); `pushNotificationReceived` calls `AnnouncementsContext.refresh()` so the bell badge
  rises while the app is open; `pushNotificationActionPerformed` runs `parsePushActionData` and
  reuses the bell intents (`ota_check` → `requestOtaCheck()`, `url` → `openAnnouncementUrl`,
  `tab` → `requestTabNavigation`). Unsafe URLs and unknown action types are dropped.
  `releasePushToken()` runs inside `AuthContext.signOut()` **before** `auth.signOut()` because RLS
  would reject the delete afterwards. Migration
  `20261218000000_user_push_tokens.sql`: one row per device (`token` unique, `user_id` cascade) with
  select/insert/update/delete policies limited to `auth.uid() = user_id`.
  The Edge Function receives the `public.announcements` INSERT Database Webhook (it also accepts a
  direct row), normalises the admin-panel aliases, optionally checks
  `ANNOUNCEMENT_WEBHOOK_SECRET`, signs a JWT RS256 with the service account's PKCS#8 key through
  Web Crypto, exchanges it for an FCM v1 access token, reads every token with
  `SUPABASE_SERVICE_ROLE_KEY`, sends `notification.title/body` + `data { action_type, action_url }`
  and deletes tokens whose response is `UNREGISTERED`/404. `FIREBASE_SERVICE_ACCOUNT_JSON` is the
  only secret it needs (plus the Supabase ones injected automatically).
- `src/lib/workoutReminder.ts` + `src/components/WorkoutReminderSection.tsx` — **Fase 2: local
  workout reminders**, no server. Preferences (enabled, `HH:MM`, ISO weekdays 1=Mon…7=Sun) live in
  per-account localStorage (`tracker3d_workout_reminder_v1`). `buildReminderSchedule` emits one
  repeating weekly `@capacitor/local-notifications` alarm per selected day with stable ids
  `4311–4317`, `allowWhileIdle` and the ISO→`Date.getDay()` mapping (`Sunday 7 → 1`); `nextReminderAt`
  powers the "Berikutnya …" line and `buildTestReminder` schedules id `4309` in ~3 s for the
  **Tes Pengingat** button. `applyWorkoutReminder` cancels the old ids before scheduling and
  reports whether the Android notification permission was granted. The section sits in
  `AthleteProfileSheet` (the app's Pengaturan panel) above Zona Berbahaya.

- `src/hooks/useFlyoverPlayback.ts` — `requestAnimationFrame` driver. Map updates go through
  `onFrame` every frame; React state (HUD, scrubber) is throttled to ~16 Hz.
- `src/components/FlyoverMap.tsx` — imperative `applyFrame` handle; owns the map, marker,
  base line and progressive-reveal gradient. `captureFrame()` copies the WebGL buffer into a
  detached 2D canvas for the share poster.
- `src/lib/routeMilestones.ts` — **Adaptive Kilometer Milestone Pop-up**, shared by the live
  3D flyover and the MP4 export. `milestoneIntervalMeters` picks the spacing from the route
  length (`<1 km` none, `1–5 km` every 1 km, `5–20` every 2 km, `20–50` every 5 km, `>=50`
  every 10 km); `buildRouteMilestones(route)` walks the polyline and **linearly interpolates**
  each pin's `[lng, lat]`, `distanceMeters` and `progress` (0 → 1) inside the segment, and
  drops a pin that lands within `150 m` of the finish so the finish badge keeps its space.
  `buildMilestoneRoute` is the standalone cumulative-distance builder for tests;
  `ActivityDetail` passes its `FlyoverPath` straight in, so the live overlay and the exporter
  share one array and one set of coordinates. `milestonePopupFrame(elapsedMs)` is the 1.75 s
  spring (`0.25 s` pop-in `0.5 → 1.08 → 1.0`, `1.2 s` hold, `0.3 s` fade with a 16 px upward
  drift) and `milestonePopupAtProgress(milestones, progress, msPerProgress)` selects the pin
  the head just crossed; `msPerProgress` is the full-sweep duration, so playback speed and
  clip length scale the animation identically. `milestonePointInSafeArea` gates a projected
  point out of the header/HUD and the bottom stats card.
  `FlyoverMap` appends one HTML pill (`rgba(12,14,18,0.85)`, `1.5px #B9F51E` border, white
  bold label, pointer triangle) to its wrapper and re-projects the active pin with
  `map.project` on **every** `applyFrame`, so it sticks to the map while the 3D camera turns;
  the overlay freezes on pause and follows scrubbing/replay because it is derived from
  `progress`. `captureProgressFrame` returns the projected pins (`milestonePoints`) and
  `flyoverExporter.ts` paints the same pill onto the video canvas at the cover-scaled
  position (`720×1280` design space, HUD-safe), so Feed/Story exports match the preview.
  Tests: `npm run test:milestones`.
- `src/lib/climbDetection.ts` + `src/components/ClimbList.tsx` + `src/components/ClimbProBanner.tsx`
  — **Tahap 2: ClimbPro (cat 1–4 / HC)**. `detectClimbs(coordinates)` reuses
  `analyzeRouteGradient`'s 45 m samples (pure, DOM-free): an interval belongs to a climb body at
  `grade >= 2%` (`CLIMB_BODY_MIN_GRADE_PERCENT`), a flat/descending dip shorter than
  `CLIMB_MAX_GAP_METERS` (150 m) is folded back in so one hill is never split, and a run is kept
  only with `lengthM >= 350`, `avgGradePercent >= 3` and `elevationGainM >= 25`. Each
  `ClimbSegment` carries `index`/`id`, `startDistanceM`/`endDistanceM`/`lengthM`,
  `startElevationM`/`endElevationM`/`elevationGainM` (net, so `avgGrade × length / 100` holds),
  `avgGradePercent`, `maxGradePercent`, `score` (`lengthKm × avgGrade`) and a
  `category`/`tier`/`color` from `CLIMB_CATEGORY_META` (HC rose → Cat 3 lime → `Tanjakan` slate;
  thresholds in `CLIMB_CATEGORY_THRESHOLDS`, HC ≥ 100, Cat 1 ≥ 70, Cat 2 ≥ 45, Cat 3 ≥ 20,
  Cat 4 ≥ 10). `detectClimbsFromSamples` lets `RouteTerrainSheet` reuse the samples it already
  computed. `getLiveClimbState(climbs, alongMeters)` returns `active` (remaining distance,
  remaining elevation, 0–1 progress), `upcoming` within `CLIMB_UPCOMING_METERS` (500 m) or
  `none` (climbs must be ordered). Formatters `formatClimbKmRange` (`KM 4,2 – 6,1`),
  `formatClimbLength`, `formatClimbGain` (`+135 m`), `formatClimbGradient`
  (`7,1% • Maks 12%`), `formatClimbAvgGrade`, `formatClimbRemainingDistance` and
  `climbGradeColor` keep the list and the banner identical. `ClimbList` renders the
  **Daftar Tanjakan** (badge + KM range + length + gain + gradient) in `RouteTerrainSheet`
  (planned routes, with an empty note) and under the `ElevationChart` in `ActivityDetail`
  (hidden when the track is flat). `RecordOverlay` derives the climbs from the active
  `GuideRoute` (its `LatLng` now carries an optional elevation, see `guideRouteToLngLatEle`) and
  shows `ClimbProBanner` above the record controls while guiding: an `upcoming` one-liner or an
  `active` card with the category badge, a lime gradient progress bar and Sisa Jarak / Sisa
  Elevasi / Gradien Rata-rata. `status: 'none'` renders nothing, so the banner disappears on the
  descent. OTA-safe: JS/TS only. Tests: `npm run test:climb`.
- `src/lib/guideRoute.ts` + `src/lib/valhallaTurns.ts` + `src/lib/turnNotifications.ts`
  — **Fase A: Navigasi Turn-by-Turn & Notifikasi Smartwatch**. `RouteTurn`
  (`{ alongMeters, direction, instruction, streetName? }`, directions `left | slight-left | right |
  slight-right | uturn | straight | arrive`) and `deriveTurnsFromCoordinates(coordinates)` live in
  `guideRoute.ts`; the derivation is the fallback for imported GPX / curated routes: heading is
  measured over an 18 m window either side of every vertex, 25–45° = slight, 45–135° = sharp,
  >135° = uturn, and two candidates closer than `TURN_MIN_SPACING_METERS` (50 m) collapse into the
  sharper one. `guideRouteTurns(route)` prefers `route.turns` (Valhalla maneuvers) and otherwise
  caches the derivation per route object in a `WeakMap`. `computeGuideProgress` now also returns
  `nextTurn`, `nextTurnIndex` and `distanceToNextTurnMeters` (first turn with
  `alongMeters > along + 0.5`), which the hook and the HUD read.
  `valhallaTurns.ts` maps `trip.legs[].maneuvers` (`mapValhallaManeuverType`: Valhalla codes →
  the compact vocabulary, "continue straight"/arrival dropped) and flattens them with
  `begin_shape_index` plus chained per-leg shape lengths into one absolute `alongMeters` axis;
  `fetchRoute` (`valhalla.ts`), `planRoute` and `planRouteSegment` (`routePlannerEngine.ts`,
  `PlannedSegment.turns`) carry the result.
  `turnNotifications.ts` is the watch layer: channel `allmova_navigation_turns` (importance
  HIGH/4, so Android mirrors it to Wear OS / Garmin / Amazfit / Huawei / Mi Band), one fixed
  `TURN_NOTIFICATION_ID` (44001) so a new maneuver replaces the previous card, and the pure
  `advanceTurnNotifications` anti-spam machine: adaptive lead distances (`TURN_TRIGGER_METERS`,
  cycling 150 m/30 m, run/walk/hike 50 m/15 m), at most two alerts per turn (approach then
  execute, never repeated), off-route throttled by `TURN_OFF_ROUTE_COOLDOWN_MS` (60 s) while
  back-on-route always fires. Card text is watch-sized: `↱ 150m • Belok Kanan` +
  `Jl. Cibeureum • Sisa 6,4 km`, `⚠️ Keluar Jalur`, `✓ Kembali ke Rute`.
  `useGuideProgress(route, position, active, voiceEnabled, { activityType, smartwatchEnabled })`
  resets the tracker per session, primes the channel/permission, posts the card and calls
  `routeVoice.announceTurnCue` (the existing mute toggle still wins). `GuideHud` shows the
  next-turn pill plus a **Watch** toggle persisted in `allmova_smartwatch_turns` (default on, so
  `localStorage` remains the only storage). Every native call no-ops on the web. OTA-safe: JS/TS
  only. Tests: `node scripts/turn-navigation.test.mjs`.
- `android/.../NavigationEngine.java` + `AllmovaTrackingService` + `src/lib/nativeNavigation.ts` —
  **Fase B: native screen-off turn-by-turn, watch card & Indonesian TTS**. `NavigationEngine` is
  Android-free maths mirroring the web layer: projection onto the guide polyline
  (`alongMeters`/`remainingMeters`/`distanceToRouteMeters`), off-route hysteresis at
  `OFF_ROUTE_ENTER_METERS` 45 / `OFF_ROUTE_EXIT_METERS` 35, arrival at `ARRIVAL_RADIUS_METERS` 30,
  `OFF_ROUTE_COOLDOWN_MS` 60 s, and `stageFor` with `CYCLING_APPROACH/EXECUTE` 150/30 m and
  `ON_FOOT_APPROACH/EXECUTE` 50/15 m. `NavigationEngine.Session.onFix()` keeps `announcedStage`
  per turn index, so a maneuver fires at most twice (approach → execute); `cardText` renders the
  watch layout (`↱ 150m • Belok Kanan` over `Jl. Cibeureum • Sisa 6.4 km`, `⚠️ Keluar Jalur`,
  `✓ Kembali ke Rute`, `✓ Tiba di Tujuan`) and `spokenText` the Indonesian cue
  (`Dalam 150 meter, belok kanan ke …` / `Sekarang belok kanan …`). The service stores the route
  (`coordinates` `[lat, lng]`, `turns`, `activityType`, `notificationsEnabled`, `voiceEnabled`)
  from the plugin, keeps it in `pendingRouteJson` so a route chosen before Start survives, applies
  it in `onCreate`/`onStartCommand`, and runs `handleNavigation()` on every fix. Cards go to a
  **separate** channel `allmova_navigation_turns` at `IMPORTANCE_HIGH` (the tracking channel stays
  LOW) with the fixed `NAVIGATION_NOTIFICATION_ID` 1002, and `clearNavigation()` /
  `onDestroy()` cancels it. Voice uses the platform `TextToSpeech` (no new dependency),
  `new Locale("id", "ID")` with a fallback to the device locale,
  `AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`, `QUEUE_FLUSH`, and
  `stop()`/`shutdown()` in `onDestroy()`. Bridge: `AllmovaTrackingPlugin.hasNativeNavigation` /
  `setNavigationRoute` / `clearNavigationRoute` / `updateNavigationPrefs`, mirrored by
  `nativeTrackingService.ts` (`hasNativeNavigation()` caches the answer and treats a rejected
  call — an older APK — as `false`). `buildNativeNavigationPayload(route, options)` is the pure
  mapper (`[lat,lng]`, range-checked, turns rounded). `useGuideProgress` pushes the payload plus
  both toggles to the service and, when the native engine answers, silences its own
  `postTurnNotification`/`routeVoice` triggers so the screen-on case never buzzes or speaks twice
  — `GuideHud` still renders the JS progress. **New APK required.** Tests:
  `npm run test:native-nav`.
- `src/lib/hikeWaypoints.ts` + `src/lib/waypointMarker.ts` + `src/components/HikeWaypointSheet.tsx`
  + `src/components/WaypointList.tsx` + `src/components/WaypointOverlayCard.tsx` — **Tandai Pos**
  for Mode Hike. `HikeWaypoint` (`id`, `name`, `category` `pos|water|camp|summit|basecamp`, `lat`,
  `lng`, `elevation`, `distanceFromStart`, `elapsedSeconds`, `createdAt`) lives in
  `hikeWaypoints.ts` together with `WAYPOINT_CATEGORY_META` (label, accent, 24×24 stroke icon
  markup used by both the React `WaypointIcon` and the map pin), `nextWaypointName`
  (count of the same category + 1 → "Pos 1", "Pos 2"), `createHikeWaypoint`,
  `parseHikeWaypoints` (tolerant: JSON string/array, drops out-of-range or duplicate rows,
  `null`/`undefined` → `[]` so legacy rows keep working), `add`/`rename`/`remove`,
  `formatWaypointElevation` (`1.850 mdpl`), `formatWaypointElapsed` (`HH:MM:SS`),
  `formatWaypointDistance` (`1,2 km`), `waypointProgressOnRoute` (stored `distanceFromStart`,
  else nearest vertex) and the flyover overlay maths: `buildWaypointPins`,
  `shouldShowWaypointLabels` (labels dropped above 12 pins), `waypointOverlayFrame`
  (fade 220 ms → hold → fade 320 ms, 12 px drift) and `waypointOverlayAtProgress`
  (`WAYPOINT_OVERLAY_MS` 2.8 s window derived from `progress` alone, so a pin fires once per
  pass, a later pin replaces it and a reset to 0 shows nothing). `useActivityRecorder` exposes
  `waypoints`, `captureWaypointDraft()` (locks the last accepted fix, elevation, distance and
  active seconds at the moment "+ Tandai Pos" is tapped — the recording never pauses),
  `addWaypoint`, `renameWaypoint` and `deleteWaypoint`; the pins ride in the session draft
  (`SavedSession.waypoints`), the offline queue and the `activities.waypoints` column.
  `FlyoverMap` draws each pin as an HTML `maplibregl.Marker` (icon + name, no labels when dense)
  and `ActivityDetail` shows the highlight card while `playback.progress` is inside a pin's
  window. Rename/delete live in `WaypointList` (two-tap delete) and are persisted through
  `updateActivityWaypoints`, which falls back to the GeoJSON properties on a database without
  the column. Tests: `node scripts/hike-waypoints.test.mjs`.
- `src/lib/hudTimeline.ts` + `src/lib/hudVideoExporter.ts` + `src/components/HudVideoSheet.tsx` —
  **PRO HUD sticker video (Fase 1)**: a peta-less overlay clip for CapCut/VN/IG. `hudTimeline` is the
  DOM-free maths: `elapsedToProgress(stats, seconds, fallback)` binary-searches the cumulative
  `buildFlyoverTrackStats()` table (fallback duration when the track has no timestamps) and
  `clampHudTrimWindow(start, end, total, max = 30)` keeps `0 ≤ start < end ≤ total`, at least
  `min(3, total)` s and at most `HUD_MAX_TRIM_SECONDS` (30 s); `formatHudTrimRange` renders
  `01:10 – 01:40 (30 dtk)`. `hudVideoExporter` reuses the WebCodecs + `mp4-muxer` pipeline
  (`pickSupportedH264Codec`, `buildEncoderConfig`, chunked `StreamTarget`, `encodeQueueSize >= 3`
  backpressure, `fastStart`, `mergeStreamParts`) on a 720×1280 @ 30 fps canvas with a solid
  `#000000` (Blend → Screen) or `#00FF00` (Chroma Key) background — lime accents switch to white on
  green so they are not keyed out. `prepareHudScene(activity)` is computed once; `renderHudFrame`
  paints a **borderless** layout — no card, pill, panel or border behind any number:
  **Cockpit POV** (SLOPE top-left, ELEV GAIN top-right, a speed/pace arc gauge hugging the left
  edge and an elevation arc gauge on the right, a plain mini-map + JARAK/DURASI bottom-right,
  ALLMOVA watermark + `Pos` tag bottom-left, the middle 60–70 % empty) or **Minimalist Bottom**
  (top half empty, four metrics in one bottom band with the mini-map and watermark). The palette is
  white numbers + ALLMOVA lime labels/gauges/progress on `rgba(255,255,255,0.28)` tracks; on the
  green screen the accents fall back to white so chroma key cannot remove them. `src/lib/hudMetrics.ts`
  owns the DOM-free grade (`slopePercentAt`, least-squares over ±150 m), altitude and gauge-ratio
  maths, and the same `renderHudFrame` drives the `<canvas>` preview in `HudVideoSheet`, so preview
  and MP4 cannot drift. The sheet
  (`z-50`, `config → rendering → done/error`) saves through the chunked
  `Filesystem.writeFile/appendFile` → `saveMediaToGallery` → `Documents/ALLMOVA` → `Share.share`
  chain and ends with one CapCut/VN tip line per background. Entry point: the **Stiker Video HUD**
  item in `FlyoverQuickActions`, Pro-gated in `ActivityDetail` with
  `requirePro('Stiker Video HUD khusus Pro.')`. Tests: `npm run test:hudvideo`.
- `src/lib/hudVideoSource.ts` + Fase 2 of the same three files — **Tempel ke Video**: the sheet's
  mode switcher (`Tempel ke Video` / `Stiker HUD`) picks footage from the gallery
  (`<input type="file" accept="video/*">`, `event.target.value = ''`, one `URL.createObjectURL`
  revoked on replace/close) and paints the same borderless HUD on top with the source audio copied
  through. `hudVideoSource` is the lazy `mp4box` demuxer (`import('mp4box')`, so the sticker path
  never ships it): it feeds `ftyp`/`moov` in 4 MB chunks with `createFile(false)` (media data stays
  on disk), reads `getTrackSamplesInfo` (offset/size/cts/dts/duration/is_sync), extracts the
  `avcC`/`hvcC` config record plus the AAC AudioSpecificConfig (or Opus `dOps`) by writing the box
  into a `DataStream`, and rotates by the `tkhd` matrix. `readSamples` coalesces sample offsets into
  ≤3 MB `Blob.slice` windows, so a long clip never loads fully into memory.
  `selectVideoSamplesForWindow` starts decoding at the keyframe before the trim and keeps 0.25 s of
  look-ahead (B-frames); `selectAudioSamplesForWindow` rebases the kept AAC frames to 0 µs.
  `probeHudVideoFile` answers duration/display size through a hidden `<video>` element (rotation
  applied) and the `mvhd` creation date (capped parser run) for the auto-sync. `hudTimeline` adds the
  pure Fase 2 maths: `computeAutoSyncOffsetSeconds(videoTimestampMs, activityStartMs, duration)`
  (camera clock → activity second, `0` when outside/invalid), `resolveHudElapsedSeconds(videoSec,
  trimStartSec, gpsOffsetSec, duration)` (trim + GPS slider shift the telemetry) and
  `clampVideoTrimWindow` (same 3 s floor / 30 s cap on the footage timeline).
  `exportHudVideoOverSource` reuses the 720×1280 renderer through `drawHudLayer` (background-free
  HUD with a soft text shadow via `overlay: true`) on a `resolveHudVideoDimensions` canvas (max side
  1280, even dimensions, footage aspect kept): demux → `VideoDecoder` → canvas → `VideoEncoder` (30
  fps) and, when the source track is AAC/Opus, audio is passed through with `muxer.addAudioChunkRaw`
  + `decoderConfig` (no re-encode) with `fastStart.expectedAudioChunks`; a missing/unsupported audio
  codec degrades to a silent video and `audioIncluded: false`. Any container/codec the demuxer or
  `VideoDecoder` cannot handle falls back to `<video>` + per-frame `seeked` (30 fps, abortable), which
  is always silent. Every `VideoFrame`, `VideoDecoder`, `VideoEncoder` and object URL is released in
  `finally`. OTA-safe: JS/TS only (`mp4box` is bundled in a lazy chunk).

- `src/lib/hudHighlights.ts` + `src/lib/hudLayout.ts` — **Fase 3: Auto-Magic + HUD adaptif**.
  `detectHudHighlights(stats, options)` scores every candidate clip with a Multi-Signal
  Excitement Score: `sprint` (max + average speed + acceleration), `climb`
  (`elevationGainMeters` delta / distance), `waypoint` (crossing a "Tandai Pos" point) and
  `peak` (highest altitude, skipped when the route is flat). A window whose `speedKmh < 3`
  share is high is multiplied down (`1 - 1.6 × stoppedShare`), so a red light can never be the
  best moment. Windows are 15–20 s (`HUD_HIGHLIGHT_TARGET_SECONDS` 18) and always run through
  `clampHudTrimWindow`, so the 30 s cap holds; `windowBounds` restricts the search to the
  footage range of Mode 1. The scan is capped at `MAX_SCAN_WINDOWS` (1200) and then refined at
  1 s around the strongest seeds, so dragging the GPS slider on a 3 h ride stays cheap. It
  returns `best` plus up to 3 non-overlapping quick picks (`{ id, type, label, reason,
  startSec, endSec, score }`, labels like `Sprint 36,4 km/j`, `Tanjakan +9%`, `Lewat Pos 2`).
  `hudLayout.ts` owns the adaptive geometry (`detectHudAspect` portrait/landscape/square,
  `hudLayoutFor` → `u`, `fontScale`, `margin`, `gaugeRadius`, `gaugeCenterY`, `progressY`), the
  local-luminance auto-contrast (`hudZoneLuminance`, `resolveHudContrastZones`,
  `hudContrastShadow`, threshold 0.62, never applied on the green-screen background) and
  `recommendHudPreset` (cycling/hike → `cockpit`, run/walking → `minimal`). `hudVideoExporter`
  draws in real canvas pixels from the layout (`withHudZone` adds the sharp halo per corner),
  and `HudVideoSheet` adds the **✨ Auto-Magic** button + chips above the Trim sliders plus a
  pill; the manual trim / GPS-sync / preset controls stay untouched and clear the pill when
  moved. Tests: `npm run test:highlights`.
- `src/lib/yearSummary.ts` + `src/lib/yearVideoPlan.ts` + `src/lib/yearVideoExporter.ts` +
  `src/components/YearInSportSheet.tsx` + `src/components/YearInSportVideoSheet.tsx`
  — **Rekap / Year in Sport, 4 periode**. `RecapPeriod` (`{ kind: 'year'; year }` |
  `{ kind: 'half'; half: 1|2 }` | `{ kind: 'quarter'; quarter: 1|2|3|4 }` |
  `{ kind: 'month'; month: 1–12 }`) is the one window type, and every reader still accepts a
  bare `year: number` through `normalizeRecapPeriod` (full year), so old callers and saved rows
  keep working. `filterActivitiesByPeriod` drops planned routes and activities outside the
  window, `getAvailableSubPeriods(activities, year, kind)` lists the sub-periods that hold at
  least one activity (H1/H2, Q1–Q4, JAN–DES), `formatPeriodLabel(period, 'full' | 'compact')`
  renders `2026` / `H1 2026` / `Q4 2026` / `DES 2026` (compact `DES 26`), and
  `formatSubPeriodLabel` / `makeRecapPeriod` / `defaultSubPeriod` feed the pills.
  `computeYearSummary(activities, period)` returns the same `YearSummary` plus `period` and
  `periodLabel`, and `monthlyBars` only covers the window's months (one bar for a month). The
  sheet shows the year as a static badge when only one year exists and as a pill row when there
  are several, then a `Full Year | Half Year | Quarter | Bulanan` segmented control and a
  horizontal sub-period row (hidden for Full Year, disabled/dimmed when empty, newest
  sub-period selected automatically on a mode/year switch); Share Card and Video Rekap stay in
  the header top-right and carry the active period. `YearInSportVideoSheet` takes
  `initialPeriod` (and still accepts `year`), has its own compact period picker, and resets the
  preview when it changes. Tests: `npm run test:yearsummary`, `npm run test:yearvideo`.

- `src/lib/yearVideoPlan.ts` — **Video Rekap Tahunan (Year in Sport video)**. Pure/DOM-free:
  `buildYearVideoPlan(activities, period)` keys `periodLabel` / `compactPeriodLabel` into the
  plan, keeps only recorded activities of the window with ≥ 2 coordinates, sorts them
  chronologically, downsamples each polyline to
  `YEAR_VIDEO_MAX_ROUTE_POINTS` (140) and normalises every route into the relative box `[-1, 1]`
  (centred on the route's midpoint, aspect preserved by one shared scale factor) so grid cells and
  the stacked editorial canvas both stay tidy; it also exposes `longestRouteId`/`longestRouteIndex`,
  the automatic `milestones` (`longest` → `climb` → `big` → `first`, one per route, label
  `30 AGU, 30,0 KM`), per-index `cumulative` counters and the animation helpers
  `yearVideoRouteAtProgress`, `interpolateYearVideoCumulative`, `selectYearVideoGridRoutes`,
  `editorialPerspective` and `buildEditorialFrames` (the virtual `z` of every route: far
  `z > 1` faint/small at the back of the web, active `z ≈ 1` sharp, passed `z < 1` zooming
  past the camera, and the finale settle where the whole stack is pulled back and tilted).
  `computeEditorialDurationSec(routeCount)` owns the editorial clip length
  (`clamp(round((count × 0.85 + 4) × 10) / 10, 12, 60)`, the last 4 s reserved for the finale)
  and `mapJourneyProgress(linearProgress, routeCount, milestoneIndices)` is the cinematic
  time-remap: it inverts a speed profile that peaks at `EDITORIAL_MILESTONE_SLOWMO` (2.2×)
  around every milestone route and eases out at the end, so the `0 → routeCount - 1` cursor is
  always non-decreasing; `editorialSlotCursor` stretches it back over full route slots.
  `yearVideoExporter.ts` renders 720×1280 @ 30 fps through
  `renderYearVideoFrame(ctx, width, height, progress, config)` (the sheet preview and
  `exportYearVideoMp4` call the same function, so they cannot drift): template **Route Grid**
  (12 s — liquid period-label fill via `ctx.clip()` over a wave path, running total KM, top/bottom bands of
  the rider's own mini-routes with the longest in a second accent, then the activity/hour/elevation
  stats and a clean finale) and **Editorial Journey** (12–60 s via `resolveYearVideoDuration`
  — chronological routes driving a 3D Z-depth ink web with **no extra line**: `editorialRouteReveal`
  inks the route under the cursor from its first point to its last (`0 → 100 %`) while upcoming
  routes wait small/faint behind (the same GPS polyline as a thin guide that dissolves as the ink
  fills it in), the active one stays sharp with a soft glow and a solid ink head dot (black on
  Cream, white on Dark) that rides the growing tip, and finished ones are blown up + blurred past
  the camera; route `i` completes exactly when `i + 1` starts, so the hand-off never leaves an
  empty frame; the header is the monospace period label (`2026`, `H1 2026`, `Q4 2026`,
  `DES 2026`) plus the running month — for a monthly window `formatEditorialRunningDate` turns
  that corner into a running date (`03 DES` → `27 DES`, interpolated between the first and last
  ride) — or the longest ride `22 NOV, 20,4 KM` in the finale, over a left-aligned hero KM +
  `km` unit and three monospace stat columns, closing on a zoom-out that relights the longest
  route). The Route Grid giant headline is the period label (`DES 26` in compact form for a
  month) and `drawLiquidYear` auto-shrinks the font until it fits the frame. Route Grid
  backgrounds are gallery video
  (`mp4box` demux → `VideoDecoder` → cover-fit canvas, AAC/Opus passed through with
  `addAudioChunkRaw`, `<video>`+seek silent fallback), gallery photo, or the dark ALLMOVA gradient;
  accents Lime/Sunset/White; editorial themes Cream/Dark. The sheet (`fixed z-[95]`, stages
  `config → rendering → done/error`) has the 9:16 play/pause + scrub preview, template/accent/theme/
  background pickers, a real-time export bar and the same chunked
  `Filesystem.writeFile/appendFile` → `saveMediaToGallery` → `Documents/ALLMOVA` → `Share.share`
  chain as `HudVideoSheet`. Entry point: the **🎬 Buat Video Rekap** (PRO badge) button in
  `YearInSportSheet` next to Simpan/Bagikan. OTA-safe: JS/TS only, no `android/`,
  `capacitor.config.ts` or dependency change. Tests: `npm run test:yearvideo`.

- `src/lib/beaconService.ts` + `src/hooks/useBeacon.ts` + `src/components/BeaconPanel.tsx`
  — **ALLMOVA Beacon (Live Location Sharing)**, free for every tier on the Record screen.
  `createBeaconToken` (16–20 URL-safe alphanumerics, rejection sampling), `downsampleLatLngPoints`
  (≤150 `[lat, lng]`, first/last kept, invalid fixes dropped) and `buildBeaconShareUrl`
  (`${import.meta.env.VITE_BEACON_BASE_URL || 'https://allmova.vercel.app/beacon'}?t=<token>`,
  with a `NEXT_PUBLIC_BEACON_BASE_URL` fallback for the Next build) are pure. The
  `startBeaconSession` / `updateBeaconSession` / `finishBeaconSession` writes target
  `public.live_beacons` (`supabase/migrations/20261228010000_live_beacons.sql`). Position writes
  never throw and retry with the whole accumulated `track_points` (auto catch-up), but the initial
  INSERT does not: it reads the account from `supabase.auth.getUser()` (so `user_id` always equals
  `auth.uid()`, which RLS requires), writes exactly the table's columns plus the position known at
  Start, and returns `{ error }` on failure. `useBeacon.start()` only publishes the LIVE session
  once that row exists — a failed start stays off and shows the real message in `BeaconPanel`.
  `useBeacon` is mounted in `AppShell` so a share
  survives a tab switch; it attaches the throttled 18 s writes to the GPS callback
  (`livePosition`), mirrors Pause/Resume into `status`, includes `planned_route` when a guide
  route is followed, and calls `finishBeaconSession` on Finish/save. `BeaconPanel` shows the
  LIVE/DIJEDA dot plus WhatsApp (`wa.me/?text=`) and Salin Link. Tests:
  `node scripts/beacon.test.mjs`.
- `src/lib/heatmapCache.ts` — splits every track into ~11 m `segmentKey` buckets and sums how
  often each one was ridden into a `weight` property.
- `src/lib/heatmapRenderer.ts` — paint for the three heatmap layers: charcoal `casing`
  (+8 px, blur 4), a soft `glow`, and the neon `core` (blur 1). Colour is a `step` on
  `weight`: cyan `#00E5FF` under 2, orange `#FF6D00` 2–4, laser red `#FF1744` from 5.
- `src/lib/mapStyle.ts` — the base map. `BaseMapStyle = 'outdoor' | 'satellite'`.
  `initialMapStyle(provider, base = 'outdoor')` returns the synchronous style (OpenFreeMap
  Liberty for the Open Data stack, MapTiler `outdoor-v2` / `hybrid` with a key, `FALLBACK_STYLE`
  without one); `resolveMapStyle(provider, base)` is the async variant the maps call on a layer
  switch. The Open Data satellite base is **Esri World Imagery**
  (`server.arcgisonline.com/.../World_Imagery/MapServer/tile/{z}/{y}/{x}`, 256 px, `maxzoom` 18,
  © Esri, Maxar, Earthstar Geographics) with only the Liberty `line`/`symbol` layers stacked
  transparently on top (`satellite-background` + `satellite-imagery` raster layers); the hybrid
  is fetched once, cached, and falls back to `FALLBACK_STYLE` when offline. The UI label is
  **Gaya Satelit** (the `Layers` floating button toggles it in `MapView`, i.e. Routes and Record);
  `ActivityDetail` (Activities) has the same button and gates satellite behind Pro.
  `FlyoverMap` exposes `setMapStyle` so the flyover and the MP4 export follow the choice. The
  choice is component state, not persisted (no `localStorage` key).
- `src/components/FlyoverQuickActions.tsx` — the ActivityDetail/3D Flyover action cluster. One
  circular **More actions** FAB replaces the old `Simpan Peta Offline Rute Ini` and
  `Export MP4 (Beta)` pills; tapping it opens a dark-glass popover (right-aligned, `z-50` above
  the Ringkasan card) with **Export Video (MP4)** and **Simpan Peta Offline**, and it closes on
  select, re-tap, outside `pointerdown` or Escape. The circular row (FAB, `Layer`, `Rapikan`,
  `Ikuti Rute`) is horizontal at `top: safe-area + 9.25rem`, so it can never reach the summary
  card; that card's scroll area is capped with
  `min(46vh, calc(100dvh - safeTop - safeBottom - 24rem))` to keep an 8 px gap on every phone
  height. The FAB shows a spinner plus a compact `Mengunduh peta N%` / `Merender video…` chip
  (chip hidden below 360 px) fed by `OfflineMapSheet.onDownloadStateChange` and
  `FlyoverExportSheet.onRenderingChange`; the popover marks the corridor **Tersimpan** by
  matching `loadOfflineRegions()`.
- `src/lib/mapStyleSanitizer.ts` — neutralises the basemap for cycling/run/walking;
  `sportMode: 'hike'` additionally paints path/footway/track/steps amber (`#D97706`,
  dashed, 2.6 px), keeps peak/camp/spring labels, and turns up hillshade/contours.
  `isSatellite: true` draws roads as thin translucent traces (`rgba(255,255,255,0.28)` core,
  `rgba(13,17,18,0.35)` casing, width ×0.45), skips road fills so the imagery stays visible and
  never applies the Hike treatment.
  Originals are snapshotted per map so switching sport restores the neutral style (a property
  the style never defined is reset with `null`);
  `resetCleanAllmovaMapStyleSnapshots` clears them after `setStyle`.
- `src/lib/tileMath.ts` + `src/lib/offlineMaps.ts` + `src/lib/offlineMapStorage.ts` +
  `src/lib/offlineAccess.ts` + `src/hooks/useOfflineMaps.ts` + `src/components/OfflineMapSheet.tsx`
  — PRO-only Offline Maps. `tileMath` turns a map bbox (z8–15) or a route polyline with a
  ±1.5 km buffer into a de-duplicated tile list (cap 3,000, terrain only to z12) and estimates
  the download size. `offlineMaps` resolves the live style's vector/raster sources, TileJSON,
  glyph ranges, sprite and optional DEM, then downloads them through a 5-wide pool with 2
  retries and an `AbortSignal`; `registerOfflineMapProtocol` + `offlineRequestTransform` route
  `Tile`/`Glyph`/`Sprite*`/`Source`/`Style` requests through `allmova://`, serving stored bytes
  first and falling back to the network. `offlineMapStorage` writes to `Directory.Data`
  (`offline-maps/{regionId}/...` + `regions.json`) and falls back to IndexedDB on web/old APKs.
  The sheet is a `createPortal` at `z-[9999]`; the map chip stays visible for FREE with a PRO
  badge and the download action opens the paywall. Entry points: map chip, guide-route chip,
  and the `ActivityDetail` action menu ("Simpan Peta Offline"). Tests: `npm run test:offline`.
- `src/lib/shareCard.ts` — HTML5 Canvas renderer for the share images. `SHARE_SIZES` holds the
  `feed` (1080×1350) and `story` (1080×1920) presets that drive both preview and export, and
  two modes: `poster` (3D map frame + vignettes, stats, elevation chart) and `sticker`
  (transparent, or a gallery photo). Stickers take a `stickerLayout` preset — `compact`
  (lockup + 1×3 metrics), `grid` (lockup + 2×3 metrics), `vertical-route` and
  `vertical-clean` (centred lockup over six stacked metrics; the route variant draws the GPS
  line as a lime accent between the third and fourth metric) — plus an optional `photo`
  (`zoom` 1–3, `offsetX/offsetY` as canvas fractions, so the DOM preview and the export share
  one set of numbers) and a `statsPosition` of `top`/`center`/`bottom`.
  `WATERMARK_WIDTH_RATIO` (18% of canvas width) drives the slim bottom-right ALLMOVA lockup
  that every tier gets — bottom-anchored text must stay above it. The MP4 exporter reuses
  `watermarkMetrics()` so the video mark matches the poster.
- `src/lib/sharePoster.ts` — offscreen MapLibre instance rendered at the export size
  (`1080×1350` feed / `1080×1920` story, `pixelRatio: 1`, `preserveDrawingBuffer`, then
  `map.resize()`) with pitch 50, route-aligned bearing, `applyCleanAllmovaMapStyle`, a
  charcoal sky/fog and terrain + hillshade. The style comes from `initialMapStyle(provider)`
  before the map exists (the poster renders the Outdoor base, as it did before the Satelit HD
  rework); `copyCanvas` still verifies the frame is readable. The track is
  validated through
  `normalizeRouteCoordinates`, `posterBounds` pads a sub-250 m route, and `fitBounds`
  (`maxZoom` 16, `duration: 0`, `animate: false`) locks the camera before a clamped
  projection pass fits the poster band. Capture waits for `idle` (2.5 s fallback) and draws
  the start/finish pins onto the frame. Returns `null` on tainted tiles so the poster falls
  back to the flat charcoal route.
- `src/lib/shareImage.ts` — writes the PNG to `Directory.Cache`, then hands it to the native
  `saveMediaToGallery` bridge for `Pictures/ALLMOVA`; falls back to Documents, the share
  sheet, or `navigator.share`/download on the web.
- `src/components/ShareActivitySheet.tsx` — size picker, mode tabs, checkerboard preview
  (the photo is layered in the DOM, only the readability gradient is baked into the canvas),
  pan/pinch gestures and the share/save actions.
- `src/lib/riderProfile.ts` — `powerZonePercents` (six lower bounds as % of FTP) feed both
  `computePowerZoneRanges` and the zone histogram, so a custom Z1–Z6 split stays consistent.
- `src/lib/accountDeletion.ts` + `supabase/migrations/20261125010000_delete_own_account.sql` —
  UU PDP self-delete. `delete_own_account()` is `SECURITY DEFINER` and removes the caller's
  `activities`, `saved_routes` (when the table exists) and `profiles`, then the `auth.users`
  row. `AuthContext.deleteAccount()` wipes every per-account localStorage key, signs out
  gracefully (the account is already gone server-side) and leaves a one-shot notice that
  `AuthScreen` consumes on mount.
- `src/components/PrivacyPolicyLink.tsx` — `https://allmova.vercel.app/privacy`; `Browser.open`
  on native, a plain `target="_blank"` anchor on web.
- `src/lib/subscriptionAndDeviceGuard.ts` — device UUID (`allmova_device_id`), trusted clock
  (`allmova_last_server_ms` = newest `server_now`, so a rolled-back phone clock cannot extend
  a trial), cached `active_device_id`, per-account plan snapshot, and the two RPC wrappers.
  Every network call resolves to `null` instead of throwing: offline recording always wins.
- Plan columns are read flexibly in `src/lib/subscription.ts`: `PROFILE_COLUMNS = '*'`,
  tier from `plan_tier ?? tier ?? subscription_tier` (`pro | lifetime | owner | premium` all
  unlock Pro) and expiry from `pro_expires_at ?? plan_expires_at ?? subscription_expires_at ??
  expires_at ?? pro_until`. `is_owner` is lifetime Pro with no expiry. The RPC result is
  merged, never substituted: a Pro signal from the row or from the RPC is kept, so a stale
  `tier = 'free'` cannot erase an admin activation written to `plan_tier`.
  `supabase/migrations/20261127010000_profile_plan_aliases.sql` makes the two RPCs read the
  same aliases server-side.
- `src/lib/planState.ts` is the single plan resolver: `mergePlanSignal` / `pickPlanSignal` /
  `resolvePlanProfile` / `describePlan`. The row and the RPC are always merged (never one
  instead of the other), a server `pro` verdict is final because the server already ran the
  expiry check (`serverVerifiedAt`), and `downgraded: true` beats the leftover `plan_tier`
  value. The expiry follows the verdict and is never erased by a `null`: only two `null`s mean
  lifetime, and the verdict's date is preferred instead of the later of the two, so an admin
  shortening the plan lands immediately. `pickPlanSignal` lets a cached verdict speak only when
  the row could not be read. `isTrial` is true only for a dated Pro account whose
  `subscription_source` is `trial` (lower-cased by `readProfileSubscriptionSource`), so paid
  and `manual_admin` plans show `AKUN PRO`; the date and days left still show for both. Every
  consumer reads `isPro`/`isTrial`/`tier` from `useAuth()` —
  `AthleteProfileSheet` must not recompute the plan, or the badge and the nav lock disagree.
  `refreshProfile()` always refetches `profiles` + the RPC (no ref/cache short-circuit), merges
  the verdict onto the last server row (`serverProfileRef`) and resolves with
  `{ ok, error }` so the sheet can show its toast.
- Timestamps are normalised by `parseTimestamp`/`toIsoTimestamp` in `src/lib/subscription.ts`
  before any date maths: PostgREST returns `2026-12-09 23:32:40.194014+00` (space separator,
  six fractional digits, `+00`), which is outside ISO-8601 and only parses on V8's legacy
  parser. `getTrustedCurrentTimeMs()` is anchored to the newest `server_now` (projected with
  device elapsed time, capped at a day), so a phone with a wrong date cannot expire an active
  plan and a rolled-back clock cannot extend a trial.
- Client writes to `profiles` go through an allowlist (`display_name`, `rider_profile`,
  `personal_goals`) in `AuthContext`; `tier`/`plan_tier`/`is_owner`/expiry columns are never
  sent, because a stale client would reset an admin activation back to Free.
- `AuthContext` calls `sync_subscription_and_device` on launch, on foreground
  (`visibilitychange`, `focus`, `online` and Capacitor `appStateChange`) and from the
  athlete profile; an expired trial downgrades to `free` locally even offline.
  `claim_active_device` only runs on a *real* sign-in — Supabase also emits `SIGNED_IN` when
  it restores a stored session, and claiming there would overwrite the device that logged in
  later and defeat last-login-wins. Realtime `postgres_changes` + sync results feed
  `handleForeignDevice`, which signs out with `scope: 'local'` only when the server returns a
  non-empty id that differs from this device (never offline, never during a claim, 12 s grace).
  `AthleteProfileSheet` calls `refreshProfile()` on open and shows `OWNER` / `AKUN PRO`
  (with the expiry date and days left) instead of the upgrade button.
- `TrialExpiredModal` / `SessionKickedModal` are mounted by `AccountGuardModals` above the auth
  gate. The trial flag `allmova_trial_expired_notified_${userId}` is written when the modal is
  shown, not when it is dismissed.
- `src/lib/googleAuth.ts` — Google SSO bridge. Native (`Capacitor.isNativePlatform()`):
  `signInWithOAuth({ provider: 'google', options: { redirectTo: 'com.allmova.app://login-callback',
  skipBrowserRedirect: true } })` then `Browser.open({ url: data.url })`; web: the same call with
  `redirectTo: window.location.origin`. `AuthProvider` owns the root `App.addListener('appUrlOpen')`
  listener, closes the Custom Tab, then finishes the login from `?code=` (PKCE →
  `exchangeCodeForSession`) or `#access_token`/`#refresh_token` (implicit → `setSession`). The
  resulting `SIGNED_IN` reuses the normal device-claim and trial path. `browserFinished` clears the
  spinner and, after a 1.5 s grace, reports a cancellation. The deep link lives in
  `AndroidManifest.xml` as a VIEW/BROWSABLE intent-filter (`scheme=com.allmova.app`,
  `host=login-callback`); the Supabase dashboard must allowlist the same URL and Google needs
  `<SUPABASE_URL>/auth/v1/callback` as its redirect URI.

## Native Android & OTA

- Firebase push setup — `@capacitor/push-notifications` and `@capacitor/local-notifications`
  (major 6, matching `@capacitor/core` 6.x) are registered by `npx cap sync android` in
  `capacitor.build.gradle` / `capacitor.settings.gradle`. FCM needs
  `android/app/google-services.json` from the Firebase console (Project settings → Your apps →
  Android `com.allmova.app` → download). The file is gitignored: drop it in for a local build, or
  set the GitHub Actions repository secret `GOOGLE_SERVICES_JSON` so `build-apk.yml` writes it
  before Gradle. The injection step accepts the raw JSON or a base64 blob (the first non-space
  character decides), validates it with `node -e "JSON.parse(...)"`, checks that the project has a
  `com.allmova.app` client and fails the job on a malformed secret without ever echoing it.
  Without the file `build.gradle` skips the `google-services` plugin and the APK still builds;
  `AllmovaNotifications.isFirebaseConfigured()` then reports
  `missing_google_app_id` and the app skips FCM registration instead of crashing.
  `AndroidManifest.xml` declares
  `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED` and `SCHEDULE_EXACT_ALARM`; the plugins merge
  their own receivers/service (`MessagingService` is `exported="false"`,
  `LocalNotificationRestoreReceiver` is `exported="false"`), and the app manifest must not
  redeclare them or the merger conflicts. `npm run test:manifest` enforces that merge contract.
  Deploy the fan-out function with
  `supabase functions deploy send-announcement-push --no-verify-jwt`, set the
  `FIREBASE_SERVICE_ACCOUNT_JSON` secret (and optionally `ANNOUNCEMENT_WEBHOOK_SECRET`), apply
  `20261218000000_user_push_tokens.sql`, then point the `public.announcements` INSERT Database
  Webhook at the function URL (add `x-webhook-secret` when the secret is set). Any change in this
  area ships with a new APK, not an OTA bundle.

- Android branding (`android/app/src/main/res/`) — the launcher and splash read the same ALLMOVA
  mark as `allmovaBrand.ts`, without the tagline and without an outer neon frame so round/squircle
  masks cannot clip it. `mipmap-anydpi-v26/ic_launcher*.xml` stack `@color/ic_launcher_background`
  (solid `#0D1112`) under `@mipmap/ic_launcher_foreground` (transparent 108 dp layer, mark sized by
  its painted *radius* to 64 % of the canvas so no mask clips it) and a flat
  `@drawable/ic_launcher_monochrome` for Android 13 themed icons; every `mipmap-{mdpi…xxxhdpi}`
  holds regenerated `ic_launcher`, `ic_launcher_round` and `ic_launcher_foreground` PNGs.
  `drawable/splash_icon.xml` is the Android 12 splash vector. There is deliberately **no**
  `ic_launcher_foreground` bitmap in `mipmap-anydpi-v26` and no `drawable*/ic_launcher_foreground.xml`:
  the former is invisible (see Gotchas), the latter shadows the PNGs.
  The native splash is charcoal + centred mark: `drawable*/splash.png` (1080×1920 plus port/land
  densities) for pre-12, and `values-v31/styles.xml` sets `windowSplashScreenBackground`
  `@color/allmova_charcoal` + `windowSplashScreenAnimatedIcon` `@drawable/splash_icon` for the
  Android 12+ SplashScreen API. `AppTheme.NoActionBar` also sets a charcoal `windowBackground`,
  so the WebView's first paint cannot flash white, and `capacitor.config.ts` keeps
  `SplashScreen.backgroundColor: '#0D1112'`. Regenerate the PNGs **and** the monochrome vector with
  `npm run brand:android` (`scripts/generate-android-brand-assets.mjs`, dependency-free; mirrors
  the brand geometry). `npm run test:icons` decodes the shipped PNGs and fails if the mark is
  missing, off-centre, clipped or out of sync with the vector. Any change here needs a new APK,
  not an OTA bundle.
- `android/app/src/main/java/com/allmova/app/AllmovaTrackingService.java` — foreground
  service (`allmova_tracking_channel`, id 1001) that holds a `PARTIAL_WAKE_LOCK` while a
  recording runs **and** owns a Google `FusedLocationProviderClient`
  (`play-services-location:21.3.0`) request: `PRIORITY_HIGH_ACCURACY`, 1 s interval, 500 ms
  fastest, zero batching delay, callbacks on a dedicated `HandlerThread`. Fused is the same
  engine Strava uses and keeps the stream alive with the screen locked in a pocket. Cached
  fixes (older than 30 s) and anything worse than 100 m are dropped. Started/stopped from the
  `AllmovaTrackingPlugin` (`startTrackingService` / `stopTrackingService`), which is
  registered in `MainActivity.onCreate` before `super.onCreate`. Since Fase B the same service
  also owns the navigation engine: it keeps the active route (JSON pushed by the plugin into
  `pendingRouteJson`, re-applied on `onCreate`/`onStartCommand`) and calls
  `NavigationEngine.Session.onFix()` from `handleNavigation()` for every fix, then posts the
  maneuver on `allmova_navigation_turns` (HIGH, id 1002) and speaks it through
  `android.speech.tts.TextToSpeech` (`id-ID`, `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`).
- `android/app/src/main/java/com/allmova/app/NavigationEngine.java` — Android-free navigation
  maths (projection, off-route hysteresis, arrival, per-sport triggers, card/TTS text), so the
  service stays a thin notification/TTS shell and the thresholds are testable.
- `android/app/src/main/java/com/allmova/app/GpsFixBuffer.java` — every fix the service
  receives is appended to an in-memory list (capped at 60k) **and** to
  `filesDir/allmova_gps_buffer.jsonl`, so a throttled/frozen WebView — or a process death —
  cannot lose the track recorded with the screen locked. `getBufferedFixes({ since })` drains
  it by monotonic index, `clearFixBuffer` empties it on Start and after a save.
- `src/lib/nativeTrackingService.ts` — the web-safe bridge; `useActivityRecorder` starts the
  service on Start/Resume and stops it on Pause/Finish/Save/discard. `hasRecordingEngine`
  tells the web layer whether this APK ships the native engine, and `addNativeLocationListener`
  streams its fixes (`notifyListeners("location")`) so the service is the **single** GPS
  source: one persistent notification, no duplicate `@capacitor-community/background-geolocation`
  watcher. That plugin is now only the fallback for APKs built before the engine existed, and
  still provides `openSettings`. `readNativeGpsBuffer` / `clearNativeGpsBuffer` expose the
  native buffer (drained on `visibilitychange`, `focus`, `online`, every 5 s while a session
  runs, and once more before Finish); buffered fixes skip the 60 s live-freshness gate and
  duplicates are dropped by the filter's timestamp gate. Also exposes `saveMediaToGallery`
  for the MediaStore gallery write (`Pictures/ALLMOVA`, `Movies/ALLMOVA`; `IS_PENDING` on
  API 29+, legacy path + media scan below that). Navigation bridge: `hasNativeNavigation()`
  (cached, `false` when the APK rejects the unknown method), `setNativeNavigationRoute`,
  `clearNativeNavigationRoute`, `updateNativeNavigationPrefs` — all no-ops off Android.
- `src/lib/otaUpdater.ts` + `src/components/OtaUpdateManager.tsx` — `@capgo/capacitor-updater`
  with `autoUpdate: false`. `AppShell` calls `notifyAppReady()` at module load (before React
  renders, so a crash in any screen cannot trigger capgo's auto-rollback). On launch the app
  applies a bundle left pending by an earlier launch, then reads `version.json` from the
  public Supabase Storage bucket `ota-updates` (`OTA_STORAGE_BASE`), gates on
  `minNativeVersion` against the real APK version (`CapacitorUpdater.current().native`),
  downloads the zip and offers a reload; the bundle is also applied automatically on the next
  launch. Every network call fails silently so an offline start still works.
  The manifest read goes through `CapacitorHttp` on native and is cache-busted with
  `?t=Date.now()` because `version.json` is overwritten on every build. The bundle itself is
  named per build (`allmova-ota-1.3.<run>.zip`), so its URL is used exactly as published —
  no query string — and the download is a direct HTTP 200 with no cross-domain redirect.
  `otaVersion` is `1.3.<run_number>` (semver) with a matching `buildNumber`; a bundle that
  fails to boot twice is remembered in `allmova_ota_rejected_version` and skipped.
  capgo 6.53.0 requires a SHA-256 for every manual download: `CapacitorUpdaterPlugin.download`
  → `CapgoUpdater.download` → `requireBundleChecksum` throws `IOException("Checksum required")`
  when `checksum` is empty, and `call.reject(msg, ex)` drops the cause, so the JS error is only
  `Failed to download from: <url>` whatever the URL is. `version.json` therefore publishes
  `checksum` (sha256 of the zip, computed in CI) and `downloadOtaBundle` derives it from the
  zip when an older manifest lacks it — it must never send `checksum: ''`.
  The Athlete Profile shows the native/bundle version and a manual "Cek Pembaruan" button;
  `OtaUpdateManager` shows a dismissible banner with the technical detail on failure, and
  `downloadOtaBundle` adds the `downloadFailed` event, the checksum and a HEAD/checksum probe
  to the message. `npm run test:ota` covers the download path (real source, faked native
  bridge), `node scripts/verify-ota-bundle.mjs` checks a published manifest + zip.
- `.github/workflows/build-apk.yml` zips `out/` into `allmova-ota-1.3.<run>.zip` (with
  `index.html` verified at the zip root), writes `version.json` (including the zip's
  `checksum`) pointing at the Supabase
  public object URL, and uploads both to the `ota-updates` bucket with `curl`
  (`SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`, `x-upsert: true`, `cache-control: max-age=0`,
  non-2xx fails the job). After publishing, a verification step re-reads the public manifest
  and the zip to prove the checksum matches and `index.html` is at the root. The same artifacts
  plus `allmova-latest.apk` are still mirrored to
  the `ota-latest` GitHub release as a backup channel. `minNativeVersion` tracks the
  `versionName "1.2.<run>"` line in `android/app/build.gradle`; raising it locks out older APKs.

## Tests

```bash
npm run test:subscription   # plan state + Postgres timestamp parsing (scripts/subscription-plan.test.mjs)
npm run test:gpx            # GPX parser + generator (scripts/gpx.test.mjs)
npm run test:ota            # OTA download path (scripts/ota-updater.test.mjs)
npm run test:gps            # filter, 100 m gate, backfill replay, gap-safe spike, cold-start anchor, wall-clock clock, auto-pause (scripts/gps-filter.test.mjs)
npm run test:power          # cycling power estimate clamp + gap/spike handling (scripts/power-estimate.test.mjs)
npm run test:announcements  # bell data mapping + unread badge (scripts/announcements.test.mjs)
npm run test:offline        # tile bbox/corridor, estimates, cap, PRO gate (scripts/offline-maps.test.mjs)
npm run test:place          # coordinate/Maps-URL parsing, ID abbreviations, distance (scripts/place-search.test.mjs)
npm run test:snap           # Valhalla deviation guard + elevation-only enrichment (scripts/valhalla-snap.test.mjs)
npm run test:route          # hybrid per-segment routing, smart fallback, 3D distance + Naismith (scripts/route-builder.test.mjs)
npm run test:duration       # pocket-screen elapsed/moving duration (scripts/recording-duration.test.mjs)
npm run test:flyover        # progressive video HUD stats + smoothed speed (scripts/flyover-stats.test.mjs)
npm run test:hudspeed       # HUD speedometer on Live Record: cleanup cadence, attachTimestamps pace, time-window smoothing, slope fallback, track_times round-trip (scripts/hud-speed.test.mjs)
npm run test:mapstyle       # Esri satellite hybrid, MapTiler URLs, cached/offline style, road/hike paint (scripts/map-style.test.mjs)
npm run test:icons          # launcher PNGs: A present/centred/unclipped, no anydpi bitmap, monochrome parity (scripts/android-icons.test.mjs)
npm run test:milestones     # adaptive km intervals, polyline interpolation, pop-up spring/fade, safe area (scripts/route-milestones.test.mjs)
npm run test:climb          # climb segmentation, gap merging, categories, live ClimbPro state (scripts/climb-detection.test.mjs)
npm run test:notifications  # workout reminder schedule + FCM payload/token helpers (scripts/notification-push.test.mjs)
npm run test:manifest       # Android 13/14 manifest merge, google-services gating, CI secret injection (scripts/android-manifest.test.mjs)
node scripts/hike-waypoints.test.mjs  # pos numbering, parse/fallback, flyover overlay timing
node scripts/beacon.test.mjs         # beacon token, 150-point downsample, share URL, offline catch-up
node scripts/turn-navigation.test.mjs  # turn derivation, next-turn maths, adaptive trigger/anti-spam, watch card text, Valhalla maneuvers
npm run test:native-nav              # native payload mapping + Java contract (HIGH channel, id 1002, 45/35 m, 150/30 & 50/15 m, id-ID TTS)
npm run test:hudvideo       # elapsed→progress, 30 s trim clamp, video↔GPS sync, sample windows (scripts/hud-video.test.mjs)
npm run test:yearvideo      # year video plan: period filter/labels/sub-periods, chronological order, [-1,1] normalisation, milestones, cumulative counters, monthly running date (scripts/year-video-plan.test.mjs)
npm test                    # all of the above (the waypoint suite is run separately)
```

All of them transpile the real `src/lib/*.ts` with the `typescript` package and stub only the
platform boundary (Supabase client factory / Capacitor bridge / `fetch`). Any suite that
transpiles `valhalla.ts` or `routePlannerEngine.ts` must also transpile `valhallaTurns`
(the shared maneuver reader they import). The GPX tests need no stub:
the parser avoids `DOMParser` on purpose. The GPS and power tests import `@turf/turf` from the
transpiled copy in `/tmp`, so the harness pins that specifier to `import.meta.resolve`.

## Security audit

- `.github/workflows/security-audit.yml` — separate from `build-apk.yml`; runs on
  `pull_request` to `main` and on manual dispatch (`scan_built_apk`, default `true`).
  Job 1 = gitleaks (`.gitleaks.toml`, full history) + semgrep (`p/typescript`,
  `p/react`, `p/nextjs`, `p/owasp-top-ten`) + `npm audit --audit-level=high`.
  Job 2 = mobsfscan on `android/`, manifest/capacitor config audit, secret scan of
  `out/`, and — only on manual dispatch — apkleaks + `aapt2`/`apksigner` on the
  latest `tracker-3d-apk` artifact (falling back to a local `assembleDebug`).
  Job 3 merges everything into the `security-audit-reports` artifact (14 days).
- `scripts/security/security_report.py` is the reporting engine: `config-audit`,
  `scan-tree`, `scan-apk`, `apk-verify`, `classify-jwt`, `summary`, `fatal-gate`.
  Only leaked credentials fail the run (`FATAL_GITLEAKS_RULES` plus any JWT whose
  decoded `role` is `service_role`); medium/low findings are report-only.
  `scripts/security/apkleaks-patterns.json` is the pattern set passed to apkleaks
  (it is not allowed to fetch the upstream default from GitHub at runtime).
- The audit never holds live Supabase credentials: the web bundle is built against
  `http://127.0.0.1:9` so nothing can reach the real project, and a guard step fails
  if `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` leak into the environment.

## Gotchas

- `@capgo/capacitor-updater` pulls `androidx.work` 2.10+ / `lifecycle` 2.10+, which require
  `compileSdk 35` and `minSdk 23`. `android/variables.gradle` sets both, and
  `android/gradle.properties` carries `android.suppressUnsupportedCompileSdk=35` because the
  project stays on AGP 8.2.1 / Gradle 8.2.1.
- Android 14 throws when a `location` foreground service starts without the runtime location
  permission, so `AllmovaTrackingPlugin` requests it (and `POST_NOTIFICATIONS` on API 33+)
  before `ContextCompat.startForegroundService`.
- Never put a bitmap in an `anydpi`/`anydpi-v26` folder. aapt2 registers it with density
  `ANY` (0xFFFE) and the config beats every density bucket on API 26+, but the loader feeds
  that value to `BitmapFactory.inDensity`, so the image is drawn at ~deviceDpi/65534 of its
  size — the launcher showed the charcoal tile with a 2 px lime smudge instead of the "A".
  Adaptive foregrounds belong in `mipmap-{mdpi…xxxhdpi}`; `anydpi-v26` holds only the
  adaptive-icon XML. `npm run test:icons` fails if a bitmap reappears there.

- MapLibre's CSS sets `position: relative` on its container, which defeats `absolute inset-0`.
  `FlyoverMap` nests a `h-full w-full` div inside a positioned wrapper; keep that structure.
- MapLibre clamps `pitch` to `maxPitch`, default 60. The flyover uses pitch 70, so the map is
  created with `maxPitch: 85`.
- The flyover map needs `preserveDrawingBuffer: true`; without it the WebGL buffer is cleared
  after each frame and `map.getCanvas()` captures a blank poster on Android WebView.
- PostgREST returns a PostGIS `geometry` column as hex EWKB, not GeoJSON.
  `parseActivityGeometry` in `src/lib/activity.ts` handles both.
- `line-gradient` stops must be strictly ascending — see `gradient()` in `FlyoverMap.tsx`.
- MapLibre only accepts a `zoom` expression as the input of a top-level `step`/`interpolate`.
  Adding pixels to an interpolated width has to be folded into each stop (see `neonWidth()` in
  `heatmapRenderer.ts`); wrapping it in `['+', ...]` fails with a layer paint error.
- The same rule applies to `scaleLineWidth()` in `mapStyleSanitizer.ts`: it scales the output
  stops of a top-level `interpolate`/`step` instead of wrapping the expression in `['*', ...]`.
- `ShareActivitySheet` and the video exporter both draw the watermark unconditionally — there
  is no Pro gate to re-add.

## Documentation map & last-work memory

The product/technical documentation lives in `docs/` and is kept in sync with `main`:

- `docs/PRD.md` — product summary, target users, full active feature list, subscription
  (PRO trial 14 days / FREE / PRO), roadmap.
- `docs/ARCHITECTURE_AND_STACK.md` — tech stack (actual map/DEM sources, routing, native GPS),
  GPS recording pipeline diagram, and the strict **OTA vs new APK** release boundary
  (JS/TS/CSS only → OTA; any `android/` change → new APK; `hasRecordingEngine()` backward-compat).
- `docs/DATABASE_SCHEMA.md` — tables (`profiles`, `activities`, `curated_routes`,
  `announcements`, optional `saved_routes`), Mermaid ERD, RPC/triggers, and RLS notes
  (editorial tables are read-only for clients; admin panel writes via service role).
- `docs/UX_AND_DESIGN.md` — colour/theme tokens, high-contrast outdoor **Option B** rules
  (auto-pause banner `bg-amber-400` + `text-zinc-950`; map chips `bg-zinc-950/90`), and the
  `z-[9999]` `createPortal` layering rule for the notification top overlay.
- `docs/MEMORY.md` — chronological "last work" memory (what just shipped, lessons learned,
  current status & next focus). Read this first in a fresh session.

### Last-work memory (see `docs/MEMORY.md` for the full chronological log)

Recently shipped and stable on `main`:

- **Fase B — Mesin Turn-by-Turn Native (Layar Mati), Notifikasi Smartwatch & TTS Bahasa Indonesia**
  — `NavigationEngine.java` (Android-free) projects every fix onto the guide polyline with 45/35 m
  off-route hysteresis, a 30 m arrival radius, a 60 s off-route cooldown and adaptive 150/30 m
  (cycling) / 50/15 m (run/walk/hike) triggers capped at two alerts per maneuver.
  `AllmovaTrackingService` holds the route (pushed by the plugin, kept in `pendingRouteJson`),
  runs `handleNavigation()` per fix, posts watch-sized cards on the separate
  `allmova_navigation_turns` HIGH channel with the fixed id 1002 and speaks Indonesian cues through
  the platform `TextToSpeech` (`id-ID`, `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`, shut down in
  `onDestroy()`). `hasNativeNavigation()` / `setNavigationRoute` / `clearNavigationRoute` /
  `updateNavigationPrefs` are mirrored in `nativeTrackingService.ts`, `nativeNavigation.ts` builds
  the payload, and `useGuideProgress` silences its own notifications/voice when the native engine
  answers (no double alerts) while `GuideHud` keeps rendering the JS progress. **New APK required.**
  Tests: `npm run test:native-nav`.
- **Fase A — Navigasi Turn-by-Turn & Notifikasi Smartwatch** — `RouteTurn` +
  `deriveTurnsFromCoordinates` in `guideRoute.ts`, `nextTurn`/`distanceToNextTurnMeters` in
  `computeGuideProgress`, Valhalla maneuver extraction in `valhallaTurns.ts` (also carried by
  `fetchRoute`, `planRoute`, `planRouteSegment`), and `turnNotifications.ts`: HIGH-importance
  `allmova_navigation_turns` channel, one fixed notification id, adaptive 150/30 m (cycling) and
  50/15 m (run/walk/hike) triggers with max two alerts per turn and a 60 s off-route cooldown.
  `GuideHud` shows the next maneuver and a Smartwatch toggle; `routeVoice` speaks the cue.
  OTA-safe: JS/TS only. Tests: `node scripts/turn-navigation.test.mjs`.
- **Rekap 4 periode (Full Year / Half Year / Quarter / Bulanan)** — `RecapPeriod` +
  `filterActivitiesByPeriod` / `getAvailableSubPeriods` / `formatPeriodLabel` in
  `yearSummary.ts`, a period-aware `computeYearSummary` and `buildYearVideoPlan`, an adaptive
  year picker with mode + sub-period pills in `YearInSportSheet`, an in-modal period picker in
  `YearInSportVideoSheet`, the period label on the Share Card, the auto-fitted giant
  `DES 26`-style headline in Route Grid and the running `03 DES` date in Editorial Journey.
  OTA-safe: JS/TS only. Tests: `npm run test:yearsummary`, `npm run test:yearvideo`.
- **Video Rekap Tahunan (Year in Sport Video)** — `src/lib/yearVideoPlan.ts` plans the year's routes
  (chronological, `[-1, 1]` normalised, longest + milestones + cumulative counters) and
  `src/lib/yearVideoExporter.ts` renders two cinematic 9:16 templates (**Route Grid** 12 s,
  **Editorial Journey** 12–60 s dynamic) through the existing WebCodecs + `mp4-muxer` pipeline, with
  gallery video (audio passthrough) / photo / dark backgrounds for Route Grid and Cream/Dark themes
  for Editorial. `YearInSportVideoSheet` adds a live preview, scrubber, template/accent/background
  pickers and save/share; the **🎬 Buat Video Rekap** button lives in `YearInSportSheet`. OTA-safe:
  JS/TS only. Tests: `npm run test:yearvideo`.
- **Editorial Journey 3.0: rute GPS digambar progresif (tanpa benang tambahan)** —
  the *3D weaving thread* is gone: `editorialRouteReveal(cursor, index)` inks each route from
  `0 → 100 %` while it sits on the camera plane, the far web is the same GPS polyline as a thin
  guide that dissolves as the ink fills in, and the solid head dot (black on Cream, white on Dark)
  rides the growing tip with a soft halo. Route `i` completes exactly when `i + 1` starts, so the
  estafet never leaves an empty frame; the dynamic duration (`computeEditorialDurationSec`, ≤ 60 s),
  `mapJourneyProgress` slow-motion, the palette/typography and the 4 s finale are untouched.
  OTA-safe: JS/TS only. Tests: `npm run test:yearvideo`.
- **Tahap 2: Deteksi Segmen Tanjakan (Cat 1–4 / HC) & ClimbPro Live** — `src/lib/climbDetection.ts`
  scores every significant climb from the existing `routeAnalysis` samples (≥ 350 m, ≥ 3%, ≥ 25 m
  gain, dips < 150 m merged), classifies it (`Tanjakan` → `Cat 4` → … → `HC`) and powers
  `getLiveClimbState` (`upcoming` ≤ 500 m, `active` with remaining distance/elevation). The
  **Daftar Tanjakan** (`ClimbList`) sits in `RouteTerrainSheet` and under `ActivityDetail`'s
  elevation chart, and the `ClimbProBanner` rides above the Record controls while a `GuideRoute`
  is guiding. OTA-safe: JS/TS only. Tests: `npm run test:climb`.
- **Auto-Magic (Smart Highlight + Adaptive HUD) untuk Video HUD Hybrid** —
  `src/lib/hudHighlights.ts` picks the best 15–20 s moment from speed/acceleration, grade,
  "Tandai Pos" crossings and altitude peaks while penalising standing still, with
  `windowBounds` for the synced Mode 1 footage range; `src/lib/hudLayout.ts` gives the
  exporter aspect-aware geometry (portrait/square/landscape) and a per-corner luminance
  auto-contrast halo (black only, never chroma green), plus `recommendHudPreset`;
  `HudVideoSheet` adds the ✨ Auto-Magic button, 2–3 chips and an explanatory pill while the
  manual Trim / GPS-sync / Preset controls keep working. OTA-safe: JS/TS only. Tests:
  `npm run test:highlights`.
- **Push Notification FCM + Pengingat Olahraga Lokal (Fase 2 selesai)** — `pushNotifications.ts`
  registers the device on native, upserts `public.user_push_tokens`, refreshes the bell on a
  foreground push, replays `ota_check`/`url`/`tab` taps through the existing intents, and drops
  the token in `AuthContext.signOut()`. `supabase/functions/send-announcement-push` turns the
  `announcements` INSERT Database Webhook into FCM v1 messages (JWT RS256 via Web Crypto, service
  role token read, `UNREGISTERED` cleanup). `workoutReminder.ts` + `WorkoutReminderSection`
  schedule weekly local alarms (1=Mon…7=Sun, stable ids, ~3 s **Tes Pengingat**). Migration
  `20261218000000_user_push_tokens.sql` (RLS per user). Tests: `npm run test:notifications`.
  Requires a **new APK** (two Capacitor plugins + manifest permissions + `google-services.json`).

- **Notification bell Realtime + action CTAs (Fase 1 selesai)** — `AnnouncementsProvider` now
  subscribes to `supabase.channel('announcements-realtime')` and folds INSERT/UPDATE/DELETE via
  `applyAnnouncementChange`, so the red badge appears without opening the sheet (sheet-open
  `refresh()` stays as the reconnect fallback). Optional `action_type`/`action_url`/`action_label`
  columns render a CTA pill: `ota_check` fires `allmova:ota-check` (handled by
  `OtaUpdateManager`'s manual pass), `url` opens a Custom Tab/`window.open` (http(s) only), `tab`
  fires `allmova:navigate-tab` (handled by `AppShell.changeTab`, Pro gate intact). `kind: 'ota'`
  gets the neon accent. Migration:
  `supabase/migrations/20261217000000_announcements_actions_realtime.sql` (action columns, `kind`
  accepts `'ota'`, table added to `supabase_realtime`). OTA-safe: no `android/` or dependency
  change. Tests: `npm run test:announcements`.

- **Android launcher icon + native splash (Tahap 2 branding)** — adaptive icon (`ic_launcher` /
  `ic_launcher_round` + Android 13 monochrome) rebuilt from the ALLMOVA "A" mark inside the 66 dp
  safe zone on a `#0D1112` background with faint contour lines; all `mipmap-*` PNGs regenerated by
  `scripts/generate-android-brand-assets.mjs`; the native splash is `#0D1112` + centred mark
  (`drawable*/splash.png`, plus `values-v31/styles.xml` with `windowSplashScreenBackground` /
  `windowSplashScreenAnimatedIcon`) and `AppTheme.NoActionBar` gets a charcoal `windowBackground`
  so there is no white flash. Requires a **new APK** (not OTA).
- **New ALLMOVA brand logo + branded loading screen** — `src/lib/allmovaBrand.ts` is the single
  source of the mark (lime `#D5FF24 → #69D900`, white `#FFFFFF → #D9E0E2`), the SVG/data-URL
  helpers and the canvas drawing used by the poster watermark, transparent stickers and MP4
  export. `AllmovaLogo` renders `full` / `compact` / `icon-only` from the same paths, `AllmovaSplash`
  is the web boot/session loading screen, and `src/app/icon.svg` carries the mark. OTA-safe: no
  `android/` or dependency change.
- **Unified flyover action FAB** — the `Simpan Peta Offline Rute Ini` and `Export MP4 (Beta)`
  pills are gone; `FlyoverQuickActions.tsx` puts one circular More-actions FAB in the top-right
  row (with Layer/Rapikan/Ikuti Rute) and opens a dark-glass popover with **Export Video (MP4)**
  and **Simpan Peta Offline**, carrying download/render status on the FAB. The Ringkasan card
  scroll area is capped so the row can never touch it. OTA-safe: no `android/` or dependency
  change.
- **Satellite option restored (pre-Satelit HD configuration)** — the Esri World Imagery base,
  `BaseMapStyle`/`resolveMapStyle`, the `Layers` toggle in `MapView` (Routes/Record) and
  `ActivityDetail` (Activities, Pro-gated) and `FlyoverMap.setMapStyle` are back exactly as they
  were before the short-lived Satelit HD rework; the `MapLayerSwitcher` popover, layer
  persistence and `baseStyle` poster plumbing stay removed. OTA-safe: no `android/` or
  dependency change. Tests: `npm run test:mapstyle`.
- **Recording duration when the screen is off** — `src/lib/recordingDuration.ts`
  (`computeElapsedSeconds`, `movingSecondsFromTrack`, `resolveRecordingDurations`). The saved
  duration is `Finish - Start - manualPausedMs`, so auto-pause replayed from the native buffer
  can no longer turn a pocket ride into 30 s (and 519 km/h). Moving time is summed from the GPS
  point timestamps (segments ≥ 1.5 m), falling back to elapsed when timestamps are missing.
  Historical/buffered fixes never drive auto-pause (they would pause the clock at replay time),
  and the Finish summary reads `finishResult.durationSeconds`, not the live HUD tick.
- **Poster Peta 3D consistency** — `sharePoster.ts` raises the route casing/core layers to the
  top with `map.moveLayer` (above 3D `fill-extrusion` buildings and labels), waits for
  `idle` **and** `map.isSourceLoaded(ROUTE_SOURCE_ID)`, then `triggerRepaint()` + two
  `requestAnimationFrame` ticks before capture. Start/finish pins stay painted on the snapshot.
- **Video Export live stats + ALLMOVA dark pill** — `src/lib/flyoverStats.ts` builds cumulative
  distance/gain/duration plus a 5-segment smoothed instantaneous speed; `flyoverExporter.ts`
  redraws the HUD cells at every `progress` (0 → 1) and wraps the top-right lockup in a
  semi-transparent dark pill (`rgba(12,14,18,0.78)` + `rgba(255,255,255,0.14)` border).
- **Adaptive Kilometer Milestone Pop-up (Live 3D + Video Export)** — `src/lib/routeMilestones.ts`
  derives 1/2/5/10 km pins from the route length with exact polyline interpolation and a 150 m
  finish clearance; `FlyoverMap` re-projects the active pin every frame into a dark neon-edged
  pill (0.25 s spring, 1.2 s hold, 0.3 s fade, safe-area gated) and `flyoverExporter.ts` paints
  the same pill into the MP4 frames for Feed/Story. OTA-safe: no `android/` or dependency change.
  Tests: `npm run test:milestones`.
- **Tempel ke Video (HUD Fase 2, selesai)** — `hudVideoSource.ts` (lazy `mp4box` demux, `avcC`/ASC
  extraction, slice-batched samples, keyframe selection), `hudTimeline` (`computeAutoSyncOffsetSeconds`,
  `resolveHudElapsedSeconds`, `clampVideoTrimWindow`), `exportHudVideoOverSource` (WebCodecs decode +
  HUD overlay + AAC/Opus passthrough, `<video>`+seek fallback) and the `HudVideoSheet` mode switcher
  with gallery picker, live canvas preview, 30 s trim and the GPS sync slider. OTA-safe (JS/TS only,
  `mp4box` is a pure-JS dependency in a lazy chunk). Tests: `npm run test:hudvideo`.
- **PRO HUD sticker video (Fase 1)** — `hudTimeline.ts` (elapsed → progress, strict 30 s trim),
  `hudVideoExporter.ts` (720×1280 @ 30 fps WebCodecs clip on black `#000000` or green `#00FF00`,
  borderless presets **Cockpit POV** and **Minimalist Bottom**, ALLMOVA lime accents, waypoint
  text tag) and `HudVideoSheet.tsx` (live canvas preview, background/preset pickers, trim sliders,
  chunked save + share, CapCut/VN tip).
  Pro-gated from `FlyoverQuickActions` → `requirePro('Stiker Video HUD khusus Pro.')`. OTA-safe: no
  `android/`, dependency, `capacitor.config.ts` or `package.json` change. Tests:
  `node scripts/hud-video.test.mjs`.
- **Transparent sticker sport icons** — `shareCard.ts` `drawSportIcon` draws all four sports as
  one uniform monoline outline family (64×64 grid, `lineCap`/`lineJoin` round, no filled blocks,
  main stroke 4 / detail 2.6): a cyclist on a two-wheel frame, a forward-leaning runner with three
  speed marks and a thin ground line, an upright walker, and a hiker with backpack + trekking pole
  climbing a slope. The glyph is sticker-only, so Route/Record/Activities icons are untouched.
- **Panduan Penggunaan** button → `https://allmova.vercel.app/tutorial` (`src/lib/tutorial.ts`;
  native Custom Tab via `openTutorial()`).
- **`public.announcements` broadcast + bell top overlay** — `announcements.ts`,
  `AnnouncementsContext.tsx`, `NotificationBell.tsx`; bell on `MapView`'s `topRightAccessory`
  and the Activities header, panel via `createPortal` to `document.body` at `z-[9999]`.
- **Wall-clock `recordingClock.ts`** (`active = now - startedAt - pausedMs`) replacing a frozen
  `setInterval` timer.
- **Auto-Pause/Auto-Resume** with `coords.speed === null` (or 0) net-displacement fallback and
  the high-contrast **Option B** banner.
- **Native GPS engine** on `FusedLocationProviderClient` + `GpsFixBuffer` (`allmova_gps_buffer.jsonl`).
- **`gpsFilter.ts`** on a 100 m accuracy gate (same as the native service) + gap-safe spike
  rejection (`dt <= 15 s`), no lateral/drift gate that blocks consecutive fixes. Native-buffer
  replay uses chronological backfill, so a live fix that arrives before the buffer no longer
  makes the screen-off stretch `stale` (the "straight line Start → Finish in a pocket" bug);
  `trackGapWarning` flags a track with ≤ 3 points or a > 1.5 km hole.
- **Est. Power clamp 0–1500 W** (`powerAndEffort.ts`).
- **Offline Maps (PRO)** — `tileMath.ts`, `offlineMaps.ts`, `offlineMapStorage.ts`,
  `offlineAccess.ts`, `useOfflineMaps.ts`, `OfflineMapSheet.tsx`; native `Directory.Data`
  with IndexedDB fallback, `allmova://` tile protocol, area + route-corridor downloads.
- **Route place search** — `placeSearch.ts` parses pasted coordinates and Google Maps links
  (including a friendly short-link notice), expands Indonesian abbreviations; `geocoding.ts`
  biases Photon to Indonesia (`bbox`) and the map centre, falls back to Nominatim, ranks by
  relevance + distance and labels each row (`2,4 km`); `RouteSearchBar` shows the instant
  **Koordinat / Link Maps** card, a Paste/X button and a portal dropdown.
- **Short Google Maps link resolver** — `resolveShortMapLink` in `geocoding.ts` follows
  `maps.app.goo.gl` / `goo.gl/maps` through `https://allmova.vercel.app/api/resolve-map-link`
  (6 s timeout, `AbortSignal`, never throws); `RouteSearchBar` shows "Membaca link Google
  Maps..." and falls back to the friendly message when the server or the network says no.

Key lessons: raw `LocationManager` goes silent with the screen off → use `FusedLocationProviderClient`;
a backgrounded WebView freezes `setInterval` → derive durations from `Date.now()`; an over-aggressive
filter straight-lines the track after a gap → accept the first fix after a >15 s gap untouched; always
run `./gradlew compileReleaseJavaWithJavac` before a PR that touches `android/`.

Current focus: field-test the new APK in a jacket pocket with the screen off against Strava while
following a guide route (watch cards, Indonesian TTS, off-route/arrived), then validate the Offline
Maps download size and offline rendering on a real device.

A Gradle build is not always available (Gradle 8.2.1 needs JDK 17 and a full SDK download). When it
is not, still verify the Java: `javac` every file in `android/app/src/main/java/com/allmova/app`
against `android.jar` (API 35) + `androidx.core` + `play-services-location{,-base,-tasks}` with small
`com.getcapacitor`/`R` stubs. `NavigationEngine.java` has no Android API dependency, so it can be
compiled with any `org.json` jar and driven directly to check the trigger/hysteresis behaviour.
