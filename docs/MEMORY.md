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
    `mipmap-anydpi-v26/ic_launcher(.round).xml` menumpuk `@color/ic_launcher_background`
    (`#0D1112` solid) dengan `@mipmap/ic_launcher_foreground` (mark "A" transparan pada kanvas
    108 dp, ukurannya dihitung dari **radius** piksel tergambar agar pas ~64 % kanvas sehingga
    tidak terpotong mask bulat/squircle, tanpa tagline/bingkai neon) dan layer
    `@drawable/ic_launcher_monochrome` untuk ikon tema Android 13 (vektor datar yang ditulis
    generator dengan skala identik dengan PNG). Seluruh PNG `mipmap-*`
    (`ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground`) diregenerasi oleh
    `scripts/generate-android-brand-assets.mjs` (Node tanpa dependency, memakai geometri
    `allmovaBrand.ts`). **Tidak ada** bitmap `ic_launcher_foreground` di `mipmap-anydpi-v26`
    (lihat tabel di bawah: `DENSITY_ANY` membuatnya tak terlihat) dan tidak ada
    `drawable*/ic_launcher_foreground.xml` yang menutupi PNG. Verifikasi: `npm run test:icons`.
    Native splash: `drawable*/splash.png` (1080×1920 + port/land) berisi latar
    `#0D1112` dan mark di tengah; `values-v31/styles.xml` menyetel `windowSplashScreenBackground`
    dan `windowSplashScreenAnimatedIcon` (`@drawable/splash_icon`) untuk Android 12+, dan
    `AppTheme.NoActionBar` memakai `android:windowBackground` charcoal agar tidak ada kedipan
    putih. `capacitor.config.ts` tetap `backgroundColor: '#0D1112'`. **Wajib build APK baru**
    (bukan OTA).
12. **Fase 2 Notifikasi — Push FCM + Pengingat Olahraga Lokal** — `src/lib/pushNotifications.ts`
    meminta izin, membuat channel `allmova_general` (importance HIGH), mendaftarkan token ke
    `public.user_push_tokens` (migrasi `20261218000000_user_push_tokens.sql`, RLS per user),
    menyegarkan badge lonceng saat push diterima, meneruskan tap ke intent `ota_check`/`url`/`tab`,
    dan menghapus token sebelum `signOut()`. `supabase/functions/send-announcement-push` (Deno,
    Web Crypto JWT RS256) mengirim FCM HTTP v1 dari Database Webhook `announcements` dan membersihkan
    token `UNREGISTERED`. `src/lib/workoutReminder.ts` + `WorkoutReminderSection` menjadwalkan alarm
    lokal mingguan (Senin–Minggu, tanpa internet) dengan tombol **Tes Pengingat** ~3 detik. Tes:
    `npm run test:notifications`. **Wajib build APK baru** (dua plugin Capacitor + izin manifest +
    `google-services.json`).
13. **Perbaikan force close startup Fase 2 + secret `GOOGLE_SERVICES_JSON` di CI** —
    `AllmovaNotificationsPlugin` sekarang mengembalikan `{ configured, reason }` dengan tiga status
    (`ready`, `missing_google_app_id`, `firebase_not_initialized`): selain resource `google_app_id`,
    plugin memeriksa `FirebaseApp.getApps()` lewat refleksi, karena resource bisa ada walau
    inisialisasi Firebase gagal. Registrasi FCM tidak lagi memanggil
    `PushNotifications.register()` langsung; `AllmovaNotifications.registerForPush()` memanggilnya
    di dalam `try/catch` native sehingga `Default FirebaseApp is not initialized` menjadi
    *promise rejection*, bukan `RuntimeException` yang mematikan aplikasi (Capacitor melempar ulang
    exception plugin method di handler thread, jadi `try/catch` JavaScript tidak menolong).
    `parseFirebaseStatus` hanya percaya boolean eksplisit, jadi jawaban aneh = FCM dimatikan.
    `.github/workflows/build-apk.yml` menulis `android/app/google-services.json` dari
    `secrets.GOOGLE_SERVICES_JSON` sebelum Gradle, mendeteksi JSON mentah vs Base64 dari karakter
    pertama, memvalidasi dengan `node -e "JSON.parse(...)"`, memastikan package `com.allmova.app`
    terdaftar, dan tidak pernah mencetak isi secret. Manifest sudah diaudit untuk Android 13/14
    (POST_NOTIFICATIONS, RECEIVE_BOOT_COMPLETED, SCHEDULE_EXACT_ALARM, `foregroundServiceType`;
    `MessagingService`/receiver lokal tetap `exported="false"` dan tidak diduplikasi di manifest
    aplikasi). Tes: `npm run test:manifest` + `npm run test:notifications`. **Wajib build APK baru.**

