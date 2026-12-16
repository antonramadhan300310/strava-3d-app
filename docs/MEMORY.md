# MEMORI TERAKHIR PEKERJAAN — ALLMOVA

> Catatan kronologis untuk sesi OpenHands / developer berikutnya agar bisa langsung melanjutkan
> tanpa mengulang dari nol. Status per **30 November 2026** (branch `main`).
> Dokumen terkait: [PRD.md](./PRD.md) · [ARCHITECTURE_AND_STACK.md](./ARCHITECTURE_AND_STACK.md) · [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md) · [UX_AND_DESIGN.md](./UX_AND_DESIGN.md).

---

## 1. Yang Baru Selesai Dikerjakan

Ringkasan fitur & perbaikan terakhir (terbaru di bawah):

1. **Tombol Panduan Penggunaan** — kartu di Profil Atlet mengarah ke
   `https://allmova.vercel.app/tutorial`. Native membuka Custom Tab (`Browser.open` via
   `openTutorial()`), web membuka tab baru. Konstanta `TUTORIAL_URL` di `src/lib/tutorial.ts`.
2. **Sistem pengumuman `public.announcements` + lonceng Top Overlay** —
   `src/lib/announcements.ts`, `src/context/AnnouncementsContext.tsx`,
   `src/components/NotificationBell.tsx`. Lonceng tampil di `MapView` `topRightAccessory` dan header
   Activities; panel dirender lewat `createPortal` ke `document.body` pada **`z-[9999]`** dengan
   `max-h-[70vh]`, anchor di bawah safe-area atas. Migrasi `20261128010000_announcements.sql`.
3. **Model durasi *wall-clock* `recordingClock.ts`** — `active = now − startedAt − pausedMs`.
   Menggantikan timer `setInterval` yang membeku saat WebView di background (yang dulu memunculkan
   kecepatan rata-rata ~400 km/j). `restoreFrom` memulihkan sesi dari `startedAt + activeMs`.
4. **Auto-Pause / Auto-Resume** — state machine `createAutoPauseTracker`, fase `auto-paused` di
   `useActivityRecorder`. Fallback kecepatan dari pergeseran neto ketika `coords.speed` `null` **atau
   0** (Android melaporkan 0 baik saat diam maupun saat Doppler hilang). UI banner **Opsi B**
   (amber solid + teks hitam) dan chip toggle `bg-zinc-950/90`.
5. **Migrasi mesin GPS native ke `FusedLocationProviderClient` + `GpsFixBuffer`** —
   `AllmovaTrackingService` memegang `PARTIAL_WAKE_LOCK` + notifikasi persisten dan memiliki request
   lokasi sendiri (1 s / fastest 500 ms / batch 0). Setiap fix ditulis ke
   `filesDir/allmova_gps_buffer.jsonl`; `AllmovaTrackingPlugin.getBufferedFixes({ since })` menguras
   inkremental; `useActivityRecorder` menguras pada `visibilitychange`/`focus`/`online`, tiap ~5 s,
   dan sekali sebelum Finish.
6. **Penyederhanaan `gpsFilter.ts` anti-blokir** — satu gerbang akurasi **≤ 50 m**; spike rejection
   hanya untuk **`dt ≤ 15 s`** (celah lebih panjang = sinyal hilang, fix pertama diterima apa adanya).
   Tidak ada gerbang lateral/drift/predictor yang memblokir fix berurutan. EMA berbobot akurasi +
   elevation deadband **2.5 m**.
7. **Batas wajar Estimasi Power 0–1500 W** — `powerAndEffort.ts` meng-clamp daya segmen ke
   `[0, 1500]`, melewati segmen dengan gap > 30 s atau kecepatan di luar 0.5–25 m/s.
8. **Opsi Satelit dipulihkan (konfigurasi pra-Satelit HD)** — `src/lib/mapStyle.ts` kembali punya
   `BaseMapStyle = 'outdoor' | 'satellite'`, `initialMapStyle(provider, base)` dan
   `resolveMapStyle(provider, base)`. Varian satelit stack Open Data = citra **Esri World Imagery**
   (`.../World_Imagery/MapServer/tile/{z}/{y}/{x}`, 256 px, `maxzoom` 18, © Esri, Maxar, Earthstar
   Geographics) dengan layer `line`/`symbol` Liberty ditumpuk transparan; MapTiler memakai
   `hybrid` untuk satelit. Tombol `Layers` ("Gaya Satelit") ada di `MapView` (Routes/Record) dan
   `ActivityDetail` (Activities, khusus Pro), dan `FlyoverMap.setMapStyle` membuat flyover/Video
   Export ikut berganti. Poster Peta 3D tetap merender Outdoor seperti sebelum rework. Popover
   `MapLayerSwitcher`, persistensi layer, dan plumbing `baseStyle` tidak dikembalikan.
   OTA-safe: tanpa perubahan `android/` dan tanpa dependency baru. Tes: `npm run test:mapstyle`.
