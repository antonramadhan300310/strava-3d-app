# ALLMOVA — Personal 3D Activity Tracker

Aplikasi pelacak aktivitas olahraga 3D untuk Android (Capacitor + Next.js static export + MapLibre).
Merekam GPS di background (layar mati), memutar ulang rekaman sebagai **3D Flyover** sinematik,
merencanakan rute, ekspor/impor GPX, profil atlet + estimasi power, langganan PRO, dan update OTA.

- **App ID:** `com.allmova.app`
- **Stack:** Next.js 14 (App Router, `output: 'export'`), React 18, TypeScript, Tailwind, MapLibre GL,
  Turf, Capacitor 6, native Android (Java + `FusedLocationProviderClient`), Supabase (Postgres/PostGIS),
  GitHub Actions.

## Dokumentasi

| Dokumen | Isi |
| --- | --- |
| [docs/PRD.md](./docs/PRD.md) | Ringkasan produk, target pengguna, daftar fitur aktif, langganan (PRO trial 14 hari / FREE / PRO), roadmap (termasuk rencana Peta Offline). |
| [docs/ARCHITECTURE_AND_STACK.md](./docs/ARCHITECTURE_AND_STACK.md) | Tech stack aktual, diagram alur mesin perekaman GPS, dan panduan rilis **OTA vs Build APK baru**. |
| [docs/DATABASE_SCHEMA.md](./docs/DATABASE_SCHEMA.md) | Tabel & kolom, relasi/ERD (Mermaid), RPC/trigger, dan kebijakan RLS. |
| [docs/UX_AND_DESIGN.md](./docs/UX_AND_DESIGN.md) | Sistem warna/tema, standar kontras tinggi outdoor (Opsi B), aturan layering/z-index. |
| [docs/MEMORY.md](./docs/MEMORY.md) | Memori kerja terakhir (kronologis) untuk sesi berikutnya. |
| [AGENTS.md](./AGENTS.md) | Panduan repo untuk AI agent/developer (arsitektur detail, perintah, gotchas). |

## Perintah

```bash
npm install
npm run dev                 # dev server :3000
npm run build               # static export ke out/
npx tsc --noEmit            # typecheck
npx cap sync android        # salin out/ ke android/app/src/main/assets/public
npm test                    # seluruh tes (subscription, gpx, ota, gps, power, announcements)
```

> Catatan: `npm run build` menulis ulang `.next/` dan memutus `next dev` yang sedang berjalan —
> matikan dev server dulu, dan hapus `.next/` sebelum menyalakannya lagi.

## Lingkungan

`NEXT_PUBLIC_SUPABASE_URL` dan `NEXT_PUBLIC_SUPABASE_ANON_KEY` wajib. `NEXT_PUBLIC_MAPTILER_KEY`
opsional (tanpa itu peta jatuh ke gaya gelap datar / OpenMap; terrain tidak tampil).