14. **Tandai Pos / Waypoint Mode Hike + tampilan 3D Flyover** — `src/lib/hikeWaypoints.ts` menjadi
    satu sumber model pos (`HikeWaypoint`, kategori `pos|water|camp|summit|basecamp`, ikon stroke
    24×24, penomoran otomatis `Pos 1`, `Pos 2`, parser toleran, formatter `1.850 mdpl` / `HH:MM:SS`,
    dan matematika overlay flyover). `useActivityRecorder` membuka `captureWaypointDraft()` yang
    **mengunci** fix terakhir + elevasi + jarak + durasi saat tombol diketuk, lalu
    `addWaypoint`/`renameWaypoint`/`deleteWaypoint`; daftar ikut tersimpan di draft sesi
    (`SavedSession.waypoints`), antrean offline, dan kolom `activities.waypoints`
    (migrasi `20261221000000_activity_waypoints.sql`, fallback ke properties GeoJSON bila kolom
    belum ada). UI: tombol **+ Tandai Pos** + chip jumlah pos (Live Record), bottom sheet kategori &
    nama dengan saran otomatis, daftar rename/hapus di dialog Simpan dan Detail Aktivitas.
    `FlyoverMap` menggambar pin kategori (label disembunyikan bila > 12 pin) dan `ActivityDetail`
    menampilkan kartu highlight 2,8 detik sekali per putaran (`waypointOverlayAtProgress`).
    Tes: `node scripts/hike-waypoints.test.mjs`. OTA-safe: tanpa perubahan `android/`, dependency,
    atau `package.json`.
15. **Fase 1 Stiker Video HUD (Hitam Pekat / Green Screen) + trim maksimal 30 detik** —
    `src/lib/hudTimeline.ts` (murni, tanpa DOM) memetakan `elapsedSeconds → progress` lewat binary
    search pada tabel kumulatif `buildFlyoverTrackStats()` (fallback `fallbackDurationSeconds` bila
    rute tanpa timestamp) dan `clampHudTrimWindow()` menjamin `0 ≤ start < end ≤ total`, minimum
    `min(3, total)` detik, maksimum **`HUD_MAX_TRIM_SECONDS = 30`** detik. `src/lib/hudVideoExporter.ts`
    memakai ulang pipeline WebCodecs + `mp4-muxer` dari `flyoverExporter.ts` (codec H.264 dipilih
    `pickSupportedH264Codec`, `buildEncoderConfig`, `StreamTarget` chunked, backpressure
    `encodeQueueSize ≥ 3`, `fastStart`, `mergeStreamParts`) untuk merender kanvas **720×1280 @ 30 fps**
    tanpa peta: Preset **Speed / Pace** (angka besar `km/j` untuk sepeda, `/km` untuk lari/jalan/hike,
    plus jarak, durasi `MM:SS`, elevasi) dan **Mini-Map & Pos** (peta mini vektor + titik bergerak,
    profil elevasi, sel metrik, pop-up `Pos` dari `waypointOverlayAtProgress`). Latar **Hitam Pekat
    `#000000`** (Blend → Screen) atau **Green Screen `#00FF00`** (Chroma Key); aksen lime diganti putih
    di green screen agar tidak ikut ter-key. `src/components/HudVideoSheet.tsx` (`z-50`, stage
    `config → rendering → done/error`) menampilkan pratinjau `<canvas>` yang memakai renderer yang
    sama, pilihan latar/preset, slider trim (slider Start menggeser klip, slider Selesai mengubah
    panjang, tetap ≤ 30 detik), lalu simpan chunked `Filesystem.writeFile/appendFile` →
    `saveMediaToGallery` → `Documents/ALLMOVA` → `Share.share` (web: `navigator.share`/`<a download>`)
    dan satu baris tips CapCut/VN sesuai latar. Aksi **Stiker Video HUD** ada di popover
    `FlyoverQuickActions` dan digerbang Pro lewat `requirePro('Stiker Video HUD khusus Pro.')` di
    `ActivityDetail`. Tes: `node scripts/hud-video.test.mjs`. OTA-safe: tanpa perubahan `android/`,
    dependency, `capacitor.config.ts`, atau `package.json`.
