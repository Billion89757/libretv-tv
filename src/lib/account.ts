'use client';

import { db } from './db';
import { useAppStore } from './store';
import { SYNCED_CONFIG_KEYS } from './config-sync';

/**
 * 本机账号切换：播放记录 / 收藏 / 源设置按账号隔离。
 *
 * - 同一账号：什么都不做；
 * - 本机第一次带账号登录（旧版本没有账号）：保留本机数据，清掉同步进度，
 *   让这些数据重新上传到当前账号；
 * - 换了另一个账号：清空本机的观看记录、收藏和源设置，再从新账号同步下来，
 *   避免上一个账号的数据混进来。
 */

const ACCOUNT_KEY = 'ltv_account';
const LAST_USERNAME_KEY = 'ltv_last_username';

const SYNC_META_KEYS = [
  'ltv_sync_rev',
  'ltv_sync_initialized',
  'ltv_sync_pending',
  'ltv_sync_tombstones',
  'ltv_cfg_updated',
  'ltv_cfg_pending',
  'ltv_cfg_initialized',
];

function ls(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function currentAccount(): string | null {
  return ls()?.getItem(ACCOUNT_KEY) ?? null;
}

export function lastUsername(): string {
  return ls()?.getItem(LAST_USERNAME_KEY) ?? '';
}

export function rememberUsername(name: string): void {
  try {
    ls()?.setItem(LAST_USERNAME_KEY, name);
  } catch {
    /* ignore */
  }
}

/** 登录确认后、启动同步前调用。返回 true 表示本机数据被重置过 */
export async function prepareAccount(user: string): Promise<boolean> {
  const storage = ls();
  if (!storage) return false;
  const prev = storage.getItem(ACCOUNT_KEY);
  if (prev === user) return false;

  for (const k of SYNC_META_KEYS) storage.removeItem(k);

  if (prev !== null) {
    // 换账号：清空上一个账号留在本机的数据
    await Promise.all([db.history.clear(), db.progress.clear(), db.favorites.clear(), db.searchHistory.clear()]);
    const initial = useAppStore.getInitialState() as unknown as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const k of SYNCED_CONFIG_KEYS) patch[k] = initial[k];
    useAppStore.setState(patch as never);
  }

  storage.setItem(ACCOUNT_KEY, user);
  return true;
}