9. **Kilometer Milestone Pop-up adaptif (Live 3D + Video Export)** — `src/lib/routeMilestones.ts`
   memilih interval dari panjang rute (`<1 km` tanpa pin, `1–5 km` tiap 1 km, `5–20` tiap 2 km,
   `20–50` tiap 5 km, `≥50` tiap 10 km), menginterpolasi `[lng, lat]` dan `progress` tepat di dalam
   segmen polyline (bukan vertex terdekat), lalu membuang pin yang `< 150 m` dari finish.
   `FlyoverMap` memproyeksikan pin aktif dengan `map.project` **tiap frame** ke kapsul gelap
   bergaris neon (pop-in 0,25 s → tahan 1,2 s → fade 0,3 s) dan melewati titik yang masuk area
   header/HUD atau kartu statistik; `flyoverExporter.ts` menggambar kapsul yang sama ke kanvas MP4
   (Feed/Story) memakai `milestonePoints` dari frame capture. OTA-safe: tanpa `android/` dan tanpa
   dependency baru. Tes: `npm run test:milestones`.
10. **Logo ALLMOVA baru + Loading Screen bermerek** — `src/lib/allmovaBrand.ts` menjadi satu sumber
    identitas: gradien lime `#D5FF24 → #69D900`, gradien putih `#FFFFFF → #D9E0E2`, empat path
    mark, geometri wordmark `ΛLLMOVA`, helper SVG/data-URL, serta `drawAllmovaLogoOnCanvas` /
    `drawAllmovaMarkOnCanvas`. `src/components/AllmovaLogo.tsx` merender varian `full`, `compact`,
    dan `icon-only` dari geometri yang sama; `AllmovaSplash.tsx` dipakai sebagai fallback
    `next/dynamic` di `src/app/page.tsx` dan splash pemulihan sesi di `AppShell`, sementara
    `BootSplash.tsx` dirender di `layout.tsx` agar paint pertama static export langsung bermerek
    (sinyal `allmova:app-ready` dari `AppShell` + fallback 8 detik). Watermark Poster
    Peta 3D (`shareCard.ts` → `drawWatermark`), Stiker Transparan, dan Video Export memakai helper
    kanvas yang sama, sehingga UI dan hasil ekspor tidak bisa berbeda. `src/app/icon.svg` memakai
    mark baru di tile charcoal. OTA-safe: tanpa perubahan `android/` dan tanpa dependency baru.
11. **Branding ALLMOVA Tahap 2 — Launcher & Native Splash Android** — ikon adaptif
    `mipmap-anydpi-v26/ic_launcher(.round).xml` kini menumpuk `@drawable/ic_launcher_background`
    (charcoal `#0D1112` + garis kontur lime sangat tipis) dengan `@mipmap/ic_launcher_foreground`
    (mark "A" di dalam safe zone 66 dp, tanpa tagline/bingkai neon) dan layer
    `@drawable/ic_launcher_monochrome` untuk ikon tema Android 13. Seluruh PNG `mipmap-*`
    (`ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground`) diregenerasi oleh
    `scripts/generate-android-brand-assets.mjs` (Node tanpa dependency, memakai geometri
    `allmovaBrand.ts`). Native splash: `drawable*/splash.png` (1080×1920 + port/land) berisi latar
    `#0D1112` dan mark di tengah; `values-v31/styles.xml` menyetel `windowSplashScreenBackground`
    dan `windowSplashScreenAnimatedIcon` (`@drawable/splash_icon`) untuk Android 12+, dan
    `AppTheme.NoActionBar` memakai `android:windowBackground` charcoal agar tidak ada kedipan
    putih. `capacitor.config.ts` tetap `backgroundColor: '#0D1112'`. **Wajib build APK baru**
    (bukan OTA).

## 2. Masalah yang Sudah Terselesaikan & Pelajaran Penting