16. **Redesign borderless Stiker Video HUD (Cockpit POV / Minimalist Bottom)** —
    `hudVideoExporter.ts` tidak lagi menggambar kartu atau pil gelap: semua angka, label, busur
    gauge, garis mini-map, watermark, dan tag Pos melayang langsung di atas latar hitam `#000000`
    atau green screen `#00FF00`. Palet: angka putih `#FFFFFF`, label/jarum/progres **lime ALLMOVA
    `#B9F51E`** (gradien `#D5FF24 → #69D900`), trek dasar `rgba(255,255,255,0.28)`; di green screen
    aksen jadi putih agar tidak ikut ter-key, watermark memakai mark putih, dan tidak ada
    drop-shadow. Preset **Cockpit POV**: SLOPE kiri-atas, ELEV GAIN kanan-atas, busur speed/pace di
    tepi kiri dan busur elevasi di tepi kanan, mini-map polos + JARAK/DURASI kanan-bawah, watermark
    + tag Pos kiri-bawah, bagian tengah 60–70 % kosong. Preset **Minimalist Bottom**: atas & tengah
    kosong, empat metrik + mini-map + watermark di pita bawah. `src/lib/hudMetrics.ts` (baru,
    DOM-free) menghitung `slopePercentAt` (regresi least-squares ±150 m), `elevationAtDistance`,
    `elevationRatio`, `buildElevationProfile`, dan `formatSlopePercent` (`+4%`, `0%`, `-3%`).
    `HudVideoSheet` memakai nama preset baru dan preview `<canvas>` tetap memakai `renderHudFrame`
    yang sama. OTA-safe: tanpa perubahan `android/`, dependency, `capacitor.config.ts`, atau
    `package.json`. Tes: `node scripts/hud-video.test.mjs`.
17. **Fase 2 Tempel ke Video (HUD di atas footage pengguna + audio asli)** —
    Tab **Tempel ke Video** / **Stiker HUD** di `HudVideoSheet`. Video dipilih dari galeri
    (`<input type="file" accept="video/*">`, `event.target.value = ''`, satu `URL.createObjectURL`
    yang di-revoke saat ganti/tutup). `src/lib/hudVideoSource.ts` (baru) memuat **`mp4box`** secara
    lazy (`import('mp4box')`, tidak ikut jalur stiker), memberi makan `ftyp`/`moov` 4 MB per chunk
    dengan `createFile(false)` sehingga data media tetap di disk, membaca `getTrackSamplesInfo`,
    mengekstrak record `avcC`/`hvcC` + AudioSpecificConfig AAC (atau `dOps` Opus) lewat `DataStream`,
    dan mengambil rotasi dari matriks `tkhd`. `readSamples` menggabungkan offset sampel menjadi
    jendela `Blob.slice` ≤ 3 MB; `selectVideoSamplesForWindow` mulai dari keyframe sebelum trim
    (+0,25 s look-ahead untuk B-frame) dan `selectAudioSamplesForWindow` menggeser timestamp audio
    ke 0. `hudTimeline` menambah `computeAutoSyncOffsetSeconds` (jam kamera → detik aktivitas, `0`
    bila di luar rentang/metadata invalid), `resolveHudElapsedSeconds` (trim + slider GPS menggeser
    telemetri) dan `clampVideoTrimWindow` (lantai 3 detik, plafon 30 detik). `exportHudVideoOverSource`
    memakai ulang renderer borderless lewat `drawHudLayer` (canvas ≤ 1280 px, dimensi genap, rasio
    footage dipertahankan, shadow halus `overlay: true`): demux → `VideoDecoder` → kanvas → HUD →
    `VideoEncoder` 30 fps, dan audio AAC/Opus disalin apa adanya via `muxer.addAudioChunkRaw` +
    `decoderConfig` dengan `fastStart.expectedAudioChunks`; audio tak didukung → video senyap +
    `audioIncluded: false`. Container/codec yang tidak bisa di-demux/decoder jatuh ke fallback
    `<video>` + seek per frame (selalu senyap, tetap abortable). Semua `VideoFrame`/decoder/encoder/
    object URL dilepas di `finally`. UI menampilkan peringatan >1080p/berkas besar, preview
    `<canvas>` live (video asli + HUD, ikut slider), trim 30 detik, dan slider **Cocokkan posisi
    waktu di aktivitas** dengan badge **Auto-sync**. Tes: `npm run test:hudvideo` (kini masuk
    `npm test`). OTA-safe: JS/TS saja + dependency pure-JS `mp4box` di chunk lazy.
