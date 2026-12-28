# SKEMA & RELASI DATABASE — ALLMOVA

> Status: sinkron dengan `supabase/migrations/*` per **30 November 2026**.
> Dokumen terkait: [PRD.md](./PRD.md) · [ARCHITECTURE_AND_STACK.md](./ARCHITECTURE_AND_STACK.md) · [UX_AND_DESIGN.md](./UX_AND_DESIGN.md) · [MEMORY.md](./MEMORY.md).

Backend memakai **Supabase PostgreSQL + PostGIS**. Skema dibentuk oleh enam migrasi idempoten di
`supabase/migrations/`:

| Migrasi | Isi |
| --- | --- |
| `20261124010000_trial_and_single_device.sql` | Kolom plan/perangkat di `profiles`, trial 14 hari, proteksi plan, RPC klaim/sinkron perangkat, RLS `profiles`, realtime. |
| `20261124020000_isolate_activities_heatmap_rls.sql` | `user_id` + RLS per-akun untuk `activities` dan `saved_routes`. |
| `20261125010000_delete_own_account.sql` | RPC `delete_own_account()` (UU PDP). |
| `20261126010000_curated_routes.sql` | Tabel `curated_routes` + RLS baca aktif. |
| `20261127010000_profile_plan_aliases.sql` | RPC membaca alias kolom plan (`plan_tier`, `expires_at`, dst). |
| `20261128010000_announcements.sql` | Tabel `announcements` + RLS baca aktif. |
| `20261221000000_activity_waypoints.sql` | Kolom `activities.waypoints` (jsonb, default `[]`) untuk pos Mode Hike. |
| `20261228010000_live_beacons.sql` | Tabel `live_beacons` (ALLMOVA Beacon) + RLS baca publik lewat token. |

---

## 1. Diagram ERD

```mermaid
erDiagram
    auth_users["auth.users (Supabase)"] ||--|| profiles : "1:1 (id)"
    auth_users ||--o{ activities : "1:N (user_id)"
    auth_users ||--o{ saved_routes : "1:N (user_id, opsional)"

    profiles {
        uuid id PK "FK auth.users, on delete cascade"
        text email
        text display_name
        text tier "free | pro"
        timestamptz pro_expires_at
        boolean is_owner "PRO lifetime tanpa expiry"
        text active_device_id
        timestamptz device_updated_at
        jsonb rider_profile "profil atlet (allowlist)"
        jsonb personal_goals "target (allowlist)"
        text subscription_source "trial | paid | manual_admin"
        timestamptz created_at
        timestamptz updated_at
    }

    activities {
        uuid id PK
        uuid user_id FK "FK auth.users, on delete cascade"
        text title
        text activity_type "cycling | run | walking | hike"
        boolean is_planned_route "true=rute, false=rekaman"
        numeric distance_meters
        numeric elevation_gain
        numeric duration_seconds
        geometry geojson "LineString (PostGIS) / GeoJSON"
        timestamptz created_at
    }

    curated_routes {
        uuid id PK
        text name
        text city
        text sport_type "cycling | run | walking | hike"
        integer distance_meters
        integer elevation_gain
        text difficulty "easy | medium | hard"
        text description
        jsonb coordinates "GeoJSON LineString (lng/lat)"
        boolean is_pro
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }

    announcements {
        uuid id PK
        text title
        text body
        text kind "info | warning | success | promo"
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }

    saved_routes {
        uuid id PK
        uuid user_id FK "FK auth.users, opsional"
        text title
        geometry geojson
        timestamptz created_at
    }
```

> Catatan: `curated_routes` dan `announcements` adalah **konten editorial** tanpa relasi langsung ke
> `auth.users`; keduanya dibaca publik (baris aktif) dan ditulis lewat service role dari panel admin.
> Tabel `saved_routes` bersifat opsional — beberapa deployment tidak membuatnya, dan migrasi
> `delete_own_account`/RLS mengecek keberadaannya sebelum menyentuhnya.

## 2. Tabel

### 2.1 `public.profiles`
Profil atlet + status langganan + perangkat aktif. Satu baris per akun (`id = auth.users.id`).

