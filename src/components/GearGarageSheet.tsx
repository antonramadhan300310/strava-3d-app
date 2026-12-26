'use client';

import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bike,
  Footprints,
  Loader2,
  Pencil,
  Plus,
  Star,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useGearGarage } from '@/hooks/useGearGarage';
import type { ActivityRecord } from '@/lib/activity';
import {
  DEFAULT_GEAR_MAX_KM,
  GEAR_SPORT_META,
  computeGearStats,
  createGearItem,
  formatGearKm,
  formatGearSessions,
  formatGearWearLine,
  gearStatusMeta,
  type GearCategory,
  type GearItem,
  type GearSportType,
  type GearStat,
} from '@/lib/gearGarage';

type Props = {
  open: boolean;
  onClose: () => void;
  activities: ActivityRecord[];
};

type SheetTab = 'active' | 'retired';

type GearForm = {
  id: string | null;
  name: string;
  category: GearCategory;
  sportType: GearSportType;
  brand: string;
  initialDistanceKm: string;
  maxDistanceKm: string;
  isDefault: boolean;
  retired: boolean;
  notes: string;
  createdAt: string | null;
};

const CATEGORY_OPTIONS: { key: GearCategory; label: string; icon: React.ReactNode }[] = [
  { key: 'bike', label: 'Sepeda', icon: <Bike size={14} /> },
  { key: 'shoes', label: 'Sepatu', icon: <Footprints size={14} /> },
];

const SPORT_OPTIONS: GearSportType[] = ['cycling', 'running', 'hiking'];

function emptyForm(): GearForm {
  return {
    id: null,
    name: '',
    category: 'shoes',
    sportType: 'running',
    brand: '',
    initialDistanceKm: '0',
    maxDistanceKm: String(DEFAULT_GEAR_MAX_KM.shoes),
    isDefault: true,
    retired: false,
    notes: '',
    createdAt: null,
  };
}

function formForGear(gear: GearItem): GearForm {
  return {
    id: gear.id,
    name: gear.name,
    category: gear.category,
    sportType: gear.sportType,
    brand: gear.brand ?? '',
    initialDistanceKm: String(gear.initialDistanceKm),
    maxDistanceKm: String(gear.maxDistanceKm),
    isDefault: gear.isDefault,
    retired: gear.retired,
    notes: gear.notes ?? '',
    createdAt: gear.createdAt,
  };
}

function GearIcon({ category, size = 18 }: { category: GearCategory; size?: number }) {
  return category === 'bike' ? <Bike size={size} /> : <Footprints size={size} />;
}

export default function GearGarageSheet({ open, onClose, activities }: Props) {
  if (!open || typeof document === 'undefined') return null;
  return <GearGarageSheetContent onClose={onClose} activities={activities} />;
}