18. **Video Rekap Tahunan (Year in Sport Video) — Route Grid & Editorial Journey** —
    `src/lib/yearVideoPlan.ts` (murni, DOM-free) memfilter aktivitas valid di tahun terpilih
    (`is_planned_route !== true`, ≥ 2 titik), mengurutkannya kronologis, menurunkan polyline ke
    ±72 titik, lalu menormalkan tiap rute ke kotak relatif **`[-1, 1]`** (berpusat di titik tengah
    rute, rasio aspek terjaga lewat satu faktor skala bersama) supaya rute beda kota tetap rapi di
    grid maupun saat ditumpuk. Modul ini juga menandai `longestRouteId`, memilih **milestones**
    otomatis (`longest`, `climb`, `big`, `first` — satu rute satu milestone, label `30 AGU, 30,0 KM`)
    dan menghitung kumulatif per indeks (`cumulativeKm/Activities/Hours/ElevationM`, `monthLabel`)
    plus helper animasi `yearVideoRouteAtProgress` / `interpolateYearVideoCumulative` /
    `selectYearVideoGridRoutes`. `src/lib/yearVideoExporter.ts` merender **720×1280 @ 30 fps** dengan
    `renderYearVideoFrame(ctx, w, h, progress, config)` (dipakai preview dan ekspor, jadi tidak bisa
    berbeda): template **Route Grid** (12 dtk) — teks tahun liquid memakai `ctx.clip()` pada jalur
    gelombang, KM berjalan, grid mini-rute atas & bawah dengan garis + titik ujung + label jarak
    (rute terjauh warna aksen berbeda), lalu statistik aktivitas/jam/elevasi dan finale bersih;
    template **Editorial Journey** (15 dtk) — semua rute digambar kronologis dan menumpuk jadi jaring
    *pseudo-depth*, bulan berjalan di kanan atas, angka kumulatif di bawah, judul milestone
    bergantian, ditutup zoom-out + rute terjauh menyala. Latar Route Grid bisa **Video Galeri**
    (`mp4box` demux + `VideoDecoder` + audio AAC/Opus `addAudioChunkRaw`, fallback `<video>` senyap),
    **Foto Galeri**, atau **Latar Gelap**; aksen Lime/Sunset/Putih; tema editorial Cream/Dark.
    `src/components/YearInSportVideoSheet.tsx` (portal `fixed z-[95]`, stage
    `config → rendering → done/error`) menyediakan preview `<canvas>` 9:16 dengan play/pause +
    scrubber, pemilih template/aksen/tema/latar, progress bar ekspor, lalu simpan/bagikan dengan alur
    yang sama seperti `HudVideoSheet` (chunked `Filesystem.writeFile/appendFile` →
    `saveMediaToGallery` → `Documents/ALLMOVA` → `Share.share`). Tombol **🎬 Buat Video Rekap**
    (badge PRO) ada di footer `YearInSportSheet` di samping Simpan/Bagikan. Tes:
    `npm run test:yearvideo`. OTA-safe: tanpa perubahan `android/`, `capacitor.config.ts`, atau
    dependency (`mp4box`/`mp4-muxer` sudah ada).
19. **Upgrade Editorial Journey → *3D Z-Depth Editorial*** — `yearVideoPlan.ts` kini juga menjadi
    model kedalaman murni: `editorialPerspective(depth)` memetakan `z` ke skala `1/z` + horizon
    (rute jauh naik ke atas), dan `buildEditorialFrames(plan, progress)` memberi tiap rute `z`
    virtual — rute mendatang `z > 1` kecil/tipis di belakang membentuk jaring, rute aktif `z ≈ 1`
    tajam, rute yang baru lewat `z < 1` membesar cepat (zoom past camera) dan memudar, lalu finale
    (75–100 %) menarik seluruh tumpukan ke depth yang rapi dengan sedikit *tilt*. `yearVideoExporter.ts`
    menggambar jaring itu dengan `quadraticCurveTo` antar titik tengah (polyline kini sampai **140**
    titik), tinta merah senada **`#D92B1B`** (opacity 0.25–0.45) pada tema Cream, *blur* `ctx.filter`
    untuk rute yang lewat (fallback stroke lebar transparan bila filter tak tersedia), glow +
    **titik ujung hitam solid** (putih di tema Dark) pada rute aktif dan rute terjauh di finale.
    Tata letak editorial diubah rata kiri: header `2026` monospace + bulan berjalan / `22 NOV, 20,4 KM`
    merah saat finale, baris milestone (judul bold + tanggal merah), hero KM besar + unit `km` merah,
    dan tiga kolom stat monospace (`N sesi`, `H jam`, `+E m elevasi`). Tes `npm run test:yearvideo`
    diperluas (frame aktif/future/passed/finale). OTA-safe: hanya JS/TS, tanpa `android/`,
    `capacitor.config.ts`, `package.json`, atau dependency baru.
20. **Upgrade Editorial Journey → Durasi Dinamis + *3D Weaving Thread* + Slow-Motion** —
    `yearVideoPlan.ts` menambah `computeEditorialDurationSec(routeCount)` (≈0.85 dtk/rute + 4 dtk
    finale, clamp **12–60 dtk**) dan `mapJourneyProgress(linearProgress, routeCount, milestoneIndices)`
    yang membalik profil kecepatan (puncak **2.2×** di sekitar rute milestone + *ease-out* di akhir)
    menjadi `routeCursor` `0 → routeCount - 1` yang selalu monotonik naik; `editorialSlotCursor`
    meregangkannya kembali ke slot penuh agar rute terakhir tetap kebagian layar. `yearVideoExporter.ts`
    memakai `resolveYearVideoDuration(template, routeCount)` untuk `exportYearVideoMp4` dan
    menggambar satu benang merah 3D (Catmull-Rom) yang meliuk menembus tiap rute (sudah **dihapus**
    di entri 21). `YearInSportVideoSheet`
    memakai durasi dinamis pada label template, scrubber, tombol ekspor, dan ringkasan selesai
    (`route-grid` tetap 12 dtk). Tes `npm run test:yearvideo` diperluas (clamp durasi, monotonisitas
    cursor, laju milestone lebih lambat). OTA-safe: hanya JS/TS, tanpa `android/`,
    `capacitor.config.ts`, `package.json`, atau dependency baru.
