# ARSITEKTUR & TECH STACK — ALLMOVA

> Status: sinkron dengan implementasi `main` per **30 November 2026**.
> Dokumen terkait: [PRD.md](./PRD.md) · [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md) · [UX_AND_DESIGN.md](./UX_AND_DESIGN.md) · [MEMORY.md](./MEMORY.md).

---

## 1. Gambaran Umum

ALLMOVA adalah aplikasi web **Next.js 14 (App Router)** yang di-*export* statis (`output: 'export'`)
lalu dibungkus **Capacitor 6** menjadi aplikasi Android. Lapisan web menangani UI, peta, dan logika
perekaman/filter; lapisan **native Java** menangani GPS latar belakang dan penulisan file/galeri.
Backend memakai **Supabase** (PostgreSQL + PostGIS + Auth + Storage + Realtime). CI/CD memakai
**GitHub Actions** untuk membangun APK dan memublikasikan bundle OTA.

```
┌──────────────────────────── Android APK (Capacitor) ────────────────────────────┐
│  WebView (Next.js static export di out/)          Native Java (com.allmova.app)    │
│  ┌──────────────────────────────────────────┐    ┌──────────────────────────────┐ │
│  │ AppShell / MapView / FlyoverMap (MapLibre)│    │ MainActivity                  │ │
│  │ RecordOverlay / Activities / Profile      │◄──►│ AllmovaTrackingPlugin (bridge)│ │
│  │ hooks: useActivityRecorder                │    │ AllmovaTrackingService (FGS)  │ │
│  │ lib: gpsFilter, recordingClock, otaUpdater│    │ GpsFixBuffer (.jsonl)         │ │
│  └──────────────────────────────────────────┘    └──────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────────────┘
             │ HTTPS                                   │ FusedLocationProviderClient
             ▼                                         ▼
   Supabase (Postgres/PostGIS/Auth/Storage)      Google Play Services Location
```

## 2. Tech Stack Aktual

### 2.1 Frontend
| Lapisan | Teknologi |
| --- | --- |
| Framework | Next.js **14.2.15** (App Router), `output: 'export'`, `images.unoptimized: true` |
| Bahasa | TypeScript **5** |
| UI | React **18.3.1**, Tailwind CSS **3.4.1**, `lucide-react` **0.453.0** |
| Peta | **MapLibre GL JS 4.7.1** |
| Geo-math | **@turf/turf 7.1.0** (jarak, interpolasi, bearing look-ahead) |
| Video | **mp4-muxer 5.2.2** (ekspor flyover MP4) |
| Font | Plus Jakarta Sans (via CSS variable `--font-plus-jakarta`) |

### 2.2 Sumber Peta & Terrain (aktual di kode)
Ada **dua provider** peta (`mapProvider.ts`): `opendata` (default, "OpenMap") dan `maptiler`
(Pro, dibuka dengan PIN). Gaya peta diatur di `mapStyle.ts`.

