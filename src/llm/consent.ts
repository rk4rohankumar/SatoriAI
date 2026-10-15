import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from '@/src/db/supabase';

const KEY = 'satori.cloudConsent';

export async function readCachedConsent(): Promise<boolean | null> {
  try {
    const v = await AsyncStorage.getItem(KEY);
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

export async function writeCachedConsent(v: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, v ? '1' : '0');
  } catch {
    /* cache only */
  }
}

/**
 * Cloud consent from the profile row, falling back to the on-device cache
 * when the network is unavailable so routing still works offline.
 */
export async function loadConsent(userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('profiles')
    .select('cloud_consent')
    .eq('id', userId)
    .maybeSingle();
  if (!error && data) {
    const v = !!data.cloud_consent;
    void writeCachedConsent(v);
    return v;
  }
  return (await readCachedConsent()) ?? false;
}