21. **Editorial Journey 3.0 — benang tambahan dihapus, rute GPS digambar progresif** —
    `yearVideoExporter.ts` tidak lagi punya *3D weaving thread* (tipe `EditorialThreadAnchor`,
    `threadCatmullRom`, `buildEditorialThread`, `drawEditorialThread`, konstanta `THREAD_*`, dan
    array `obstacles` ikut dihapus), jadi tidak ada garis buatan di luar polyline GPS user.
    `yearVideoPlan.ts` menambah `editorialRouteReveal(cursor, routeIndex) = clamp01(cursor - index)`:
    rute yang sedang fokus (`z ≈ 1`) digambar **0 → 100 %** mengikuti `routeCursor`, rute yang sudah
    lewat tetap penuh, dan rute mendatang masih kosong. Jaring jauh tetap ada sebagai *guide trace*
    polyline yang sama (tipis, `alpha × 0.7 × (1 − reveal)`) dan menghilang saat tinta mengisi rute,
    sehingga animasi menggambar tetap terbaca. Karena `reveal(i) = 1` tepat ketika
    `reveal(i + 1) = 0`, estafet antar rute rapat tanpa frame kosong: rute `i` langsung membesar +
    *blur* melewati kamera sementara `i + 1` mulai digambar. Kepala rute (`drawEditorialRouteHead`)
    memakai titik solid hitam (Cream) / putih (Dark) + halo radial. Durasi dinamis, slow-motion
    `mapJourneyProgress`, palet `#D92B1B`/`#A3E635`, tipografi rata kiri, dan finale 4 dtk tidak
    berubah. Tahun dengan satu rute memakai `gather` sebagai reveal karena `editorialSlotCursor`
    selalu `0`. Tes `npm run test:yearvideo` diperluas (reveal per slot, hand-off, monotonisitas,
    hanya satu rute yang setengah jadi). OTA-safe: hanya JS/TS, tanpa `android/`,
    `capacitor.config.ts`, `package.json`, atau dependency baru.
22. **Rekap 4 Periode (Full Year / Half Year / Quarter / Bulanan) — Rekap, Share Card, dan Video** —
    `yearSummary.ts` sekarang punya tipe tunggal `RecapPeriod` (`year` | `half` | `quarter` |
    `month`) plus helper murni `normalizeRecapPeriod` (menerima `year: number` lama → full year),
    `filterActivitiesByPeriod`, `getAvailableSubPeriods`, `formatPeriodLabel` (`2026`, `H1 2026`,
    `Q4 2026`, `DES 2026`, kompak `DES 26`), `formatSubPeriodLabel`, `makeRecapPeriod`, dan
    `defaultSubPeriod`. `computeYearSummary(activities, period)` mengembalikan `period` +
    `periodLabel` dan memfilter `monthlyBars` ke bulan-bulan periode. `buildYearVideoPlan`
    menerima periode yang sama (membawa `periodLabel`/`compactPeriodLabel`) dan menambah
    `formatEditorialRunningDate(plan, progress)` → `03 DES … 27 DES` untuk indikator Editorial
    Journey mode bulanan (mode lain tetap nama bulan). `YearInSportSheet` mendapatkan pemilih
    tahun adaptif (badge statis bila hanya satu tahun), segmented control 4 mode, baris pill
    sub-periode (disembunyikan untuk Full Year, redup/disabled bila kosong, otomatis memilih
    sub-periode terbaru yang berisi aktivitas), dan meneruskan periode ke Share Card + Video.
    `YearInSportVideoSheet` menerima `initialPeriod` (masih menerima `year`) dan punya pemilih
    periode ringkas di dalam modal. Route Grid memakai label periode di teks raksasa dengan
    auto-fit font hingga muat (`DES 26` versi kompak untuk bulanan); kartu Share menampilkan
    label periode menggantikan tahun statis. Tes `npm run test:yearsummary` dan
    `npm run test:yearvideo` diperluas (filter year/half/quarter/month, label, sub-periode, plan
    kuartal & bulanan, tanggal berjalan). OTA-safe: hanya JS/TS, tanpa `android/`,
    `capacitor.config.ts`, `package.json`, atau dependency baru.

