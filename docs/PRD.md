# PRODUCT REQUIREMENTS DOCUMENT (PRD) — ALLMOVA

> Dokumen ini adalah sumber kebenaran untuk **produk** (fitur, target pengguna, langganan, roadmap).
> Status: sinkron dengan implementasi `main` per **30 November 2026**.
> Dokumen teknis terkait: [ARCHITECTURE_AND_STACK.md](./ARCHITECTURE_AND_STACK.md) · [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md) · [UX_AND_DESIGN.md](./UX_AND_DESIGN.md) · [MEMORY.md](./MEMORY.md).

---

## 1. Ringkasan Produk

**ALLMOVA** adalah aplikasi pelacak aktivitas olahraga 3D untuk Android (dibungkus Capacitor dari
web Next.js) yang dirancang untuk pemakaian pribadi. Aplikasi merekam jejak GPS secara stabil
meskipun layar HP dikunci atau ponsel disimpan di kantong jaket, lalu memutar ulang rekaman dalam
visualisasi peta 3D sinematik (*3D Flyover*), menyediakan perencana rute, ekspor/impor GPX, profil
atlet dengan estimasi daya, serta langganan PRO.

| Aspek | Nilai |
| --- | --- |
| Nama produk | **ALLMOVA** |
| Package / App ID | `com.allmova.app` |
| Platform utama | Android (Capacitor), Web (Next.js static export) |
| Target perangkat | Android `minSdk 23` / `compileSdk 35` / `targetSdk 34` |
| Bahasa UI | Bahasa Indonesia (kode & identifier: Inggris) |
| Model bisnis | PRO berlangganan + trial 14 hari otomatis |
| Domain bantuan | `https://allmova.vercel.app` |

## 2. Target Pengguna

- **Atlet & pesepeda personal** yang butuh perekaman GPS andal di background (layar mati).
- **Pengguna yang menyiapkan rute** (sepeda, lari, jalan, hiking) sebelum berangkat.
- **Pengguna yang suka berbagi** rekaman sinematik (video MP4 flyover, kartu gambar) dan file `.gpx`.
- **Pengguna mandiri** yang ingin data pribadi (track, profil) terisolasi per akun di Supabase.

## 3. Daftar Fitur Aktif

### 3.1 Perekaman GPS & Background Tracking
- Merekam aktivitas untuk empat mode: **Sepeda (cycling)**, **Lari (run)**, **Jalan (walking)**,
  **Hiking (hike)**.
- Mesin GPS native Android (`AllmovaTrackingService`) memakai **`FusedLocationProviderClient`**
  Google dengan `PRIORITY_HIGH_ACCURACY`, interval 1 detik (fastest 500 ms, batching 0) dan
  memegang `PARTIAL_WAKE_LOCK` + notifikasi persisten, sehingga rekaman tetap jalan saat layar
  mati atau aplikasi di background.
- Setiap fix disalin ke buffer native `GpsFixBuffer` (`allmova_gps_buffer.jsonl`) agar WebView yang
  di-throttle/freeze tidak membuat lubang pada track.
- Filter GPS di sisi web (`gpsFilter.ts`): gerbang akurasi **≤ 50 m**, penolakan spike
  (*gap-safe*, hanya untuk `dt ≤ 15 s`), penghalusan EMA berbobot akurasi, dan *elevation deadband*
  **2.5 m** agar jalan datar tidak menambah ketinggian palsu.
- HUD live: durasi (berbasis *wall-clock*), jarak, kecepatan/pace, elevasi, dan garis jejak langsung.
- Sesi bisa dipulihkan (*restore*) setelah aplikasi ditutup; backup sesi tersimpan lokal.

### 3.2 Jeda Otomatis (Auto-Pause & Auto-Resume)
- Saat kecepatan turun di bawah ambang (sepeda **2.5 km/j**, lari/jalan/hike **1.5 km/j**) selama
  **5 detik**, sesi masuk fase **`auto-paused`**: timer berhenti, tetapi watcher GPS, foreground
  service, dan wake lock tetap aktif.
