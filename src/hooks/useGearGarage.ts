'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import {
  deleteGearItem,
  loadGearItems,
  saveGearItem,
  type GearStorageKind,
} from '@/lib/gearStorage';
import type { GearItem } from '@/lib/gearGarage';

export type GearGarageState = {
  gear: GearItem[];
  loading: boolean;
  /** Where the last write landed; `null` before the first save. */
  lastStorage: GearStorageKind | null;
  refresh: () => Promise<void>;
  saveGear: (item: GearItem) => Promise<GearItem>;
  removeGear: (gearId: string) => Promise<void>;
};

export function useGearGarage(): GearGarageState {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [gear, setGear] = useState<GearItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastStorage, setLastStorage] = useState<GearStorageKind | null>(null);

  const refresh = useCallback(async () => {
    if (!userId) {
      setGear([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setGear(await loadGearItems(userId));
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveGear = useCallback(
    async (item: GearItem) => {
      if (!userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
      const result = await saveGearItem(userId, item);
      setLastStorage(result.storage);
      setGear(await loadGearItems(userId));
      return result.item;
    },
    [userId],
  );

  const removeGear = useCallback(
    async (gearId: string) => {
      if (!userId) return;
      const storage = await deleteGearItem(userId, gearId);
      setLastStorage(storage);
      setGear((current) => current.filter((item) => item.id !== gearId));
    },
    [userId],
  );

  return { gear, loading, lastStorage, refresh, saveGear, removeGear };
}
