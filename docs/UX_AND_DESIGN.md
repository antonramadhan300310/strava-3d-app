# PANDUAN UI/UX & POLA KOMPONEN — ALLMOVA

> Status: sinkron dengan implementasi `main` per **30 November 2026**.
> Dokumen terkait: [PRD.md](./PRD.md) · [ARCHITECTURE_AND_STACK.md](./ARCHITECTURE_AND_STACK.md) · [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md) · [MEMORY.md](./MEMORY.md).

---

## 1. Prinsip Desain

1. **Dark-first, aksen hijau neon.** Seluruh layar berlatar gelap; hijau limau ALLMOVA menjadi
   aksen aksi utama (tombol, badge, garis rute, highlight).
2. **Terbaca di luar ruangan.** Kontrol di atas peta wajib kontras tinggi agar tetap terbaca di atas
   peta terang (putih) maupun satelit.
3. **Satu sumber kebenaran status.** Elemen yang sama (mis. lonceng notifikasi) tidak boleh tampil
   berbeda di dua tempat; keduanya berbagi context/state.
4. **Overlay tidak boleh tertindih.** Panel *overlay* kritis dirender sebagai *top overlay*.

## 2. Sistem Warna & Tema

Palet inti didefinisikan di `tailwind.config.ts` (`theme.extend.colors.allmova`) dan dipakai
konsisten lewat kelas Tailwind maupun nilai hex langsung.

| Token | Hex | Pemakaian |
| --- | --- | --- |
| `allmova-charcoal` | `#0D1112` | Latar utama aplikasi, background peta fallback, `BottomNav`. |
| `allmova-surface` | `#151B1D` | Permukaan kartu/sheet/panel (`bg-[#151B1D]`). |
| `allmova-olive` | `#1E2E16` | Aksen permukaan sekunder, state aktif tombol ikon. |
| `allmova-lime` | `#B9F51E` | Aksi utama, badge PRO, garis rute, teks aktif. |
| `allmova-lime-hover` | `#A5E012` | Hover/pressed dari lime. |

**Warna status & semantik:**

| Makna | Warna | Catatan |
| --- | --- | --- |
| Rekaman aktif | `emerald-400/500` | Titik berdenyut + tombol Start. |
| Jeda / peringatan | `amber-400/500` | Banner JEDA OTOMATIS, tombol Pause. |
| Bahaya / hapus | `rose-500` | Finish, error, badge unread. |
| Netral teks | `slate-100/300/400/500` | Hierarki teks di atas gelap. |
| Tipe pengumuman | `sky-300` (info), `amber-300` (warning), `emerald-300` (success), `#B9F51E` (promo) | Warna ikon kartu notifikasi. |

**Tipografi:** Plus Jakarta Sans (`var(--font-plus-jakarta)`), fallback Segoe UI/Roboto/system-ui.
Ukuran kecil (9–12 px) banyak dipakai di HUD/kartu agar padat tanpa mengorbankan keterbacaan.

**Bentuk & gerak:** sudut `rounded-xl`/`rounded-2xl`/`rounded-full`, bayangan `shadow-lg`/`shadow-2xl`,
animasi `sheet-down` (180 ms ease-out) untuk panel yang turun dari atas.

## 3. Standar Kontras Tinggi Outdoor (Opsi B)

Ini adalah aturan **wajib** untuk elemen yang tampil di atas peta, karena peta bisa terang (vektor
putih) atau gelap (satelit malam).

### 3.1 Banner JEDA OTOMATIS
Banner status auto-pause **wajib** memakai latar amber solid + teks hitam pekat, bukan transparan:

```tsx
// RecordOverlay.tsx — banner JEDA OTOMATIS
<div
  className="mx-auto flex w-full max-w-md items-center gap-2 rounded-xl border-2 border-amber-500 bg-amber-400 px-3 py-2.5 text-[11px] font-bold text-zinc-950 shadow-lg"
  role="status"
  aria-live="polite"
>
  <Pause size={15} className="shrink-0 text-zinc-950" strokeWidth={2.75} />
  <span>Jeda Otomatis aktif — timer berhenti sementara dan rekaman lanjut sendiri saat kamu bergerak lagi.</span>
</div>
```

- Latar: **`bg-amber-400`** (solid) + border `border-amber-500`.
- Teks & ikon: **`text-zinc-950`** (hitam pekat), tebal.
- `role="status"` + `aria-live="polite"` agar pembaca layar mengumumkan perubahan.

### 3.2 Chip Kontrol Peta & Toggle
Chip/toggle yang melayang di atas peta memakai **latar gelap solid** agar tetap kontras di atas peta
terang:

```tsx
// RecordOverlay.tsx — panel toggle Jeda Otomatis di atas peta
<div className="... rounded-xl border border-white/15 bg-zinc-950/90 px-2.5 py-2 shadow-md">
  <p className="text-[11px] font-semibold text-white">Jeda Otomatis</p>
  <p className="text-[9px] leading-tight text-zinc-300">…</p>
  {/* toggle: bg-[#B9F51E] saat aktif, bg-[#2A3538] saat mati */}
</div>
```

- Latar chip: **`bg-zinc-950/90`** (hampir opak), bukan transparan.
- Teks utama putih (`text-white`), teks sekunder `text-zinc-300`.
- Tombol ikon bulat di peta (mis. lonceng, kontrol) memakai `bg-[#151B1D]/85` + `backdrop-blur`
  dengan border `border-white/15` agar punya tepi yang jelas di atas citra apa pun.