| Provider | Basemap | DEM / Terrain |
| --- | --- | --- |
| **opendata** (default) | Gaya vektor **OpenFreeMap Liberty** (`https://tiles.openfreemap.org/styles/liberty`). Varian satelit = citra **Esri World Imagery** + layer jalan/label Liberty ditumpuk transparan. | **AWS Terrain Tiles** `terrarium` (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`) |
| **maptiler** (Pro) | `outdoor-v2` dan `hybrid` MapTiler (`api.maptiler.com/maps/...`) | **MapTiler terrain-rgb-v2** (`tiles/terrain-rgb-v2/tiles.json`) |

- `TERRAIN_EXAGGERATION = 1.5`, hillshade lembut ditambahkan pada `style.load` (karena `setStyle`
  membuang terrain/hillshade).
- Tanpa `NEXT_PUBLIC_MAPTILER_KEY`, gaya MapTiler jatuh ke `FALLBACK_STYLE` (background gelap datar);
  rute tetap tampil, terrain tidak.
- `mapSky.ts` menambahkan gradasi langit biru + kabut horizon agar puncak tidak menempel di void hitam.
- Tombol `Layers` (**Gaya Satelit** / **Gaya Outdoor**) mengganti layer lewat `resolveMapStyle`:
  ada di `MapView` (Routes dan Record) dan `ActivityDetail` (Activities, satelit khusus Pro).
  Flyover memakai `FlyoverMap.setMapStyle`, jadi Video Export mengikuti layer yang dipilih.
  Poster Peta 3D (`sharePoster.ts`) selalu memakai `initialMapStyle(provider)` (Outdoor).

### 2.3 Routing, Geocoding, Elevasi, Cuaca
| Fungsi | Sumber | Catatan |
| --- | --- | --- |
| Routing `snap` | **Valhalla** (`valhalla1.openstreetmap.de`) → fallback **OSRM** (`router.project-osrm.org`) → fallback geodesik | `planRouteSegment(from, to, sportMode, routingMode)` di `routePlannerEngine.ts` merencanakan **satu segmen**; `routeSegments.ts` menyimpan mode per segmen (`snap`/`straight`) sehingga toggle tidak menimpa segmen lama. `straight`/`offtrail` melewati router. Guard switchback: snap `>4×` jarak lurus **dan** `>1.500 m` lebih panjang → garis lurus. Hike memakai jarak 3D `sqrt(Δd²+Δz²)` (noise 1,5 m) dan **Naismith** 4,5 km/j + 10 mnt/100 m gain. |
| Geocoding | **Photon** (`photon.komoot.io`, bbox Indonesia + bias pusat peta, 6 s timeout) → fallback **Nominatim** (`countrycodes=id`, `accept-language=id`) | `geocoding.ts`; parsing koordinat/link Google Maps + normalisasi singkatan di `placeSearch.ts` |
| Elevasi rute | **Open-Meteo** (≤ 80 sampel) | Elevasi 0 saat offline |
| Cuaca aktivitas | **Open-Meteo** forecast + archive | `weatherService.ts` |

### 2.4 Mobile & Native
| Komponen | Teknologi |
| --- | --- |
| Wrapper | Capacitor **6** (`@capacitor/core`, `android`, `app`, `browser`, `filesystem`, `share`) |
| GPS fallback | `@capacitor-community/background-geolocation` **1.2.24** (hanya untuk APK lama tanpa mesin native) |
| OTA | `@capgo/capacitor-updater` **6.53.0** (`autoUpdate: false`) |
| Native Android | Java, **`play-services-location:21.3.0`** (`FusedLocationProviderClient`) |
| Gradle/AGP | Gradle **8.2.1** / AGP **8.2.1**, `compileSdk 35`, `minSdk 23`, `targetSdk 34` |

### 2.5 Backend & Infrastruktur
| Komponen | Teknologi |
| --- | --- |
| Database | **Supabase Postgres** + ekstensi **PostGIS** |
| Auth | Supabase Auth (email/password + Google SSO via deep link `com.allmova.app://login-callback`) |
| Storage | Bucket publik `ota-updates` (manifest + bundle OTA) |
| Realtime | `postgres_changes` pada `profiles` (deteksi perangkat lain login) |
| CI/CD | **GitHub Actions**: `build-apk.yml`, `security-audit.yml`, `supabase-keepalive.yml`, `generate-keystore.yml` |

### 2.6 Peta Offline (PRO)
| Lapisan | Implementasi |
| --- | --- |
| Penyimpanan native | `@capacitor/filesystem` → `Directory.Data/offline-maps/{regionId}/tiles|assets/...` + indeks `offline-maps/regions.json` |
| Fallback web / APK lama | **IndexedDB** (`allmova-offline-maps`), dipakai bila plugin Filesystem tidak tersedia |
| Kalkulasi tile | `tileMath.ts` — bbox & koridor rute (buffer ±1,5 km), deduplikasi, batas 3.000 tile, estimasi ukuran |
| Mesin unduh | `offlineMaps.ts` — style/TileJSON/glyph/sprite/terrain + tile, 5 request paralel, retry 2×, progres & AbortSignal |
| Penyajian offline | protokol `allmova://` (`maplibregl.addProtocol`) + `transformRequest` untuk `Tile`/`Glyph`/`Sprite*`/`Source`/`Style`; lokal dulu, lalu jaringan |
| Gerbang PRO | `offlineAccess.ts` + `useAuth().isPro` (PRO & PRO Trial); FREE diarahkan ke paywall |

## 3. Alur Mesin Perekaman GPS

Diagram berikut menggambarkan satu fix GPS dari chip sampai UI Record.

```mermaid
flowchart TD
    A["FusedLocationProviderClient<br/>PRIORITY_HIGH_ACCURACY<br/>1 s / fastest 500 ms / batch 0"]
    B["AllmovaTrackingService<br/>PARTIAL_WAKE_LOCK + notifikasi persisten<br/>(foreground service type=location)"]
    C["GpsFixBuffer<br/>allmova_gps_buffer.jsonl<br/>(cap 60k, indeks monoton 'i')"]
    D["AllmovaTrackingPlugin<br/>getBufferedFixes({ since })<br/>drain inkremental + event 'location'"]
    E["gpsFilter.ts<br/>Accuracy Gate ≤ 50 m<br/>gap-safe spike rejection dt ≤ 15 s<br/>EMA smoothing α 0.25–0.95<br/>elevation deadband 2.5 m"]
    F["recordingClock.ts<br/>active = now − startedAt − pausedMs<br/>(wall-clock, tahan freeze)"]
    G["UI Record (HUD)<br/>durasi · jarak · kecepatan/pace · elevasi · garis live"]
    H["cleanupRecordedPolyline<br/>collapse tail 45 s/12 m + RDP 1.5 m<br/>saat Selesai & Simpan"]

    A --> B --> C --> D --> E --> G
    D --> E
    E --> F --> G
    G -->|Selesai & Simpan| H
```

### 3.1 Detail tiap tahap
1. **FusedLocationProviderClient** — mesin yang sama dengan Strava; menggabungkan GPS/Wi-Fi/seluler,
   tetap hidup saat layar mati, dan turun ke network provider alih-alih diam. Callback berjalan di
   `HandlerThread` khusus agar penulisan buffer tidak memblokir main thread.
2. **AllmovaTrackingService** — foreground service (`allmova_tracking_channel`, id 1001) yang
   memegang `PARTIAL_WAKE_LOCK` sepanjang rekaman dan membangun notifikasi persisten. Fix cache
   (> 30 s) dan akurasi > 100 m dibuang sebelum di-buffer.
3. **GpsFixBuffer** — menyimpan setiap fix di memori (cap 60.000) **dan** append ke
   `filesDir/allmova_gps_buffer.jsonl`, sehingga WebView yang di-throttle atau proses yang mati tidak
   kehilangan track. Timestamp non-increasing ditolak untuk mencegah duplikasi antar-provider.
4. **AllmovaTrackingPlugin** — jembatan JS. `getBufferedFixes({ since })` mengalirkan fix baru
   berdasarkan indeks monoton; event `location` menyiarkan fix live ke WebView yang sedang bangun.
   `clearFixBuffer` mengosongkan saat Start dan setelah simpan.
5. **gpsFilter.ts** — pipeline filter:
   - **Accuracy gate** `GPS_ACCURACY_LIMIT_METERS = 50` (fix 30–45 m dari kantong tetap diterima).
   - **Gap-safe spike rejection**: hanya bila `dt ≤ 15 s`; limit kecepatan 90 km/j (sepeda),
     35 (lari), 20 (jalan/hike). Celah > 15 s dianggap sinyal hilang → fix pertama diterima apa
     adanya sebagai referensi baru (tidak ada gerbang lateral/drift yang memblokir fix berurutan).
   - **EMA** berbobot akurasi (α 0.25–0.95) mengikuti tikungan namun menghaluskan fix kantong.
   - **Elevasi**: rata-rata 5 fix + `smoothedElevationGain` dengan *deadband* 2.5 m.
   - Kecepatan instan diambil dari Doppler, atau pergeseran neto (min jendela 1.5 s & 3 s) saat
     `speed` `null`/0 — dipakai Auto-Pause.
6. **recordingClock.ts** — model durasi berbasis *wall-clock*: `setInterval` dibekukan saat WebView
   di background, sehingga semua durasi diturunkan dari timestamp. `restoreFrom` membangun ulang
   sesi dari `startedAt + activeMs`; jam mundur tidak pernah menghasilkan durasi negatif.
7. **UI Record** — HUD dan tombol Start/Pause/Resume/Finish; saat *Selesai & Simpan*,
   `cleanupRecordedPolyline` merapikan polyline sebelum disimpan ke `activities`.

### 3.2 Auto-Pause / Auto-Resume
- `createAutoPauseTracker` adalah *state machine* murni: `moving → holding → paused` setelah
  5 detik di bawah ambang, kembali `moving` saat melewati ambang + 1 km/j.
- `useActivityRecorder` memegang fase `auto-paused`: clock dijeda, tetapi watcher, foreground
  service, dan wake lock **tetap** berjalan agar fix berikutnya bisa melanjutkan sesi.
- Fix yang datang saat *idle* (preview) atau *pause manual* **tidak** masuk filter; fix saat
  *auto-paused* selalu masuk agar state machine bisa bangun kembali.

## 4. Arsitektur Frontend

- **`AppShell.tsx`** — tab state (`routes`/`record`/`activities`) + komposisi overlay. Peta tetap
  ter-mount lintas tab; prop `active` hanya mengatur interaktivitas.
  - `AuthProvider` → `AnnouncementsProvider` → `AuthGate` → `GuideRouteProvider` → `TrackerApp`.
  - `notifyAppReady()` dipanggil saat modul dimuat (sebelum React render) agar crash di layar mana
    pun tidak memicu auto-rollback capgo.
- **`useActivityRecorder.ts`** — mesin perekaman: filter, clock, auto-pause, drain buffer native,
  persist sesi, dan pemulihan.
- **`useFlyoverPlayback.ts`** — driver `requestAnimationFrame`; pembaruan peta tiap frame, state
  React (HUD/scrubber) di-throttle ~16 Hz.
- **`routeMilestones.ts` + `FlyoverMap`/`flyoverExporter`** — pin kilometer adaptif: interval
  ditentukan panjang rute, posisi `[lng, lat]`/`progress` diinterpolasi di sepanjang segmen
  polyline, dan pin `< 150 m` dari finish dibuang. Live 3D memproyeksikan pin aktif tiap frame
  (`map.project`) ke kapsul HTML; Video Export menggambar kapsul yang sama ke kanvas MP4, jadi
  pratinjau dan hasil ekspor identik.
- **`useRouteBuilder.ts` + `routeSegments.ts`** — planner hybrid: `SegmentPlanState` menyimpan
  waypoint, mode per segmen, dan geometri segmen yang sudah dihitung; menambah waypoint hanya
  merencanakan segmen baru (`planRouteSegment`), Undo memotong satu waypoint + satu segmen.
  `MapView` menerima `routeSegments` dan menggambar segmen `snap` solid serta `straight`
  putus-putus. Ringkasan Hike memakai jarak 3D + Naismith.
- **`FlyoverMap.tsx`** — handle imperatif `applyFrame`; memegang map, marker, garis dasar, dan
  gradient reveal progresif. `captureFrame()` menyalin buffer WebGL ke canvas 2D untuk poster.
- **`mapStyleSanitizer.ts`** — menetralkan basemap untuk sepeda/lari/jalan; mode `hike` menambahkan
  path/footway/track/steps amber, mempertahankan label puncak/camp/spring, dan menaikkan hillshade.
- **`OfflineMapSheet.tsx` + `useOfflineMaps.ts`** — manager Peta Offline (portal `z-[9999]`):
  estimasi, progres, Batal, daftar area tersimpan. Entry point dari chip peta, guide route, dan
  Detail Rute. `offlineMapStorage.ts` memilih Filesystem native atau IndexedDB; `offlineMaps.ts`
  mendaftarkan protokol `allmova://` yang menyajikan tile lokal sebelum jaringan.

## 5. Arsitektur Native Android

| File | Tanggung jawab |
| --- | --- |
| `MainActivity.java` | Mendaftarkan `AllmovaTrackingPlugin` sebelum `super.onCreate`. |
| `AllmovaTrackingPlugin.java` | Bridge: `startTrackingService`/`stopTrackingService`, `hasRecordingEngine`, `getBufferedFixes`, `clearFixBuffer`, `hasNativeNavigation`, `setNavigationRoute`, `clearNavigationRoute`, `updateNavigationPrefs`, `saveMediaToGallery`, `saveFileToDownloads`, `openExternalUrl`. Meminta izin lokasi (dan `POST_NOTIFICATIONS` API 33+) sebelum `startForegroundService`. |
| `AllmovaTrackingService.java` | Foreground service + `FusedLocationProviderClient` + `PARTIAL_WAKE_LOCK` + notifikasi persisten (`allmova_tracking_channel`, id 1001). Menyimpan state rute navigasi dan menjalankan `NavigationEngine` pada setiap fix; memposting kartu belokan di channel HIGH `allmova_navigation_turns` (id tetap 1002) dan mengucapkan panduan lewat TTS. |
| `NavigationEngine.java` | Matematika navigasi murni (tanpa API Android): proyeksi fix ke polyline, histeresis off-route 45/35 m, tiba < 30 m, cooldown 60 s, pemicu adaptif 150/30 m (sepeda) & 50/15 m (run/walk/hike), maksimal 2 pemicu per belokan, teks kartu jam dan kalimat TTS. |
| `GpsFixBuffer.java` | Buffer in-memory + JSONL di `filesDir`, indeks monoton, cap 60k, trim/clear. |

### 5.1 Backward-compatibility: `hasRecordingEngine()`
APK lama (dibangun sebelum mesin native ada) tidak menjawab `hasRecordingEngine()`. Helper web
`hasNativeRecordingEngine()` (`nativeTrackingService.ts`) mengembalikan `false` bila bridge tidak
merespons, dan `useActivityRecorder` lalu jatuh ke watcher `@capacitor-community/background-geolocation`.
Dengan begitu bundle OTA baru tetap berjalan di APK lama tanpa crash, hanya tanpa buffer native.

### 5.2 Navigasi native saat layar mati (Fase B)

WebView yang di-throttle tidak bisa memicu notifikasi/suara tepat waktu, jadi mesin navigasi
dipindahkan ke foreground service dan web hanya mengirim data rute:

```mermaid
flowchart LR
    A["useGuideProgress<br/>buildNativeNavigationPayload()"] -->|"setNavigationRoute({coords,turns,prefs})"| B["AllmovaTrackingPlugin"]
    B --> C["AllmovaTrackingService<br/>pendingRouteJson + applyPendingNavigation()"]
    C --> D["NavigationEngine.Session.onFix()<br/>proyeksi · off-route 45/35 m · tiba 30 m<br/>150/30 m (sepeda) · 50/15 m (kaki)"]
    D --> E["NotificationManager.notify(1002)<br/>channel HIGH allmova_navigation_turns"]
    D --> F["TextToSpeech id-ID<br/>USAGE_ASSISTANCE_NAVIGATION_GUIDANCE"]
    E --> G["Smartwatch (Wear OS/Garmin/Amazfit)"]
    A -.->|"hasNativeNavigation() == true → JS diam"| H["Pemicu JS Fase A"]
```

- `hasNativeNavigation()` di-*feature-detect*: APK lama menolak panggilan → `false` → `useGuideProgress`
  tetap memakai `advanceTurnNotifications` + `routeVoice` seperti Fase A. Di APK baru kedua pemicu JS
  dimatikan agar tidak ada notifikasi/suara ganda, tetapi banner `GuideHud` tetap diperbarui dari
  progres JS.
- Channel `allmova_navigation_turns` **terpisah** dari `allmova_tracking_channel` (yang tetap
  `IMPORTANCE_LOW`): hanya channel HIGH yang di-mirror ke jam dan bergetar. Id notifikasi tetap
  `1002` sehingga kartu berikutnya menggantikan yang lama, dan `clearNavigationRoute()`
  (atau `stopTrackingService` → `onDestroy`) membatalkannya.
- TTS memakai `android.speech.tts.TextToSpeech` bawaan (tanpa dependency baru), `Locale("id", "ID")`
  dengan fallback locale default, `QUEUE_FLUSH`, lalu `stop()`/`shutdown()` di `onDestroy()`.
- Rute tetap tersimpan di service sebelum recording dimulai, jadi urutan "pilih rute → Start" tidak
  kehilangan data. Semua konstanta ambang ada di `NavigationEngine` dan dijaga
  `npm run test:native-nav`.

## 6. Alur Data & Keamanan

- **Auth**: email/password + Google SSO (PKCE atau implicit) lewat deep link. Klaim perangkat
  (`claim_active_device`) hanya dijalankan pada login sungguhan, bukan saat Supabase memulihkan
  sesi tersimpan.
- **Plan**: `planState.ts` adalah satu-satunya resolver; baris `profiles` dan verdict RPC selalu
  digabung (promosi menang; tanggal verdict diutamakan). Lihat [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md).
- **RLS**: setiap baca/tulis `activities`, `profiles`, `saved_routes` dibatasi `auth.uid()`.
  Konten editorial (`announcements`, `curated_routes`) hanya-baca publik untuk baris aktif; penulisan
  hanya lewat service role dari panel admin.

## 7. Alur Rilis: OTA vs Build APK Baru

### 7.1 Batas tegas

| Perubahan | Rilis cukup via **OTA** | Wajib **Build APK baru** |
| --- | --- | --- |
| Kode **JS/TS/CSS** di `src/` (UI, logika, filter, flyover, share card) | ✅ | — |
| Mengubah **`android/`** (Java, `build.gradle`, `AndroidManifest.xml`, plugin native baru) | ❌ | ✅ |
| Menambah/mengubah **dependensi native Capacitor** | ❌ | ✅ |
| Menambah permission / `foregroundServiceType` | ❌ | ✅ |
| Mengubah `versionName` / `minSdk` / `compileSdk` | ❌ | ✅ |

**Aturan praktis:** jika perubahan **hanya** menyentuh `src/` (dan aset web), cukup rilis OTA. Jika
menyentuh `android/` atau plugin native, **wajib** build APK baru dan naikkan `versionName` di
`android/app/build.gradle` (baris `versionName "1.2.<run>"`). Sebelum membuka PR yang menyentuh
`android/`, jalankan `./gradlew compileReleaseJavaWithJavac` untuk memastikan Java terkompilasi.

### 7.2 Mekanisme OTA
1. **CI** (`.github/workflows/build-apk.yml`, pada push ke `main`):
   - `npm run build` → `out/`.
   - Zip `out/` menjadi `allmova-ota-1.3.<run>.zip` (dengan `index.html` diverifikasi di root zip).
   - Hitung **SHA-256** zip → `checksum`.
   - Tulis `version.json` (`otaVersion: 1.3.<run>`, `buildNumber`, `minNativeVersion: 1.2.0`,
     `url`, `checksum`, `apkUrl`, `releaseNotes`).
   - Upload zip + `version.json` ke bucket Supabase `ota-updates` (`x-upsert: true`,
     `cache-control: max-age=0`), **zip dulu baru manifest** (klien tidak boleh melihat manifest
     sebelum bundle ada).
   - Verifikasi publik: baca ulang manifest & zip, cocokkan checksum + `index.html` di root.
2. **Klien** (`otaUpdater.ts`):
   - `notifyAppReady()` di load modul.
   - `checkOtaUpdate()`: baca manifest (via `CapacitorHttp` + cache-bust `?t=`) → gerbang
     `minNativeVersion` terhadap versi APK nyata (`CapacitorUpdater.current().native`) → unduh
     bundle **dengan checksum** (capgo 6.53.0 menolak unduhan tanpa SHA-256) → tawarkan reload.
   - Bundle yang gagal boot dua kali diingat (`allmova_ota_rejected_version`) dan dilewati.
   - Semua panggilan jaringan gagal senyap agar start offline tetap jalan.

### 7.3 Mekanisme APK
- `npm run build` → `npx cap sync android` → `./gradlew assembleRelease` (atau `assembleDebug`
  bila keystore tidak ada).
- Artefak `tracker-3d-apk` diunggah sebagai artifact; salinan `allmova-latest.apk` dimirror ke
  release `ota-latest` sebagai kanal cadangan.
- `minNativeVersion` di manifest OTA harus dinaikkan **bersamaan** dengan APK baru bila bundle
  mulai butuh kode native baru; menaikkannya akan mengunci APK lama.

### 7.4 Diagram alur OTA
```mermaid
flowchart LR
    Dev["push ke main"] --> CI["build-apk.yml<br/>build out/ → zip → sha256 → version.json"]
    CI --> Upload["Upload ke Supabase Storage<br/>bucket ota-updates"]
    Upload --> Verify["Verifikasi publik<br/>checksum + index.html di root"]
    App["Aplikasi Android"] -->|"Cek Pembaruan / launch"| Manifest["GET version.json?t=..."]
    Manifest --> Gate{"native ≥ minNativeVersion?"}
    Gate -->|Tidak| APK["Arahkan unduh APK baru"]
    Gate -->|Ya| Download["CapacitorUpdater.download(url, checksum)"]
    Download --> Apply["set() → reload WebView"]
```

## 8. CI/CD & Workflow

| Workflow | Trigger | Fungsi |
| --- | --- | --- |
| `build-apk.yml` | push `main`, manual | Build web + APK, paket & publikasi OTA ke Supabase Storage, mirror release `ota-latest`. |
| `security-audit.yml` | PR ke `main`, manual | gitleaks + semgrep + `npm audit`; mobsfscan; apkleaks/aapt2/apksigner (manual). Hanya kebocoran kredensial fatal yang menggagalkan. |
| `supabase-keepalive.yml` | cron tiap 3 hari | Ping REST `activities` agar project Supabase tidak di-pause. |
| `generate-keystore.yml` | manual | Membuat keystore release + base64 untuk secret `ANDROID_KEYSTORE_BASE64`. |

## 9. Pengujian

```bash
npm run test:subscription   # plan state + parsing timestamp Postgres
npm run test:gpx            # parser + generator GPX
npm run test:ota            # jalur unduh OTA
npm run test:gps            # filter, gate 50 m, spike gap-safe, wall-clock, auto-pause
npm run test:power          # clamp estimasi power + penanganan gap/spike
npm run test:announcements  # mapping data lonceng + badge unread
npm run test:offline        # tile bbox/koridor, deduplikasi, estimasi, batas, PRO gate
npm run test:place          # parsing koordinat/link Maps, singkatan alamat, jarak
npm test                    # semuanya
```

Semua tes men-transpile `src/lib/*.ts` asli dan hanya menyentuh batas platform (factory Supabase /
bridge Capacitor). Tes GPX tidak butuh stub karena parser sengaja menghindari `DOMParser`.