- Sesi **lanjut sendiri** ketika kecepatan melewati ambang + **1 km/j** (histeresis), tanpa perlu
  menyentuh layar.
- Fallback kecepatan dari **pergeseran neto** (jendela 1.5 s dan 3 s, ambil minimum) ketika
  `coords.speed` bernilai `null` **atau 0** — Android melaporkan `0` baik saat diam maupun saat
  Doppler tidak tersedia.
- Toggle on/off tersimpan per-perangkat (`allmova_auto_pause_enabled_v1`, default aktif).
- Banner status **JEDA OTOMATIS** berdesain kontras tinggi (lihat [UX_AND_DESIGN.md](./UX_AND_DESIGN.md)).

### 3.3 Eksplorasi Rute, Ikuti Rute, & 3D Flyover
- **Perencana rute (`Rute Saya`)**: ketuk waypoint di peta, pilih mode olahraga, dan pilih mode
  routing **`Ikuti Jalur`** (menempel jalan) atau **`Garis Lurus (Off-Trail)`**.
  - **Hybrid per segmen**: mode disimpan per segmen antar-waypoint. Mengganti toggle hanya
    memengaruhi segmen **berikutnya**; segmen yang sudah digambar tidak berubah bentuk/jarak.
    **Undo** menghapus waypoint terakhir beserta segmennya. Peta menggambar segmen `snap`
    sebagai garis **solid** dan segmen off-trail sebagai garis **putus-putus**; Save/Export GPX
    menggabungkan seluruh segmen tanpa menduplikasi titik sambungan (`routing_mode` =
    `snap`/`offtrail`/`hybrid`).
  - **Default per olahraga**: `Hike` otomatis memakai **Garis Lurus (Off-Trail)**; `Cycling`,
    `Run`, dan `Walking` default **Ikuti Jalur**. Pengguna tetap bisa mengganti toggle kapan saja.
  - **Smart fallback aman switchback**: pada mode `Ikuti Jalur`, jika Valhalla gagal/timeout
    **atau** hasil snap memutar `> 4×` jarak lurus **dan** selisihnya `> 1.500 m`, segmen itu
    otomatis menjadi garis lurus dengan toast *"Jalur peta tidak ditemukan, memakai garis lurus."*
    Zig-zag alami (~2×–3,5×) tetap dipertahankan sebagai `snap`.
  - Routing `snap` memakai **Valhalla** (per-olahraga `costing`/`costing_options`) → fallback
    **OSRM** → fallback garis geodesik yang di-densify. Elevasi dari Open-Meteo (≤ 80 sampel).
  - **Hike 3D & Naismith**: jarak memakai `sqrt(Δd² + Δz²)` dengan filter noise 1,5 m, dan
    estimasi durasi memakai **Naismith's Rule** — kecepatan datar 4,5 km/j + **10 menit per
    100 m** elevation gain (+ penalti ringan turunan curam) — bukan kecepatan jalan kota.
    Jarak 3D, tanjakan, dan estimasi Naismith tampil di panel ringkasan dan ikut tersimpan.
- **Pencarian tempat di perencana rute**: kotak cari menerima nama tempat/POI, alamat, **koordinat
  tempel** (`-6.8915, 107.6107`, dengan spasi atau tanda kurung), dan **link Google Maps**
  (`!3d!4d`, `/@lat,lng`, `?q`/`?ll`/`?destination`, label `/maps/place/<nama>/`). Koordinat/link
  valid langsung muncul sebagai kartu instan ber-badge **Koordinat / Link Maps** tanpa memanggil
  API; link pendek `maps.app.goo.gl` / `goo.gl/maps` diberi petunjuk salin koordinat.
  - **Photon** (bbox Indonesia + bias pusat peta) sebagai mesin utama → fallback **Nominatim**
    (`countrycodes=id`, `accept-language=id`, `viewbox`). Singkatan lokal dinormalisasi sebelum
    dikirim (`Jl.`/`Jln.` → Jalan, `Komp.` → Komplek, `Gg.` → Gang, `Gn.` → Gunung,
    `Kec.`/`Kab.`, `RSU`/`RSUD` → Rumah Sakit). Hasil diurutkan relevansi + jarak, dengan label
    jarak (`2,4 km`) dan tombol **Tempel**.