| Gejala dulu | Akar masalah | Solusi / pelajaran |
| --- | --- | --- |
| GPS diam saat layar mati | `LocationManager` mentah berhenti tanpa wake lock / saat di-throttle | Ganti ke **`FusedLocationProviderClient`** + foreground service + `PARTIAL_WAKE_LOCK` + buffer JSONL. |
| Timer beku tapi jarak jalan | `setInterval` dibekukan WebView di background | Turunkan durasi dari **`Date.now()`** (`recordingClock.ts`), bukan counter. |
| Garis lurus putus / track bolong | Filter terlalu agresif menolak fix setelah celah | **Gap-safe**: `dt > 15 s` = sinyal hilang → fix pertama diterima sebagai referensi baru. |
| Auto-pause tidak pernah bangun | Android melaporkan `speed = 0` saat Doppler hilang | Ukur kecepatan dari **pergeseran neto** (min jendela 1.5 s & 3 s) saat `speed` null/0. |
| Panel notifikasi tertindih BottomNav | Nested overlay di dalam *stacking context* tab (`z-10`) vs `BottomNav` (`z-20`) | Render via **`createPortal` ke `document.body`** pada `z-[9999]`. |
| Badge lonceng beda di dua tempat | Dua state terpisah | Satu **`AnnouncementsContext`** untuk semua lonceng. |
| Peta hitam setelah render | MapLibre CSS memaksa `position: relative` | `FlyoverMap` menaruh div `h-full w-full` di dalam wrapper ber-posisi. |
| Poster flyover blank di Android | WebGL buffer dibersihkan tiap frame | `preserveDrawingBuffer: true`. |
| OTA gagal "Checksum required" | capgo 6.53.0 menolak unduh tanpa SHA-256 | `version.json` memuat `checksum`; `downloadOtaBundle` menurunkan checksum dari zip bila manifest lama. |

**Aturan proses:** bila PR menyentuh `android/`, **wajib** jalankan
`./gradlew compileReleaseJavaWithJavac` sebelum membuka PR agar Java terkompilasi. Perubahan yang
hanya menyentuh `src/` cukup dirilis via OTA (lihat
[ARCHITECTURE_AND_STACK.md §7](./ARCHITECTURE_AND_STACK.md#7-alur-rilis-ota-vs-build-apk-baru)).

## 3. Status Saat Ini & Fokus Berikutnya

- **Status:** `main` hijau; seluruh fitur di [PRD.md](./PRD.md) sudah terimplementasi. Dokumentasi
  (`docs/`) baru disinkronkan penuh dengan kode per 30 November 2026.
- **Fokus terdekat:** verifikasi lapangan APK baru — rekam di kantong jaket dengan layar mati,
  bandingkan langsung dengan Strava (akurasi track, jarak, elevasi, konsumsi baterai, dan
  perilaku auto-pause/resume).
- **Berikutnya:** persiapan fitur **Peta Offline** (cache tile vektor/DEM area terpilih agar
  perencanaan & flyover tetap jalan tanpa sinyal) — lihat Roadmap di [PRD.md](./PRD.md#6-roadmap--backlog-selanjutnya).

## 4. Peta Cepat File Kunci

| Area | File |
| --- | --- |
| Shell & tab | `src/components/AppShell.tsx`, `src/components/BottomNav.tsx` |
| Perekaman | `src/hooks/useActivityRecorder.ts`, `src/lib/gpsFilter.ts`, `src/lib/recordingClock.ts`, `src/lib/recorderSettings.ts` |
| Peta & flyover | `src/components/MapView.tsx`, `src/components/FlyoverMap.tsx`, `src/lib/flyover.ts`, `src/hooks/useFlyoverPlayback.ts`, `src/lib/mapStyle.ts`, `src/lib/mapProvider.ts` |
| Rute | `src/lib/routePlannerEngine.ts`, `src/lib/valhalla.ts`, `src/lib/curatedRoutes.ts`, `src/components/RouteBuilderOverlay.tsx` |
| GPX | `src/lib/gpx.ts`, `src/lib/exportGpx.ts` |
| Power/profil | `src/lib/powerAndEffort.ts`, `src/lib/riderProfile.ts`, `src/components/AthleteProfileSheet.tsx` |
| Langganan | `src/lib/subscription.ts`, `src/lib/planState.ts`, `src/lib/subscriptionAndDeviceGuard.ts`, `src/context/AuthContext.tsx` |
| Notifikasi | `src/lib/announcements.ts`, `src/context/AnnouncementsContext.tsx`, `src/components/NotificationBell.tsx` |
| OTA | `src/lib/otaUpdater.ts`, `src/components/OtaUpdateManager.tsx` |
| Native | `android/app/src/main/java/com/allmova/app/*.java` |
| DB | `supabase/migrations/*.sql` |
| CI | `.github/workflows/*.yml` |
