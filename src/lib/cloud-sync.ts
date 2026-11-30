'use client';

import type { Table } from 'dexie';
import { db, MAX_HISTORY } from './db';
import { useAppStore } from './store';
import {
  ackConfig,
  applyRemoteConfig,
  isConfigInitialized,
  pendingConfig,
  startConfigTracking,
  type RemoteConfig,
} from './config-sync';
import {
  ackPending,
  markAllChanged,
  onLocalChange,
  parseSyncKey,
  setApplyingRemote,
  snapshotPending,
  snapshotTombstones,
  type SyncTable,
} from './sync-signal';

/**
 * 云同步客户端：把播放记录 / 进度 / 收藏同步到部署本站的服务器。
 *
 * - 本地写入（db.ts）登记变更 → 节流 8 秒推一次（播放中进度持续变化时约每 8 秒一次）；
 * - 页面切到后台 / 关闭时立即推（keepalive，关页也能送达）；
 * - 回到前台、每 60 秒、登录后各拉一次；服务端版本号没变就只交换一个数字，几乎无流量；
 * - 冲突按记录时间「后写者胜」，删除用墓碑传播。
 */

const REV_KEY = 'ltv_sync_rev';
const INIT_KEY = 'ltv_sync_initialized';
const PUSH_DELAY_MS = 8_000;
const PULL_INTERVAL_MS = 60_000;

type Row = Record<string, unknown>;
interface RemoteDoc {
  history: Record<string, Row>;
  progress: Record<string, Row>;
  favorites: Record<string, Row>;
  deleted: Record<string, number>;
  config?: RemoteConfig;
  rev: number;
}

let started = false;
let disabled = false;
let inflight: Promise<void> | null = null;
let again = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;

function getRev(): number {
  try {
    const v = Number(localStorage.getItem(REV_KEY));
    return Number.isFinite(v) && localStorage.getItem(REV_KEY) !== null ? v : -1;
  } catch {
    return -1;
  }
}

function setRev(rev: number): void {
  try {
    localStorage.setItem(REV_KEY, String(rev));
  } catch {
    /* ignore */
  }
}

function tableOf(table: SyncTable): Table<Row, string> {
  const t = table === 'history' ? db.history : table === 'progress' ? db.progress : db.favorites;
  return t as unknown as Table<Row, string>;
}

function stampOf(table: SyncTable, row: Row | undefined): number {
  if (!row) return 0;
  const v = table === 'history' ? row.timestamp : row.updatedAt;
  return typeof v === 'number' ? v : 0;
}

/** 首次在本设备开启同步：把已有本地数据全部登记为待推送 */
async function seedIfNeeded(): Promise<void> {
  try {
    if (localStorage.getItem(INIT_KEY)) return;
  } catch {
    return;
  }
  const [h, p, f] = await Promise.all([
    db.history.toCollection().primaryKeys(),
    db.progress.orderBy('updatedAt').reverse().limit(1000).primaryKeys(),
    db.favorites.toCollection().primaryKeys(),
  ]);
  markAllChanged([
    ...h.map((key) => ({ table: 'history' as const, key: String(key) })),
    ...p.map((key) => ({ table: 'progress' as const, key: String(key) })),
    ...f.map((key) => ({ table: 'favorites' as const, key: String(key) })),
  ]);
  try {
    localStorage.setItem(INIT_KEY, '1');
  } catch {
    /* ignore */
  }
}

async function buildChanges(pending: Record<string, number>) {
  const tombs = snapshotTombstones();
  const changes = {
    history: [] as Row[],
    progress: [] as Row[],
    favorites: [] as Row[],
    deleted: {} as Record<string, number>,
  };
  for (const k of Object.keys(pending)) {
    const parsed = parseSyncKey(k);
    if (!parsed) continue;
    if (k in tombs) {
      changes.deleted[k] = tombs[k];
      continue;
    }
    const row = await tableOf(parsed.table).get(parsed.key);
    if (row) changes[parsed.table].push(row);
  }
  return changes;
}