- **Rekomendasi (`Rekomendasi`)**: feed rute kurasi admin dari tabel `curated_routes`
  (filter olahraga + pencarian nama/kota, pratinjau polyline SVG mini). Aksi **Ikuti Rute** dan
  **Simpan** (menyalin rute kurasi ke `activities` dengan `curated_route_id` untuk deteksi duplikat).
- **Ikuti Rute (Follow Route)** dengan progres panduan; mesin follow dipakai ulang oleh rekaman.
  - **Navigasi turn-by-turn & notifikasi smartwatch**: arah belokan dibaca dari `maneuvers`
    Valhalla saat rute direncanakan; rute GPX/kurasi memakai deteksi sudut
    (`deriveTurnsFromCoordinates`: 25–45° serong, 45–135° belok, >135° putar balik, jarak
    minimum 50 m). Banner belokan berikutnya tampil di HUD (panah + jarak + arah/nama jalan).
  - **Notifikasi jam**: channel `allmova_navigation_turns` (HIGH) otomatis di-mirror Android ke
    Wear OS, Garmin, Amazfit, Huawei, Mi Band, dsb. Ambang adaptif — **sepeda 150 m & 30 m**,
    **lari/jalan/hiking 50 m & 15 m** — maksimal **2 notifikasi per belokan**,
    `⚠️ Keluar Jalur` dibatasi **cooldown 60 detik**, dan satu id notifikasi tetap sehingga kartu
    baru menggantikan yang lama. Toggle **Watch** di HUD tersimpan per perangkat (default aktif)
    dan panduan suara tetap mengikuti tombol mute.
- **3D Flyover sinematik**: marker bergerak sepanjang rute, kamera mengikuti dengan `pitch 60`,
  `zoom 14.2`, bearing look-ahead 450 m yang dihaluskan (`lerpBearing`), dan garis rute yang
  ter-reveal bertahap. Kontrol Play/Pause, scrubber timeline, dan kecepatan putar (1×/2×/5×).
- **Ekspor video MP4** flyover (khusus PRO) dan **kartu gambar** (poster/sticker) untuk dibagikan.
- **HUD Video Hybrid** (khusus PRO) dua mode di `HudVideoSheet`:
  - **Tempel ke Video** — pilih footage dari galeri (maks. trim **30 detik**), HUD *borderless*
    (Cockpit POV / Minimalist Bottom) ditempel di atas video, **audio asli ikut** (AAC/Opus
    di-passthrough tanpa re-encode; video senyap bila codec audio tidak didukung). Sinkronisasi GPS
    otomatis dari waktu rekam video (`mvhd`/`lastModified`) plus slider manual; peringatan ringan
    untuk video > 1080p.
  - **Stiker HUD** — klip overlay transparan/hitam/green screen untuk ditempel di CapCut/VN.
- **Heatmap personal** (khusus PRO): intensitas rute yang sering dilewati (cyan → oranye → merah).
- **Peta Satelit HD** (MapTiler, khusus PRO) di samping stack peta **OpenMap** bawaan
  (OpenFreeMap + citra Esri + DEM AWS).

### 3.4 Import & Export `.gpx`
- **Impor** file `.gpx` (juga `.xml`/`*/*` karena Android kerap melaporkan GPX sebagai
  `application/octet-stream`), batas 25 MB, parser toleran namespace yang membaca `<trkpt>`,
  `<rtept>`, dan `<wpt>`.
- **Ekspor** `.gpx` (GPX 1.1 dengan `trkpt` + `ele` + ekstensi `<allmova:*>`). Di Android, file
  ditulis ke `Download/ALLMOVA` via MediaStore (API 29+) atau path legacy + media scan, dengan
  fallback share sheet. Di web memakai `Blob` + `<a download>`.
- **Bagikan** `.gpx` eksplisit ke Strava/WhatsApp lewat share sheet.