23. **ALLMOVA Beacon (Live Location Sharing) — gratis untuk semua tier, di layar Record** —
    `src/lib/beaconService.ts` adalah lapisan data: `createBeaconToken` (16–20 alfanumerik URL-safe
    dengan rejection sampling), `downsampleLatLngPoints`/`downsampleTrackPoints`/
    `downsamplePlannedRoute` (maksimal **150** titik `[lat, lng]`, titik pertama & terakhir selalu
    dipertahankan, fix tidak valid dibuang, pembulatan 5 desimal) dan `buildBeaconShareUrl`
    (`${VITE_BEACON_BASE_URL || 'https://allmova.vercel.app/beacon'}?t=<token>`; ada fallback
    `NEXT_PUBLIC_BEACON_BASE_URL`). Tabel `public.live_beacons` (migrasi
    `20261228010000_live_beacons.sql`, RLS baca publik lewat token + tulis hanya pemilik) ditulis
    oleh `startBeaconSession` / `updateBeaconSession` / `finishBeaconSession`. Update posisi
    dibungkus `try/catch` senyap (blank spot gunung tidak boleh mengganggu rekaman) dan
    berikutnya memakai `upsert` dengan seluruh `track_points` yang terkumpul (auto catch-up),
    tetapi **INSERT awal tidak senyap**: user aktif dibaca dari `supabase.auth.getUser()` supaya
    `user_id` selalu sama dengan `auth.uid()` (syarat RLS), payload memakai kolom persis skema
    (`token`, `user_id`, `display_name`, `activity_type`, `status`, `lat`, `lng`, `speed_kmh`,
    `distance_m`, `duration_sec`, `battery_pct`, `track_points`, `planned_route`, `updated_at`,
    `expires_at`) plus posisi saat Start, dan kegagalan dikembalikan sebagai `{ error }`.
    `startBeaconSession` tanpa akun/login, tanpa konfigurasi Supabase, atau dengan INSERT yang
    ditolak tidak pernah memberi link palsu: `useBeacon.start()` hanya mengaktifkan status LIVE
    setelah baris itu benar-benar ada. `src/hooks/useBeacon.ts` dipasang di
    `AppShell` (bertahan saat pindah tab): pengiriman menempel pada callback GPS
    (`livePosition`) dengan throttle **18 detik** (`BEACON_UPDATE_INTERVAL_MS`), Pause/Auto-Pause
    → `status: 'paused'`, Resume → `active`, Finish disimpan → `finishBeaconSession`, serta
    `planned_route` disertakan saat mengikuti rute. `src/components/BeaconPanel.tsx` menampilkan
    toggle ringkas + badge **Gratis**, indikator LIVE/DIJEDA (titik hijau/merah berkedip), link,
    tombol **Bagikan via WhatsApp** (`https://wa.me/?text=…`) dan **Salin Link**, serta pesan
    error merah (`role="alert"`) saat Beacon gagal aktif — toggle kembali mati. OTA-safe:
    hanya JS/TS + migrasi SQL, tanpa `android/`, `capacitor.config.ts`, `package.json`, atau
    dependency baru. Tes: `node scripts/beacon.test.mjs` (token, downsampling, ukuran payload,
    URL, kolom + `user_id` = auth, start tanpa akun / INSERT gagal, catch-up, finish).

