/**
 * 本地数据变更信号（云同步用）。
 *
 * db.ts 的写操作在这里登记「哪张表的哪条记录变了 / 被删了」，
 * cloud-sync.ts 订阅后按节流把变更推到服务器。单独成模块是为了避免
 * db.ts ↔ cloud-sync.ts 的运行时循环引用。
 *
 * 待推送队列与删除墓碑都存 localStorage：页面在推送前被关掉也不会丢，
 * 下次打开时补推。
 */

export type SyncTable = 'history' | 'progress' | 'favorites';

const PENDING_KEY = 'ltv_sync_pending';
const TOMBSTONE_KEY = 'ltv_sync_tombstones';

type Listener = () => void;
const listeners = new Set<Listener>();

/** 待推送记录：`table:key` → 变更序号（推送成功后只移除序号未变的项） */
let pending: Record<string, number> | null = null;
/** 本地删除墓碑：`table:key` → 删除时间 */
let tombstones: Record<string, number> | null = null;
let seq = 0;

function hasStorage(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.localStorage;
  } catch {
    return false;
  }
}

function load(key: string): Record<string, number> {
  if (!hasStorage()) return {};
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function save(key: string, value: Record<string, number>): void {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 配额满等异常静默：最多少推一次，下次全量对齐时补上 */
  }
}

function pendingMap(): Record<string, number> {
  if (!pending) pending = load(PENDING_KEY);
  return pending;
}

function tombstoneMap(): Record<string, number> {
  if (!tombstones) tombstones = load(TOMBSTONE_KEY);
  return tombstones;
}

export function syncKey(table: SyncTable, key: string): string {
  return `${table}:${key}`;
}

export function parseSyncKey(k: string): { table: SyncTable; key: string } | null {
  const i = k.indexOf(':');
  if (i <= 0) return null;
  const table = k.slice(0, i);
  if (table !== 'history' && table !== 'progress' && table !== 'favorites') return null;
  return { table, key: k.slice(i + 1) };
}

/** 应用远端数据时置位：这期间的本地写入来自同步本身，不应再推回去 */
let applyingRemote = false;
export function setApplyingRemote(v: boolean): void {
  applyingRemote = v;
}

function notify(): void {
  for (const l of listeners) {
    try {
      l();
    } catch {
      /* 订阅方异常不影响写入 */
    }
  }
}

/** 记录一条新增/修改 */
export function markChanged(table: SyncTable, key: string): void {
  if (applyingRemote) return;
  const k = syncKey(table, key);
  const p = pendingMap();
  p[k] = ++seq + Date.now();
  // 重新写入意味着「复活」：撤销本地墓碑（时间戳更新的记录在服务端合并时也会胜出）
  const t = tombstoneMap();
  if (k in t) {
    delete t[k];
    save(TOMBSTONE_KEY, t);
  }
  save(PENDING_KEY, p);
  notify();
}

/** 记录一条删除 */
export function markDeleted(table: SyncTable, key: string): void {
  if (applyingRemote) return;
  const k = syncKey(table, key);
  const t = tombstoneMap();
  t[k] = Date.now();
  save(TOMBSTONE_KEY, t);
  const p = pendingMap();
  p[k] = ++seq + Date.now();
  save(PENDING_KEY, p);
  notify();
}

export function markDeletedMany(table: SyncTable, keys: string[]): void {
  if (applyingRemote || keys.length === 0) return;
  const now = Date.now();
  const t = tombstoneMap();
  const p = pendingMap();
  for (const key of keys) {
    const k = syncKey(table, key);
    t[k] = now;
    p[k] = ++seq + now;
  }
  save(TOMBSTONE_KEY, t);
  save(PENDING_KEY, p);
  notify();
}

/** 当前待推送项的快照（推送前取，成功后用 ackPending 精确出队） */
export function snapshotPending(): Record<string, number> {
  return { ...pendingMap() };
}

export function snapshotTombstones(): Record<string, number> {
  return { ...tombstoneMap() };
}

/** 推送成功后出队：只移除推送期间没有再次变化的项 */
export function ackPending(sent: Record<string, number>): void {
  const p = pendingMap();
  const t = tombstoneMap();
  let tombChanged = false;
  for (const [k, v] of Object.entries(sent)) {
    if (p[k] === v) {
      delete p[k];
      // 服务端已持有该墓碑，本地可以丢弃
      if (k in t) {
        delete t[k];
        tombChanged = true;
      }
    }
  }
  save(PENDING_KEY, p);
  if (tombChanged) save(TOMBSTONE_KEY, t);
}

/** 首次同步：把本地已有记录全部登记为待推送 */
export function markAllChanged(entries: { table: SyncTable; key: string }[]): void {
  const p = pendingMap();
  for (const e of entries) p[syncKey(e.table, e.key)] = ++seq + Date.now();
  save(PENDING_KEY, p);
}

export function onLocalChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