| Kolom | Tipe | Default | Keterangan |
| --- | --- | --- | --- |
| `id` | `uuid` PK | — | FK ke `auth.users(id)` `on delete cascade`. |
| `email` | `text` | — | Disalin dari `auth.users.email` saat dibuat. |
| `display_name` | `text` | — | Nama tampilan; bagian dari allowlist tulis klien. |
| `tier` | `text` | `'free'` | `check (tier in ('free','pro'))`. |
| `pro_expires_at` | `timestamptz` | — | Tanggal kedaluwarsa Pro; `null` + Pro = lifetime. |
| `is_owner` | `boolean` | `false` | Owner = PRO lifetime tanpa expiry. |
| `active_device_id` | `text` | — | Perangkat yang login terakhir (*last login wins*). |
| `device_updated_at` | `timestamptz` | — | Waktu klaim perangkat. |
| `rider_profile` | `jsonb` | — | Berat, tipe sepeda, FTP, zona (allowlist tulis klien). |
| `personal_goals` | `jsonb` | — | Target pribadi (allowlist tulis klien). |
| `subscription_source` | `text` | — | `trial` / `paid` / `manual_admin`; hanya `trial` yang memasang badge TRIAL. |
| `created_at` / `updated_at` | `timestamptz` | `now()` | Metadata. |

**Alias kolom plan** (dibaca RPC & klien, lihat §4): `plan_tier`, `subscription_tier`,
`plan_expires_at`, `subscription_expires_at`, `expires_at`, `pro_until`. Tier Pro menerima nilai
`pro`, `lifetime`, `owner`, `premium`.

**Trigger `start_pro_trial`** (before insert): akun non-owner baru → `tier='pro'`,
`pro_expires_at = now() + 14 days`; owner → `tier='pro'`, `pro_expires_at = null`.

**Trigger `protect_profile_plan`** (before update): bila bukan `service_role`, klien hanya boleh
**menurunkan** plan — `is_owner`, `tier`, dan `pro_expires_at` tidak bisa dinaikkan/diubah ke nilai
yang menguntungkan.

**Realtime**: `replica identity full` + publikasi `supabase_realtime`, agar perubahan
`active_device_id` terdeteksi untuk logout paksa.

### 2.2 `public.activities`
Menyimpan **rekaman** (`is_planned_route = false`) maupun **rute rencana** (`is_planned_route = true`).

| Kolom | Tipe | Keterangan |
| --- | --- | --- |
| `id` | `uuid`/`bigint` PK | Identitas aktivitas. |
| `user_id` | `uuid` | FK `auth.users(id)` `on delete cascade`; default `auth.uid()`. |
| `title` | `text` | Judul aktivitas/rute. |
| `activity_type` | `text` | `cycling`/`run`/`walking`/`hike` (dinormalisasi klien). |
| `is_planned_route` | `boolean` | `true` = rute, `false` = rekaman. |
| `distance_meters` | `numeric` | Jarak. |
| `elevation_gain` | `numeric` | Total tanjakan (setelah deadband). |
| `duration_seconds` | `numeric` | Durasi aktif (wall-clock). |
| `geojson` | `geometry` | LineString PostGIS; PostgREST mengembalikan hex EWKB (klien mem-parse via `parseActivityGeometry`). Properti tambahan (`sport_type`, `routing_mode`, `elevation_profile`, `curated_route_id`, `weather`, `rpe`) disimpan di properties GeoJSON. |
| `waypoints` | `jsonb` | `not null default '[]'` — pos hike (`id`, `name`, `category`, `lat`, `lng`, `elevation`, `distanceFromStart`, `elapsedSeconds`, `createdAt`). Baris lama tanpa kolom ini dibaca sebagai `[]`; klien juga menerima salinan `waypoints` di properties GeoJSON sebagai fallback. |
| `created_at` | `timestamptz` | Waktu simpan. |

### 2.3 `public.curated_routes`
Feed **Rekomendasi** (konten editorial).

| Kolom | Tipe | Keterangan |
| --- | --- | --- |
| `id` | `uuid` PK | — |
| `name` | `text` | Nama rute. |
| `city` | `text` | Kota. |
| `sport_type` | `text` | `cycling`/`run`/`walking`/`hike`. |
| `distance_meters` | `integer` | ≥ 0. |
| `elevation_gain` | `integer` | ≥ 0. |
| `difficulty` | `text` | `easy`/`medium`/`hard`. |
| `description` | `text` | Deskripsi. |
| `coordinates` | `jsonb` | GeoJSON LineString (lng/lat) atau array `[[lng,lat,ele],...]`. |
| `is_pro` | `boolean` | Penanda khusus Pro. |
| `is_active` | `boolean` | Hanya baris aktif yang tampil. |
| `created_at` / `updated_at` | `timestamptz` | Metadata. |