### 3.5 Profil Atlet, Kalibrasi FTP, Zona Daya & Estimasi Power
- **Profil Atlet** (`AthleteProfileSheet`): identitas, berat badan/sepeda, tipe sepeda
  (road/gravel/mtb/tt/hybrid), FTP, dan batas zona daya yang bisa dikustomisasi.
- **Zona daya model Coggan Z1–Z6** (Pemulihan, Daya Tahan, Tempo, Threshold, VO2 Max, Anaerobik)
  dihitung dari FTP; batas bawah tiap zona bisa diubah (default `[0, 55, 75, 90, 105, 120]` % FTP).
- **Kalibrasi FTP otomatis**: saran FTP = daya 20 menit terbaik sepanjang riwayat × **0.95**.
- **Estimasi Power** (khusus sepeda) dari kecepatan GPS + kemiringan: fisika gravitasi, rolling
  resistance, dan aerodinamika; di-clamp ke **0–1500 W**; menghasilkan Avg Power, Normalized Power
  (jendela 30 s), W/kg, puncak 20 menit, Intensity Factor, TSS, dan histogram zona.
- **RPE (1–10)** dan skor **Relative Effort** per aktivitas.
- Data profil disimpan di `profiles` (kolom `rider_profile`, `personal_goals`) dan lokal.

### 3.6 Sistem Langganan (PRO Trial 14 Hari · FREE · PRO)
- **Akun baru otomatis mendapat PRO Trial 14 hari** (trigger `start_pro_trial` di database).
- **FREE**: perekaman GPS, aktivitas, rute dasar, ekspor/impor GPX.
- **PRO** membuka: Export Video 3D Flyover 60 detik, Heatmap Personal Vektor, GAP & Virtual Power
  FTP, Splits & Personal Records, Training Log & Target tak terbatas, Peta Satelit HD MapTiler,
  dan **Peta Offline**.
- **Paket PRO**: Bulanan **Rp 25.000/bulan**, Tahunan **Rp 240.000/tahun** (hemat 20%).
  Aktivasi dilakukan lewat admin (deep link WhatsApp dengan ringkasan paket & email akun).
- **Owner** (`profiles.is_owner = true`) = PRO lifetime tanpa tanggal kedaluwarsa.
- **Satu perangkat aktif** (*last login wins*): login di perangkat lain memaksa perangkat lama
  keluar (modal `SessionKickedModal`). Percobaan kedaluwarsa trial memunculkan `TrialExpiredModal`.
- Jam tepercaya (`server_now` dari RPC) mencegah manipulasi jam HP untuk memperpanjang trial.

### 3.7 Notifikasi Broadcast dari Admin (Ikon Lonceng In-App)
- Admin mempublikasikan pengumuman ke tabel `public.announcements` (`is_active`, terbaru dulu,
  batas 20 baris). Tipe kartu: `info`, `warning`, `success`, `promo`.
- Ikon **lonceng** muncul sebagai aksesori kanan-atas peta **dan** di header tab Activities; keduanya
  berbagi satu `AnnouncementsContext` sehingga badge merah tidak pernah berbeda.
- Panel notifikasi dirender lewat `createPortal` ke `document.body` pada `z-[9999]` sebagai
  *top overlay* (tidak bisa tertindih `BottomNav` atau *stacking context* tab).
- Daftar di-*fetch* saat akun terautentikasi dan di-*refresh* setiap panel dibuka; status "sudah
  dibaca" disimpan per-akun.

### 3.8 Tombol Panduan Penggunaan
- Tombol **Panduan Penggunaan** di Profil Atlet mengarah ke
  **`https://allmova.vercel.app/tutorial`**. Di native dibuka lewat Custom Tab
  (`Browser.open`), di web lewat tab baru.