/** Mounted only while open, so a closed garage performs no cloud read. */
function GearGarageSheetContent({ onClose, activities }: Omit<Props, 'open'>) {
  const { gear, loading, lastStorage, saveGear, removeGear } = useGearGarage();
  const [tab, setTab] = useState<SheetTab>('active');
  const [form, setForm] = useState<GearForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const stats = useMemo(() => computeGearStats(gear, activities), [gear, activities]);

  const activeGear = stats.filter((stat) => !stat.gear.retired);
  const retiredGear = stats.filter((stat) => stat.gear.retired);
  const visible = tab === 'active' ? activeGear : retiredGear;

  const openCreate = () => {
    setForm(emptyForm());
    setError(null);
    setConfirmDelete(false);
  };

  const openEdit = (item: GearItem) => {
    setForm(formForGear(item));
    setError(null);
    setConfirmDelete(false);
  };

  const setCategory = (category: GearCategory) => {
    setForm((current) => {
      if (!current) return current;
      const previousDefault = DEFAULT_GEAR_MAX_KM[current.category];
      const nextDefault = DEFAULT_GEAR_MAX_KM[category];
      const maxUnchanged =
        current.maxDistanceKm.trim() === '' || current.maxDistanceKm === String(previousDefault);
      return {
        ...current,
        category,
        sportType:
          category === 'bike'
            ? 'cycling'
            : current.sportType === 'cycling'
              ? 'running'
              : current.sportType,
        maxDistanceKm: maxUnchanged ? String(nextDefault) : current.maxDistanceKm,
      };
    });
  };

  const setSport = (sportType: GearSportType) => {
    setForm((current) =>
      current ? { ...current, sportType, category: GEAR_SPORT_META[sportType].category } : current,
    );
  };

  const handleSave = async () => {
    if (!form) return;
    const name = form.name.trim();
    if (!name) {
      setError('Nama gear wajib diisi.');
      return;
    }
    const initialDistanceKm = Number(form.initialDistanceKm);
    const maxDistanceKm = Number(form.maxDistanceKm);
    if (!Number.isFinite(maxDistanceKm) || maxDistanceKm <= 0) {
      setError('Target batas km harus lebih dari 0.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const built = createGearItem({
        id: form.id ?? undefined,
        name,
        category: form.category,
        sportType: form.sportType,
        brand: form.brand.trim() || undefined,
        initialDistanceKm: Number.isFinite(initialDistanceKm) ? initialDistanceKm : 0,
        maxDistanceKm,
        isDefault: form.isDefault,
        notes: form.notes.trim() || undefined,
        createdAt: form.createdAt ?? undefined,
      });
      if (!built) {
        setError('Data gear tidak valid.');
        return;
      }
      await saveGear({ ...built, retired: form.retired });
      setForm(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Gagal menyimpan gear.');
    } finally {
      setSaving(false);
    }
  };

  const toggleRetired = async () => {
    if (!form?.id) return;
    const target = gear.find((item) => item.id === form.id);
    if (!target) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await saveGear({ ...target, retired: !target.retired });
      setForm(formForGear(saved));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Gagal mengubah status gear.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!form?.id) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await removeGear(form.id);
      setForm(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Gagal menghapus gear.');
    } finally {
      setSaving(false);
    }
  };

  const content = (
    <div className="fixed inset-0 z-[9999] flex items-end justify-center bg-[#0D1112]/80 backdrop-blur-sm sm:items-center">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="gear-garage-title"
        className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-[#151B1D] shadow-2xl sm:rounded-2xl"
      >
        <header className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
          <div className="min-w-0">
            <h2
              id="gear-garage-title"
              className="flex items-center gap-1.5 text-sm font-semibold text-slate-100"
            >
              <Wrench size={15} className="text-[#B9F51E]" />
              Garasi Gear
            </h2>
            <p className="mt-0.5 text-[10px] text-slate-400">
              Pantau keausan sepeda &amp; sepatu
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup garasi gear"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#1E2E16]"
          >
            <X size={18} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {form ? (
            <GearFormPanel
              form={form}
              setForm={setForm}
              setCategory={setCategory}
              setSport={setSport}
              saving={saving}
              error={error}
              confirmDelete={confirmDelete}
              onSave={handleSave}
              onToggleRetired={toggleRetired}
              onDelete={handleDelete}
              onCancel={() => {
                setForm(null);
                setError(null);
                setConfirmDelete(false);
              }}
            />
          ) : (
            <>
              <div className="mb-3 flex items-center gap-1 rounded-xl border border-white/10 bg-[#1E2E16]/60 p-1">
                {(
                  [
                    { key: 'active', label: 'Aktif', count: activeGear.length },
                    { key: 'retired', label: 'Pensiun', count: retiredGear.length },
                  ] as const
                ).map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => setTab(entry.key)}
                    aria-pressed={tab === entry.key}
                    className={`flex flex-1 items-center justify-center gap-1 rounded-lg py-2 text-[11px] font-semibold transition active:scale-95 ${
                      tab === entry.key
                        ? 'bg-[#B9F51E] text-[#0D1112]'
                        : 'text-slate-300 active:bg-[#2A3538]'
                    }`}
                  >
                    {entry.label}
                    <span
                      className={`rounded-full px-1.5 text-[9px] tabular-nums ${
                        tab === entry.key ? 'bg-white/25 text-[#0D1112]' : 'bg-[#2A3538] text-slate-300'
                      }`}
                    >
                      {entry.count}
                    </span>
                  </button>
                ))}
              </div>

              {loading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-slate-400">
                  <Loader2 size={16} className="animate-spin" />
                  Memuat garasi…
                </div>
              ) : visible.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/15 px-4 py-8 text-center">
                  <span className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-[#B9F51E]/10 text-[#B9F51E]">
                    <Bike size={20} />
                  </span>
                  <p className="text-[12px] font-semibold text-slate-200">
                    {tab === 'active' ? 'Garasi masih kosong' : 'Belum ada gear pensiun'}
                  </p>
                  <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
                    {tab === 'active'
                      ? 'Tambahkan sepeda atau sepatu agar jarak tiap aktivitas tercatat otomatis.'
                      : 'Gear yang dipensiunkan tetap menyimpan riwayat kilometernya.'}
                  </p>
                </div>
              ) : (
                <ul className="flex flex-col gap-2">
                  {visible.map((stat) => (
                    <li key={stat.gear.id}>
                      <GearCard stat={stat} onEdit={() => openEdit(stat.gear)} />
                    </li>
                  ))}
                </ul>
              )}

              {!form && (
                <button
                  type="button"
                  onClick={openCreate}
                  className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#B9F51E] py-2.5 text-[12px] font-bold text-[#0D1112] transition hover:bg-[#A5E012] active:scale-[0.99]"
                >
                  <Plus size={15} />
                  Tambah Gear
                </button>
              )}

              {lastStorage && (
                <p className="mt-2 text-center text-[9px] text-slate-500" role="status">
                  {lastStorage === 'cloud'
                    ? 'Tersimpan di cloud ALLMOVA.'
                    : 'Tersimpan di perangkat ini; akan dipakai saat offline.'}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}

function GearCard({ stat, onEdit }: { stat: GearStat; onEdit: () => void }) {
  const { gear, wearPercent, status } = stat;
  const meta = gearStatusMeta(status);
  const barWidth = Math.min(100, Math.max(0, wearPercent));

  return (
    <button
      type="button"
      onClick={onEdit}
      className="w-full rounded-xl border border-white/10 bg-[#1E2E16]/60 p-3 text-left transition active:scale-[0.99] active:bg-[#1E2E16]"
    >
      <div className="flex items-start gap-2.5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#B9F51E]/12 text-[#B9F51E]">
          <GearIcon category={gear.category} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[12px] font-semibold text-slate-100">{gear.name}</p>
              <p className="truncate text-[10px] text-slate-400">
                {gear.brand ? `${gear.brand} • ` : ''}
                {GEAR_SPORT_META[gear.sportType].label}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {gear.isDefault && !gear.retired && (
                <span className="flex items-center gap-0.5 rounded-full border border-[#B9F51E]/40 bg-[#B9F51E]/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wide text-[#B9F51E]">
                  <Star size={8} />
                  Default
                </span>
              )}
              <Pencil size={12} className="text-slate-500" />
            </div>
          </div>

          <div className="mt-2 flex items-end justify-between gap-2">
            <span className="text-[12px] font-bold tabular-nums text-slate-100">
              {formatGearWearLine(stat.distanceKm, gear.maxDistanceKm)}
            </span>
            <span
              className={`rounded-full border px-1.5 py-0.5 text-[8px] font-bold ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
          </div>

          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <span
              className={`block h-full rounded-full ${meta.trackClass}`}
              style={{ width: `${barWidth}%` }}
            />
          </div>

          <p className="mt-1 text-[9px] text-slate-500">
            {formatGearSessions(stat.sessionCount)} • {formatGearKm(wearPercent)}% terpakai
          </p>
        </div>
      </div>
    </button>
  );
}

function GearFormPanel({
  form,
  setForm,
  setCategory,
  setSport,
  saving,
  error,
  confirmDelete,
  onSave,
  onToggleRetired,
  onDelete,
  onCancel,
}: {
  form: GearForm;
  setForm: React.Dispatch<React.SetStateAction<GearForm | null>>;
  setCategory: (category: GearCategory) => void;
  setSport: (sportType: GearSportType) => void;
  saving: boolean;
  error: string | null;
  confirmDelete: boolean;
  onSave: () => void;
  onToggleRetired: () => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const fieldClass =
    'w-full rounded-xl border border-[#2A3538] bg-[#1E2E16] px-3 py-2 text-sm text-slate-100 outline-none focus:border-[#B9F51E]';

  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
          {form.id ? 'Edit Gear' : 'Tambah Gear'}
        </p>
        <button
          type="button"
          onClick={onCancel}
          className="text-[10px] font-semibold text-slate-400 active:scale-95"
        >
          Batal
        </button>
      </div>

      <label htmlFor="gear-name" className="mb-1 block text-[11px] text-slate-400">
        Nama gear
      </label>
      <input
        id="gear-name"
        value={form.name}
        onChange={(event) => setForm((current) => (current ? { ...current, name: event.target.value } : current))}
        className={`${fieldClass} mb-3`}
        placeholder="Polygon Strattos S5"
        autoFocus
      />

      <p className="mb-1 text-[11px] text-slate-400">Kategori</p>
      <div className="mb-3 grid grid-cols-2 gap-1" role="group" aria-label="Kategori gear">
        {CATEGORY_OPTIONS.map((option) => {
          const selected = form.category === option.key;
          return (
            <button
              key={option.key}
              type="button"
              onClick={() => setCategory(option.key)}
              aria-pressed={selected}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-[11px] font-semibold transition active:scale-95 ${
                selected
                  ? 'bg-[#B9F51E] text-[#0D1112]'
                  : 'bg-[#1E2E16] text-slate-300 active:bg-[#2A3538]'
              }`}
            >
              {option.icon}
              {option.label}
            </button>
          );
        })}
      </div>

      <p className="mb-1 text-[11px] text-slate-400">Olahraga</p>
      <div className="mb-3 grid grid-cols-3 gap-1" role="group" aria-label="Olahraga gear">
        {SPORT_OPTIONS.map((sport) => {
          const selected = form.sportType === sport;
          return (
            <button
              key={sport}
              type="button"
              onClick={() => setSport(sport)}
              aria-pressed={selected}
              className={`rounded-lg py-2 text-[11px] font-semibold transition active:scale-95 ${
                selected
                  ? 'bg-[#B9F51E] text-[#0D1112]'
                  : 'bg-[#1E2E16] text-slate-300 active:bg-[#2A3538]'
              }`}
            >
              {GEAR_SPORT_META[sport].label}
            </button>
          );
        })}
      </div>

      <div className="mb-3 grid grid-cols-2 gap-2">
        <div>
          <label htmlFor="gear-initial" className="mb-1 block text-[11px] text-slate-400">
            Km awal
          </label>
          <input
            id="gear-initial"
            inputMode="decimal"
            value={form.initialDistanceKm}
            onChange={(event) =>
              setForm((current) =>
                current ? { ...current, initialDistanceKm: event.target.value } : current,
              )
            }
            className={fieldClass}
          />
        </div>
        <div>
          <label htmlFor="gear-max" className="mb-1 block text-[11px] text-slate-400">
            Batas km / servis
          </label>
          <input
            id="gear-max"
            inputMode="decimal"
            value={form.maxDistanceKm}
            onChange={(event) =>
              setForm((current) =>
                current ? { ...current, maxDistanceKm: event.target.value } : current,
              )
            }
            className={fieldClass}
          />
        </div>
      </div>

      <label htmlFor="gear-brand" className="mb-1 block text-[11px] text-slate-400">
        Merek (opsional)
      </label>
      <input
        id="gear-brand"
        value={form.brand}
        onChange={(event) => setForm((current) => (current ? { ...current, brand: event.target.value } : current))}
        className={`${fieldClass} mb-3`}
        placeholder="Polygon"
      />

      <label htmlFor="gear-notes" className="mb-1 block text-[11px] text-slate-400">
        Catatan (opsional)
      </label>
      <textarea
        id="gear-notes"
        value={form.notes}
        onChange={(event) => setForm((current) => (current ? { ...current, notes: event.target.value } : current))}
        rows={2}
        className={`${fieldClass} mb-3 resize-none`}
        placeholder="Servis rantai tiap 500 km"
      />

      <button
        type="button"
        role="switch"
        aria-checked={form.isDefault}
        onClick={() => setForm((current) => (current ? { ...current, isDefault: !current.isDefault } : current))}
        className="mb-3 flex w-full items-center justify-between gap-2 rounded-xl border border-white/15 bg-[#1E2E16]/60 px-3 py-2 text-left"
      >
        <span className="min-w-0">
          <span className="block text-[11px] font-semibold text-slate-200">
            Gear default {GEAR_SPORT_META[form.sportType].label}
          </span>
          <span className="block text-[9px] text-slate-400">
            Otomatis dipilih saat menyimpan rekaman.
          </span>
        </span>
        <span
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
            form.isDefault ? 'bg-[#B9F51E]' : 'bg-[#2A3538]'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
              form.isDefault ? 'translate-x-[20px]' : 'translate-x-0.5'
            }`}
          />
        </span>
      </button>

      {error && (
        <p role="alert" className="mb-2 text-[11px] font-semibold text-rose-300">
          {error}
        </p>
      )}

      <button
        type="button"
        onClick={onSave}
        disabled={saving}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#B9F51E] py-3 text-sm font-semibold text-[#0D1112] transition hover:bg-[#A5E012] active:scale-[0.98] disabled:opacity-60"
      >
        {saving ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
        {saving ? 'Menyimpan…' : 'Simpan Gear'}
      </button>

      {form.id && (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={onToggleRetired}
            disabled={saving}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/15 py-2.5 text-[11px] font-semibold text-slate-300 transition active:scale-[0.98] disabled:opacity-60"
          >
            <Wrench size={13} />
            {form.retired ? 'Aktifkan Kembali' : 'Pensiunkan'}
          </button>
          <button
            type="button"
            onClick={onDelete}
            disabled={saving}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border py-2.5 text-[11px] font-semibold transition active:scale-[0.98] disabled:opacity-60 ${
              confirmDelete
                ? 'border-rose-500/60 bg-rose-500/15 text-rose-200'
                : 'border-rose-500/25 text-rose-300/90'
            }`}
          >
            <Trash2 size={13} />
            {confirmDelete ? 'Yakin hapus?' : 'Hapus'}
          </button>
        </div>
      )}
    </div>
  );
}