### 2.4 `public.announcements`
Broadcast admin untuk ikon lonceng.

| Kolom | Tipe | Keterangan |
| --- | --- | --- |
| `id` | `uuid` PK | — |
| `title` | `text` | Judul (jika kosong, klien meminjam awal body). |
| `body` | `text` | Isi. |
| `kind` | `text` | `info`/`warning`/`success`/`promo` (warna kartu). |
| `is_active` | `boolean` | Hanya baris aktif yang dibaca. |
| `created_at` / `updated_at` | `timestamptz` | Metadata (trigger `touch_announcements_updated_at`). |

### 2.5 `public.live_beacons`
ALLMOVA Beacon — satu baris per sesi berbagi lokasi. Token pada baris ini juga menjadi
`https://allmova.vercel.app/beacon?t=<token>`; klien hanya membaca link ini, bukan data pribadi lain.

| Kolom | Tipe | Keterangan |
| --- | --- | --- |
| `id` | `uuid` PK | — |
| `token` | `text` unik | Token acak 16–20 karakter alfanumerik (URL-safe). |
| `user_id` | `uuid` → `auth.users` | Pemilik beacon. |
| `display_name` | `text` | Nama yang tampil di halaman publik. |
| `activity_type` | `text` | `cycling`/`run`/`walking`/`hike`. |
| `status` | `text` | `active` / `paused` / `finished`. |
| `lat` / `lng` | `double precision` | Posisi terakhir. |
| `speed_kmh` / `distance_m` / `duration_sec` / `battery_pct` | angka | Metrik terakhir. |
| `track_points` | `jsonb` | `[[lat, lng], …]`, maksimal 150 titik (di-downsample klien). |
| `planned_route` | `jsonb` | Rute rencana `[[lat, lng], …]`, maksimal 150 titik. |
| `expires_at` | `timestamptz` | `created_at + 24 jam`; halaman publik berhenti membaca setelah lewat. |

### 2.6 `public.saved_routes` (opsional)
Beberapa deployment lama memiliki tabel ini; migrasi menambahkan `user_id`, index, dan RLS bila
tabelnya ada. Dipakai `delete_own_account()` untuk pembersihan.

### 2.7 `auth.users` (Supabase)
Tabel autentikasi bawaan Supabase. Relasi: `profiles.id` (1:1) dan `activities.user_id` /
`saved_routes.user_id` (1:N). Menghapus baris `auth.users` menghapus seluruh data turunannya.

## 3. Storage & Realtime

- **Bucket `ota-updates`** (publik, baca): berisi `version.json` + `allmova-ota-<versi>.zip`.
  Ditulis CI memakai service role; dibaca aplikasi tanpa autentikasi.
- **Realtime** `profiles`: `postgres_changes` dipakai `AuthContext` untuk mendeteksi login perangkat
  lain (`handleForeignDevice`).

## 4. Fungsi RPC & Trigger

| Objek | Jenis | Fungsi |
| --- | --- | --- |
| `claim_active_device(p_device_id text)` | RPC `security definer` | Klaim perangkat (last login wins); membuat baris `profiles` bila belum ada (memicu trial); mengembalikan `tier`, `pro_expires_at`, `is_owner`, `active_device_id`, `downgraded`, `server_now`. |
| `sync_subscription_and_device()` | RPC `security definer` | Sinkron plan tanpa menulis perangkat; menurunkan Pro kedaluwarsa; mengembalikan `server_now` untuk jam tepercaya. |
| `delete_own_account()` | RPC `security definer` | Menghapus `activities`, `saved_routes` (jika ada), `profiles`, lalu `auth.users` milik pemanggil. |
| `profile_plan_tier(jsonb)` / `profile_plan_expires_at(jsonb)` / `profile_is_pro(jsonb)` | Fungsi SQL/PLpgSQL | Pembaca alias kolom plan; `pro/lifetime/owner/premium` semuanya Pro. |
| `start_pro_trial()` | Trigger before insert `profiles` | Memberi trial 14 hari ke akun baru. |
| `protect_profile_plan()` | Trigger before update `profiles` | Mencegah klien menaikkan plan. |
| `touch_announcements_updated_at()` / `touch_curated_routes_updated_at()` | Trigger before update | Menjaga `updated_at`. |

