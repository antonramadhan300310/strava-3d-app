'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { BellRing, CalendarDays, Loader2, PlayCircle } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import {
  DEFAULT_WORKOUT_REMINDER,
  WORKOUT_REMINDER_DAYS,
  describeTestReminderResult,
  formatReminderDays,
  formatReminderTime,
  loadWorkoutReminder,
  nextReminderAt,
  parseReminderTime,
  saveWorkoutReminder,
  sendTestWorkoutReminder,
  type WorkoutReminderSettings,
} from '@/lib/workoutReminder';

const NOTICE_MS = 7000;

export default function WorkoutReminderSection() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const native = Capacitor.isNativePlatform();

  const [settings, setSettings] = useState<WorkoutReminderSettings>(() => ({
    ...DEFAULT_WORKOUT_REMINDER,
    weekdays: [...DEFAULT_WORKOUT_REMINDER.weekdays],
  }));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setSettings(loadWorkoutReminder(userId));
  }, [userId]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const nextLabel = useMemo(() => {
    const next = nextReminderAt(settings);
    if (next === null) return null;
    return new Date(next).toLocaleString('id-ID', {
      weekday: 'long',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [settings]);

  const persist = useCallback(
    async (next: WorkoutReminderSettings) => {
      setSettings(next);
      setSaving(true);
      setNotice(null);
      try {
        const saved = await saveWorkoutReminder(userId, next);
        setSettings(saved.settings);
        if (next.enabled) {
          if (!native) {
            setNotice({ tone: 'error', text: 'Pengingat lokal hanya berbunyi di aplikasi Android.' });
          } else if (!saved.result.permission) {
            setNotice({
              tone: 'error',
              text: saved.result.error ?? 'Izin notifikasi ditolak. Aktifkan di pengaturan Android.',
            });
          } else if (saved.result.error) {
            setNotice({
              tone: 'error',
              text: `Jadwal pengingat gagal: ${saved.result.error}`,
            });
          } else if (saved.result.scheduled === 0) {
            setNotice({
              tone: 'error',
              text: 'Jadwal belum tersimpan. Periksa izin notifikasi & alarm di pengaturan Android.',
            });
          } else {
            const exactNote =
              saved.result.exactAlarm === 'denied'
                ? ' Izin alarm presisi belum aktif; Android bisa menunda notifikasi.'
                : '';
            const channelNote = saved.result.channelError
              ? ` Channel notifikasi gagal dibuat (${saved.result.channelError}).`
              : '';
            setNotice({
              tone: 'ok',
              text: `Jadwal pengingat disimpan di perangkat ini.${exactNote}${channelNote}`,
            });
          }
        }
      } catch {
        setNotice({
          tone: 'error',
          text: 'Pengingat gagal disimpan di perangkat ini.',
        });
      } finally {
        setSaving(false);
      }
    },
    [native, userId],
  );

  const toggleDay = (day: number) => {
    const weekdays = settings.weekdays.includes(day)
      ? settings.weekdays.filter((value) => value !== day)
      : [...settings.weekdays, day].sort((a, b) => a - b);
    void persist({ ...settings, weekdays });
  };

  const changeTime = (value: string) => {
    const parsed = parseReminderTime(value);
    if (!parsed) return;
    void persist({ ...settings, hour: parsed.hour, minute: parsed.minute });
  };

  const runTest = async () => {
    if (testing) return;
    setTesting(true);
    setNotice(null);
    try {
      const result = await sendTestWorkoutReminder();
      setNotice(describeTestReminderResult(result));
    } catch {
      setNotice({ tone: 'error', text: 'Tes pengingat gagal dijalankan.' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="mt-3 rounded-xl border border-white/10 bg-[#151B1D]/70 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
          <BellRing size={11} />
          Pengingat Olahraga
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={settings.enabled}
          aria-label="Aktifkan pengingat olahraga"
          onClick={() => void persist({ ...settings, enabled: !settings.enabled })}
          className={`relative h-6 w-11 shrink-0 rounded-full transition ${
            settings.enabled ? 'bg-[#B9F51E]' : 'bg-[#2A3538]'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-[#0D1112] transition-all ${
              settings.enabled ? 'left-[1.4rem]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
        Notifikasi lokal tanpa internet, dijadwalkan langsung oleh HP-mu.
      </p>

      <div className={`mt-2.5 ${settings.enabled ? '' : 'pointer-events-none opacity-50'}`}>
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[#1E2E16]/70 px-3 py-2">
          <span className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <CalendarDays size={13} className="text-slate-400" />
            Jam pengingat
          </span>
          <input
            type="time"
            value={formatReminderTime(settings.hour, settings.minute)}
            onChange={(event) => changeTime(event.target.value)}
            disabled={saving}
            aria-label="Jam pengingat olahraga"
            className="rounded-lg border border-[#2A3538] bg-[#0D1112] px-2 py-1 text-[12px] font-semibold tabular-nums text-slate-100 outline-none focus:border-[#B9F51E]"
          />
        </div>

        <div className="mt-2 flex flex-wrap gap-1.5">
          {WORKOUT_REMINDER_DAYS.map((day) => {
            const active = settings.weekdays.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                aria-pressed={active}
                aria-label={day.label}
                onClick={() => toggleDay(day.value)}
                disabled={saving}
                className={`h-7 min-w-9 rounded-lg px-1.5 text-[10px] font-semibold transition ${
                  active
                    ? 'bg-[#B9F51E] text-[#0D1112]'
                    : 'border border-white/15 text-slate-300'
                }`}
              >
                {day.short}
              </button>
            );
          })}
        </div>

        <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
          {formatReminderDays(settings.weekdays)}
          {settings.enabled && nextLabel ? ` • Berikutnya ${nextLabel}` : ''}
        </p>
        {settings.enabled && settings.weekdays.length === 0 && (
          <p className="mt-1 text-[10px] font-medium text-amber-300">
            Pilih minimal satu hari agar pengingat berbunyi.
          </p>
        )}
      </div>

      <button
        type="button"
        onClick={() => void runTest()}
        disabled={testing || !native}
        className="mt-2.5 flex w-full items-center justify-center gap-2 rounded-xl border border-[#B9F51E]/35 py-2.5 text-[11px] font-semibold text-[#B9F51E] transition active:scale-[0.98] disabled:opacity-50"
      >
        {testing ? <Loader2 size={14} className="animate-spin" /> : <PlayCircle size={14} />}
        Tes Pengingat
      </button>

      {!native && (
        <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
          Tes dan pengingat lokal hanya berjalan di aplikasi Android.
        </p>
      )}

      {notice && (
        <p
          role="status"
          className={`mt-2 text-[10px] font-medium leading-relaxed ${
            notice.tone === 'ok' ? 'text-[#B9F51E]' : 'text-rose-300'
          }`}
        >
          {notice.text}
        </p>
      )}
    </section>
  );
}