### 3.3 Prinsip umum Opsi B
- Elemen status kritis **tidak** memakai latar transparan tipis.
- Selalu sediakan **border** (`border-white/15` atau `border-amber-500`) agar tepi terbaca.
- Gunakan **teks terang di latar gelap solid** atau **teks hitam di latar terang solid** — hindari
  teks abu-abu di atas area peta yang tak tentu.

## 4. Aturan Layering / Z-Index

Peta dan tab membentuk *stacking context* sendiri, sehingga overlay penting harus naik ke level
paling atas lewat **React Portal ke `document.body`**.

### 4.1 Top Overlay: Notifikasi
Panel notifikasi (`NotificationBell.tsx`) **wajib** dirender lewat `createPortal` ke
`document.body` pada **`z-[9999]`**:

```tsx
{open &&
  createPortal(
    <div className="fixed inset-0 z-[9999]" role="dialog" aria-modal="true" aria-labelledby="notification-sheet-title">
      {/* backdrop + panel */}
    </div>,
    document.body,
  )}
```

- Panel: `max-h-[70vh]`, `rounded-2xl`, `border border-white/10 bg-[#151B1D]`.
- Diposisikan **di bawah** safe-area atas: `top-[calc(env(safe-area-inset-top)+12px)]`.
- Tanpa portal, `z-10` milik tab Activities + `z-20` milik `BottomNav` akan memotong panel di dalam
  *stacking context*-nya.

### 4.2 Hierarki z-index yang berlaku

| Lapisan | z-index | Contoh |
| --- | --- | --- |
| Top overlay (portal) | **`z-[9999]`** | Panel notifikasi. |
| Notice aplikasi | `z-[60]` | Toast `notice` di `AppShell`. |
| Bottom navigation | `z-20` | `BottomNav`. |
| Konten tab | `z-10` | Panel Activities (stacking context lokal). |
| Peta & overlay biasa | default/auto | `MapView`, `RecordOverlay`, `RouteBuilderOverlay`. |

### 4.3 Satu sumber untuk lonceng
- Lonceng dirender sebagai **`MapView`'s `topRightAccessory`** **dan** di header Activities, keduanya
  membaca `AnnouncementsContext` yang sama → badge merah tidak bisa berbeda.
- Status "sudah dibaca" ditulis saat panel **dibuka** (bukan ditutup), memakai timestamp pengumuman
  terbaru, disimpan per-akun.

## 5. Pola Komponen

### 5.1 Tombol aksi utama
- Start: `bg-emerald-500` teks putih.
- Pause: `bg-amber-500` teks `slate-900`.
- Finish/Hapus: `bg-rose-500` teks putih.
- Aksi netral/aktif: lime `#B9F51E` teks `#0D1112`.
- Semua tombol memakai `active:scale-[0.98]`/`active:scale-95` untuk umpan balik tekan.

### 5.2 Kartu & sheet
- Kartu: `rounded-xl border border-white/10 bg-[#151B1D]/70 p-3`.
- Sheet/panel turun: `animate-sheet-down` + backdrop `bg-black/60 backdrop-blur-sm`.
- Header sheet: ikon aksen dalam `rounded-xl bg-[#B9F51E]/15 text-[#B9F51E]`.

### 5.3 HUD rekaman
- Angka besar untuk metrik utama; label kecil `text-[10px] uppercase tracking-wide text-slate-400`.
- Titik status: `bg-emerald-400` (aktif, berdenyut), `bg-amber-400` (jeda).
- Semua kontrol yang melayang di peta mengikuti §3.2 (latar gelap solid).

### 5.4 Profil Atlet
- Tombol **Panduan Penggunaan**: kartu dengan border `border-[#B9F51E]/30`, ikon `BookOpen` di
  lingkaran lime, label tebal + sublabel, ikon `ExternalLink`. Native membuka Custom Tab.
- Tombol **Cek Pembaruan**: menampilkan status ("Memeriksa pembaruan…") dan detail kegagalan yang
  bisa ditindaklanjuti (network/not-found/invalid-manifest/download-failed/rejected).

### 5.5 Aksesibilitas
- Dialog: `role="dialog"`, `aria-modal="true"`, `aria-labelledby`; fokus dipindah ke tombol tutup
  saat dibuka dan kembali ke lonceng saat ditutup; `Escape` menutup.
- Toggle: `role="switch"` + `aria-checked`.
- Status: `role="status"` / `aria-live="polite"`.
- Badge unread: `aria-label` menyebut jumlah ("Notifikasi (N baru)").

## 6. Peta & Visualisasi 3D

- Kontrol peta memakai bahasa visual yang sama: bulat, gelap solid, border putih tipis.
- Flyover: garis rute lime `#B9F51E` dengan casing/glow; gradient reveal bertahap.
- Heatmap: cyan `#00E5FF` (jarang) → oranye `#FF6D00` (sedang) → merah `#FF1744` (sering).
- Sky: gradasi biru + horizon pucat (`mapSky.ts`) agar puncak 3D tidak menempel di void hitam.
- Mode hiking menambahkan jalur setapak amber `#D97706` (garis putus-putus 2.6 px).