24. **Fase A — Navigasi Turn-by-Turn & Notifikasi Smartwatch** — `src/lib/guideRoute.ts` kini punya
    `RouteTurn` (`alongMeters`, `direction` `left|slight-left|right|slight-right|uturn|straight|arrive`,
    `instruction`, `streetName?`) dan `deriveTurnsFromCoordinates(coordinates)` untuk rute tanpa
    maneuvers (GPX/kurasi): bearing diukur pada jendela 18 m di kedua sisi tiap vertex, 25–45° =
    serong, 45–135° = belok, >135° = putar balik, dan dua kandidat berjarak < 50 m digabung ke yang
    lebih tajam. `guideRouteTurns(route)` memakai `route.turns` bila ada, kalau tidak men-derive
    sekali per objek rute (WeakMap). `computeGuideProgress` sekarang juga mengembalikan `nextTurn`,
    `nextTurnIndex`, dan `distanceToNextTurnMeters`. `src/lib/valhallaTurns.ts` memetakan
    `trip.legs[].maneuvers` (kode Valhalla → tipe ringkas; "continue straight"/"arrive" dibuang) dan
    meratakan `begin_shape_index` + panjang shape per leg menjadi satu sumbu `alongMeters`; hasilnya
    dibawa `fetchRoute` (`valhalla.ts`), `planRoute`/`planRouteSegment` (`routePlannerEngine.ts`) dan
    `PlannedSegment.turns` (`routeSegments.ts`). `src/lib/turnNotifications.ts` adalah lapisan jam:
    channel `allmova_navigation_turns` (importance HIGH/4 agar di-mirror ke Wear OS/Garmin/Amazfit/
    Huawei/Mi Band), **satu** `TURN_NOTIFICATION_ID` (44001) supaya kartu baru menggantikan yang
    lama, dan state machine murni `advanceTurnNotifications`: ambang adaptif (`TURN_TRIGGER_METERS`:
    cycling 150 m/30 m, run/walk/hike 50 m/15 m), maksimal **2 notifikasi per belokan** (approach → execute, tidak pernah
    diulang), `⚠️ Keluar Jalur` dibatasi `TURN_OFF_ROUTE_COOLDOWN_MS` 60 detik, dan
    `✓ Kembali ke Rute` selalu diumumkan. Format kartu: `↱ 150m • Belok Kanan` +
    `Jl. Cibeureum • Sisa 6,4 km`. `useGuideProgress` menerima opsi
    `{ activityType, smartwatchEnabled }`, mereset tracker per sesi, menyiapkan channel/izin, dan
    memanggil `routeVoice.announceTurnCue` (tombol mute lama tetap menang). `GuideHud` menampilkan
    banner belokan berikutnya + toggle **Watch** (`allmova_smartwatch_turns`, default aktif); semua
    panggilan native no-op di web. OTA-safe: JS/TS saja, tanpa `android/`, `capacitor.config.ts`,
    atau `package.json`. Tes: `node scripts/turn-navigation.test.mjs`.

25. **Fase B — Mesin Turn-by-Turn Native (Layar Mati), Notifikasi Smartwatch & TTS Bahasa
    Indonesia** — `android/.../NavigationEngine.java` (murni, tanpa API Android) memproyeksikan
    setiap fix ke polyline rute: `alongMeters`/`remainingMeters`/`distanceToRouteMeters`, histeresis
    off-route **45 m masuk / 35 m kembali**, tiba **< 30 m** dari titik akhir, cooldown off-route
    **60 detik**, dan pemicu adaptif **150/30 m (sepeda)** serta **50/15 m (run/walk/hike)** dengan
    maksimal **2 pemicu per belokan** (approach → execute lewat `announcedStage` per indeks
    belokan). `AllmovaTrackingService` menyimpan state rute (`coordinates` `[lat, lng]`, `turns`,
    `activityType`, `notificationsEnabled`, `voiceEnabled`) yang dikirim web lewat plugin dan
    bertahan sebelum service hidup (`pendingRouteJson` + `applyPendingNavigation()` di
    `onCreate`/`onStartCommand`); `handleNavigation()` menjalankan mesin untuk setiap fix lalu
    memposting kartu di channel **terpisah** `allmova_navigation_turns` **IMPORTANCE_HIGH**
    (`allmova_tracking_channel` tetap LOW) dengan **id tetap 1002**, sehingga kartu baru
    menggantikan yang lama dan otomatis di-mirror + bergetar di jam. Judul
    `↱ 150m • Belok Kanan` / `⚠️ Keluar Jalur` / `✓ Kembali ke Rute` / `✓ Tiba di Tujuan`, isi
    `Jl. Cibeureum • Sisa 6.4 km`. TTS memakai `android.speech.tts.TextToSpeech` bawaan (tanpa
    dependency baru) dengan `new Locale("id", "ID")` (fallback locale default bila `id-ID` tidak
    ada), `AudioAttributes` `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`, `QUEUE_FLUSH`, serta
    `stop()`/`shutdown()` rapi di `clearNavigation()`/`onDestroy()`. Jembatan:
    `AllmovaTrackingPlugin.hasNativeNavigation`, `setNavigationRoute`, `clearNavigationRoute`,
    `updateNavigationPrefs` dicerminkan `src/lib/nativeTrackingService.ts` dengan *feature-detect*
    aman (`catch → false`); payload dibangun `src/lib/nativeNavigation.ts` (murni & teruji).
    `useGuideProgress` mengirim rute + toggle ke service native dan **mematikan pemicu
    notifikasi/suara JS** saat `hasNativeNavigation()` benar (banner `GuideHud` tetap dari progres
    JS), dan tetap memakai fallback Fase A di APK lama/web. **Wajib build APK baru** (perubahan
    `android/`). Tes: `npm run test:native-nav`.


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
| Aplikasi force close saat startup setelah Fase 2 | `PushNotifications.register()` memanggil `FirebaseMessaging.getInstance()` tanpa `google-services.json` → `IllegalStateException` di thread plugin Capacitor, dilempar ulang sebagai `RuntimeException` (tidak bisa ditangkap JS) | Guard native `isFirebaseConfigured` (resource **dan** `FirebaseApp.getApps()`), lalu registrasi lewat wrapper native `registerForPush` yang menangkap `Throwable` dan `call.reject()`. |
| Notifikasi navigasi tidak muncul di jam | Channel `IMPORTANCE_DEFAULT` tidak di-mirror ke wearable | Channel khusus `allmova_navigation_turns` dengan **importance 4 (HIGH)** + satu id notifikasi tetap agar kartu baru menggantikan lama. |
| Notifikasi belokan beruntun / getar terus saat berhenti di pinggir | Tidak ada anti-spam | `advanceTurnNotifications`: maksimal **2 notifikasi per belokan** dan **cooldown 60 detik** untuk `Keluar Jalur`. |
| Ikon launcher hanya latar gelap + pendaran, huruf "A" hilang | Bitmap `ic_launcher_foreground.png` diletakkan di `mipmap-anydpi-v26` → aapt menyimpannya dengan **`DENSITY_ANY` (0xFFFE)** dan loader memakai nilai itu sebagai `BitmapFactory.inDensity`, jadi mark digambar ~0,6 % ukuran | Foreground **hanya** di `mipmap-{mdpi…xxxhdpi}`; `anydpi-v26` khusus XML adaptive-icon. `npm run test:icons` menolak bitmap di `anydpi` dan memeriksa mark benar-benar tergambar di tengah. |
| Navigasi mati saat layar mati / HP di kantong | WebView di-throttle → `setInterval` dan callback GPS JS berhenti, jadi notifikasi belokan & suara tidak pernah jalan | Mesin navigasi dipindah ke **foreground service native** (`NavigationEngine` + `handleNavigation`) yang menumpang fix GPS service; JS hanya mengirim rute lalu mematikan pemicunya sendiri (`hasNativeNavigation()`), jadi tidak ada notifikasi/suara ganda saat layar menyala. |
| `gradlew` tidak bisa dipakai di lingkungan tanpa Android SDK | Gradle 8.2.1 butuh JDK 17 dan unduhan SDK besar | Verifikasi Java tetap bisa: `javac` semua `android/.../*.java` melawan `android.jar` API 35 + `androidx.core`/`play-services-*`, dengan stub `com.getcapacitor` + `R`. `NavigationEngine` (tanpa API Android) juga dijalankan langsung untuk menguji ambang belokan/off-route. |