### 3.9 Update Aplikasi via OTA (*Cek Pembaruan*)
- Profil Atlet menampilkan versi native + versi bundle dan tombol **Cek Pembaruan**.
- OTA menarik `version.json` dari bucket publik Supabase `ota-updates`, memverifikasi checksum
  SHA-256, lalu mengunduh bundle `allmova-ota-1.3.<run>.zip` dan menawarkan reload. Detail alur
  rilis ada di [ARCHITECTURE_AND_STACK.md](./ARCHITECTURE_AND_STACK.md#7-alur-rilis-ota-vs-build-apk-baru).

### 3.10 Peta Offline (PRO)
- Chip **Peta Offline** (badge **PRO** untuk akun FREE) di layar peta membuka manager lewat
  `createPortal` ke `document.body` pada `z-[9999]`.
- Dua mode unduhan: **Area Ini** (bounding box layar, zoom 8–15) dan **Koridor Rute** (buffer
  ±1,5 km di sepanjang polyline, tile di-deduplikasi). Toggle **Sertakan Kontur 3D** dibatasi
  sampai zoom 12.
- Estimasi jumlah tile/ukuran MB dan batas **3.000 tile** per region ditampilkan sebelum unduh;
  antrean memakai 5 request paralel, progres real-time, tombol Batal, dan retry ringan.
- Tile, style, glyph, sprite, TileJSON, dan DEM disimpan di `Directory.Data` native
  (`offline-maps/...`) atau **IndexedDB** di web/APK lama. Protokol `allmova://` menyajikan tile
  lokal lebih dulu lalu jatuh ke jaringan; indikator "Mode Offline" muncul saat koneksi putus.
- Entry point kedua: tombol **Simpan Peta Offline Rute Ini** di Detail Rute/Record (guide route)
  langsung mengisi koridor rute tersebut.
- Akun FREE tetap melihat tombol, tetapi aksi unduh diarahkan ke paywall PRO.

## 4. Kebutuhan Non-Fungsional

- **Ketahanan offline**: semua panggilan jaringan untuk langganan/OTA gagal dengan tenang; rekaman
  offline disimpan lokal lalu diunggah otomatis saat online.
- **Keamanan & privasi**: RLS per-akun di `activities`/`profiles`/`saved_routes`; penghapusan akun
  mandiri (UU PDP) lewat `delete_own_account()`; tidak ada policy tulis klien ke konten editorial.
- **Akurasi**: satu gerbang akurasi 50 m, tanpa gerbang lateral/drift yang memblokir fix berurutan.
- **Kinerja peta**: `requestAnimationFrame` untuk flyover, pembaruan React state di-throttle ~16 Hz.

## 5. Variabel Lingkungan

| Variabel | Wajib | Fungsi |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Ya | URL project Supabase. Tanpa ini feed menampilkan "belum dikonfigurasi". |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Ya | Anon key Supabase. |
| `NEXT_PUBLIC_MAPTILER_KEY` | Opsional | Mengaktifkan stack MapTiler (outdoor/hybrid + DEM). Tanpa ini jatuh ke gaya gelap datar / OpenMap. |
| `NEXT_PUBLIC_OWNER_EMAIL` | Opsional | Email pemilik untuk jalur owner. |
| `NEXT_PUBLIC_ADMIN_WHATSAPP` | Opsional | Nomor admin untuk aktivasi PRO via WhatsApp. |

> Catatan: `NEXT_PUBLIC_ORS_API_KEY` lama **tidak lagi dipakai**; routing sekarang memakai
> Valhalla/OSRM tanpa API key.

## 6. Roadmap / Backlog Selanjutnya

### Sedang berjalan / fokus terdekat
- **Verifikasi lapangan APK baru** di kantong jaket dengan layar mati, dibandingkan langsung
  dengan Strava (akurasi track, jarak, elevasi, dan konsumsi baterai).

### Rencana berikutnya
- Peningkatan konsistensi elevasi antara DEM MapTiler dan AWS Terrarium.
- Perluasan analitik (splits per kilometer yang lebih rinci, PR lintas jenis olahraga).

## 7. Di Luar Cakupan (Non-Goals)

- Multi-user sosial feed / komentar publik.
- Integrasi langsung API Strava (saat ini hanya berbagi file `.gpx` lewat share sheet).
- Dukungan iOS pada rilis ini.