**Hak eksekusi RPC**: `revoke all from public`, lalu `grant execute ... to authenticated`.
Fungsi pembaca alias (`profile_*`) tidak dieksekusi klien secara langsung.

## 5. Row Level Security (RLS)

### 5.1 `profiles`
| Policy | Operasi | Aturan |
| --- | --- | --- |
| `profiles_select_own` | SELECT | `auth.uid() = id` |
| `profiles_insert_own` | INSERT | `auth.uid() = id` |
| `profiles_update_own` | UPDATE | `auth.uid() = id` (with check sama) |

Klien hanya boleh menulis `display_name`, `rider_profile`, `personal_goals` (allowlist di
`AuthContext`); kolom plan (`tier`/`plan_tier`/`is_owner`/expiry) tidak pernah dikirim klien.
Trigger `protect_profile_plan` menjadi jaring pengaman server.

### 5.2 `activities` & `saved_routes`
| Policy | Operasi | Aturan |
| --- | --- | --- |
| `*_select_own` | SELECT | `auth.uid() = user_id` |
| `*_insert_own` | INSERT | `auth.uid() = user_id` |
| `*_update_own` | UPDATE | `auth.uid() = user_id` |
| `*_delete_own` | DELETE | `auth.uid() = user_id` |

`revoke all on public.activities from anon;` (dan sama untuk `saved_routes`) — anon key tidak punya
akses baca/tulis track.

### 5.3 `curated_routes`
| Policy | Operasi | Aturan |
| --- | --- | --- |
| `curated_routes_read_active` | SELECT | `to anon, authenticated using (is_active = true)` |

`grant select` ke `anon, authenticated`; `revoke insert, update, delete` dari keduanya.

### 5.4 `announcements`
| Policy | Operasi | Aturan |
| --- | --- | --- |
| `announcements_read_active` | SELECT | `to anon, authenticated using (is_active = true)` |

`grant select` ke `anon, authenticated`; `revoke insert, update, delete` dari keduanya.

### 5.5 `live_beacons`
| Policy | Operasi | Aturan |
| --- | --- | --- |
| `live_beacons_read_shared` | SELECT | `to anon, authenticated using (expires_at > now())` |
| `live_beacons_owner_insert` | INSERT | `to authenticated with check (auth.uid() = user_id)` |
| `live_beacons_owner_update` | UPDATE | `to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)` |
| `live_beacons_owner_delete` | DELETE | `to authenticated using (auth.uid() = user_id)` |

Token adalah rahasianya: siapa pun yang memegang link dapat **membaca** baris selama belum
kedaluwarsa, tetapi hanya pemilik yang dapat menulis. Klien menulis lewat UPDATE biasa (atau
`upsert` saat start sempat offline); semua kegagalan jaringan diabaikan agar rekaman GPS tidak
terganggu.

> ⚠️ **Peringatan operasional penting**
> - Aplikasi klien **tidak pernah** menulis ke `announcements`/`curated_routes`. Role
>   `authenticated` **hanya** mendapat izin `SELECT` untuk baris aktif — RLS tidak memberi policy
>   tulis ke klien.
> - Pengelolaan pengumuman dilakukan dari **Admin Panel** (`allmova-landing`) yang memakai
>   **service role key** di sisi server. Service role melewati RLS, sehingga Owner
>   (`profiles.is_owner = true`) / admin **tetap dapat** `INSERT`/`UPDATE`/`DELETE` — tetapi izin
>   itu berasal dari service role panel, **bukan** dari JWT owner di aplikasi.
> - **Jangan** menambahkan policy tulis `authenticated` ke tabel editorial: itu akan membuka
>   broadcast ke semua pengguna. Menambah pengumuman = lewat panel admin / SQL editor, bukan dari APK.
> - Ikon lonceng tetap berfungsi sebelum login (baca aktif publik), dan klien membatasi 20 baris
>   terbaru.