/** 把服务端文档合并进本地 IndexedDB（只覆盖更旧的记录；墓碑删除本地旧记录） */
async function applyRemote(doc: RemoteDoc): Promise<void> {
  const localTombs = snapshotTombstones();
  setApplyingRemote(true);
  try {
    await db.transaction('rw', db.history, db.progress, db.favorites, async () => {
      for (const table of ['history', 'progress', 'favorites'] as const) {
        const store = tableOf(table);
        const remoteRows = Object.values(doc[table] || {});
        if (remoteRows.length === 0) continue;
        const keys = remoteRows.map((r) => String(table === 'progress' ? r.key : r.id));
        const locals = await store.bulkGet(keys);
        const toPut: Row[] = [];
        remoteRows.forEach((r, i) => {
          const k = `${table}:${keys[i]}`;
          // 本地刚删、还没推上去的记录不要被远端旧数据复活
          if (k in localTombs && localTombs[k] >= stampOf(table, r)) return;
          if (stampOf(table, r) > stampOf(table, locals[i])) toPut.push(r);
        });
        if (toPut.length) await store.bulkPut(toPut);
      }
      for (const [k, ts] of Object.entries(doc.deleted || {})) {
        const parsed = parseSyncKey(k);
        if (!parsed) continue;
        const store = tableOf(parsed.table);
        const local = await store.get(parsed.key);
        if (local && stampOf(parsed.table, local) <= ts) await store.delete(parsed.key);
      }
      // 历史条数与服务端上限保持一致
      const count = await db.history.count();
      if (count > MAX_HISTORY) {
        const oldest = await db.history.orderBy('timestamp').limit(count - MAX_HISTORY).primaryKeys();
        await db.history.bulkDelete(oldest);
      }
    });
  } finally {
    setApplyingRemote(false);
  }
}

async function doSync(opts: { keepalive?: boolean } = {}): Promise<void> {
  if (disabled) return;
  await seedIfNeeded();
  const pending = snapshotPending();
  const changes: Awaited<ReturnType<typeof buildChanges>> & { config?: RemoteConfig } = await buildChanges(pending);
  const cfg = pendingConfig();
  if (cfg) changes.config = cfg;
  // 本机还没和服务器对齐过设置：要求返回完整文档
  const sinceRev = isConfigInitialized() ? getRev() : -1;
  const body = JSON.stringify({ changes, sinceRev });
  const res = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    keepalive: opts.keepalive && body.length < 60_000,
    body,
  });
  if (res.status === 404) {
    // 服务器关闭了同步：本次会话不再尝试
    disabled = true;
    return;
  }
  if (!res.ok) throw new Error(`同步失败 ${res.status}`);
  const data = (await res.json()) as { rev: number; doc?: RemoteDoc };
  ackPending(pending);
  if (cfg) ackConfig(cfg);
  if (data.doc) {
    await applyRemote(data.doc);
    // 服务器还没有设置（第一台设备）：把本机设置推上去
    if (applyRemoteConfig(data.doc.config)) again = true;
  }
  setRev(data.rev);
}

/** 立即同步一次（并发调用合并：进行中的请求结束后再补跑一次） */
export function syncNow(opts: { keepalive?: boolean } = {}): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = doSync(opts)
    .catch(() => {
      /* 网络错误静默：变更仍在队列里，下次再推 */
    })
    .finally(() => {
      inflight = null;
      if (again) {
        again = false;
        void syncNow();
      }
    });
  return inflight;
}

function schedulePush(): void {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void syncNow();
  }, PUSH_DELAY_MS);
}

export function isCloudSyncStarted(): boolean {
  return started;
}

/** 登录确认后调用一次即可：启动自动同步（重复调用无副作用） */
export function startCloudSync(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  onLocalChange(schedulePush);
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    startConfigTracking(schedulePush);
    void syncNow();
  };
  // 设置要等本地持久化状态恢复后再对比，否则会把出厂默认值当成修改
  if (useAppStore.persist.hasHydrated()) begin();
  else useAppStore.persist.onFinishHydration(() => begin());
  setInterval(() => {
    if (document.visibilityState === 'visible') void syncNow();
  }, PULL_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncNow();
    else {
      if (pushTimer) {
        clearTimeout(pushTimer);
        pushTimer = null;
      }
      void syncNow({ keepalive: true });
    }
  });
  window.addEventListener('pagehide', () => void syncNow({ keepalive: true }));
}