**Aturan proses:** bila PR menyentuh `android/`, **wajib** jalankan
`./gradlew compileReleaseJavaWithJavac` sebelum membuka PR agar Java terkompilasi (bila Gradle/SDK
tidak tersedia, minimal `javac` seluruh `android/.../*.java` melawan `android.jar` — lihat baris
pelajaran di atas). Perubahan yang hanya menyentuh `src/` cukup dirilis via OTA (lihat
[ARCHITECTURE_AND_STACK.md §7](./ARCHITECTURE_AND_STACK.md#7-alur-rilis-ota-vs-build-apk-baru)).

## 3. Status Saat Ini & Fokus Berikutnya

- **Status:** `main` hijau; seluruh fitur di [PRD.md](./PRD.md) sudah terimplementasi. Dokumentasi
  (`docs/`) baru disinkronkan penuh dengan kode per 30 November 2026 (termasuk Fase B navigasi native).
- **Fokus terdekat:** verifikasi lapangan APK baru — rekam di kantong jaket dengan layar mati sambil
  mengikuti rute (notifikasi belokan di jam, TTS Bahasa Indonesia, off-route/arrived), lalu
  bandingkan langsung dengan Strava (akurasi track, jarak, elevasi, konsumsi baterai, perilaku
  auto-pause/resume).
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
| Navigasi belokan & jam | `src/lib/guideRoute.ts`, `src/lib/valhallaTurns.ts`, `src/lib/turnNotifications.ts`, `src/hooks/useGuideProgress.ts`, `src/lib/routeVoice.ts`, `src/lib/nativeNavigation.ts` |
| Navigasi native (layar mati) | `android/.../NavigationEngine.java`, `android/.../AllmovaTrackingService.java`, `android/.../AllmovaTrackingPlugin.java`, `src/lib/nativeTrackingService.ts` |
| Beacon (berbagi lokasi) | `src/lib/beaconService.ts`, `src/hooks/useBeacon.ts`, `src/components/BeaconPanel.tsx` |
| Rekap tahunan & video | `src/lib/yearSummary.ts`, `src/components/YearInSportSheet.tsx`, `src/lib/yearVideoPlan.ts`, `src/lib/yearVideoExporter.ts`, `src/components/YearInSportVideoSheet.tsx` |
| OTA | `src/lib/otaUpdater.ts`, `src/components/OtaUpdateManager.tsx` |
| Native | `android/app/src/main/java/com/allmova/app/*.java` |
| DB | `supabase/migrations/*.sql` |
| CI | `.github/workflows/*.yml` |
