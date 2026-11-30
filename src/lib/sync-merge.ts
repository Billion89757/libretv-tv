/**
 * 云同步的数据结构与合并规则（服务端与测试共用，纯函数）。
 *
 * 规则：
 * - 每条记录按自身时间戳（history.timestamp / progress.updatedAt / favorites.updatedAt）
 *   「后写者胜」；
 * - 删除以墓碑表示（`table:key` → 删除时间），墓碑时间 ≥ 记录时间则记录被删；
 *   删除后再次写入（时间更新）会自然复活；
 * - 各表按上限只保留最新的若干条，墓碑保留 60 天后清理。
 */

export type SyncTableName = 'history' | 'progress' | 'favorites';

/** 共享设置（点播源 / 订阅 / 直播源等），整份「后写者胜」 */
export interface SyncConfig {
  data: Record<string, unknown>;
  updatedAt: number;
}

export interface SyncDoc {
  history: Record<string, Record<string, unknown>>;
  progress: Record<string, Record<string, unknown>>;
  favorites: Record<string, Record<string, unknown>>;
  deleted: Record<string, number>;
  config?: SyncConfig;
  rev: number;
}

export interface SyncChanges {
  history?: Record<string, unknown>[];
  progress?: Record<string, unknown>[];
  favorites?: Record<string, unknown>[];
  deleted?: Record<string, number>;
  config?: SyncConfig;
}

/** 共享设置序列化后的上限（订阅导入几十个源也远小于此） */
const MAX_CONFIG_BYTES = 1024 * 1024;

export const TABLES: SyncTableName[] = ['history', 'progress', 'favorites'];

export const LIMITS: Record<SyncTableName, number> = {
  history: 100,
  progress: 1000,
  favorites: 500,
};

const TOMBSTONE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
/** 单次写入里每张表最多接收的条数（防止异常客户端灌爆存储） */
const MAX_INCOMING_PER_TABLE = 2000;
/** 单条记录序列化后最大字节数 */
const MAX_ENTRY_BYTES = 4096;

export function emptyDoc(): SyncDoc {
  return { history: {}, progress: {}, favorites: {}, deleted: {}, rev: 0 };
}

function keyOf(table: SyncTableName, entry: Record<string, unknown>): string | null {
  const k = table === 'progress' ? entry.key : entry.id;
  return typeof k === 'string' && k.length > 0 && k.length <= 600 ? k : null;
}

export function stampOf(table: SyncTableName, entry: Record<string, unknown>): number {
  const v = table === 'history' ? entry.timestamp : entry.updatedAt;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function isValidEntry(table: SyncTableName, entry: unknown): entry is Record<string, unknown> {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if (!keyOf(table, e) || stampOf(table, e) <= 0) return false;
  try {
    return JSON.stringify(e).length <= MAX_ENTRY_BYTES;
  } catch {
    return false;
  }
}

/**
 * 把客户端变更合并进文档（原地修改并返回是否有实际变化）。
 * now 参数便于测试；墓碑与记录时间都不允许超过 now + 1 天（防时钟异常的设备「永远胜出」）。
 */
export function applyChanges(doc: SyncDoc, changes: SyncChanges, now = Date.now()): boolean {
  let changed = false;
  const ceiling = now + 24 * 60 * 60 * 1000;

  for (const table of TABLES) {
    const incoming = Array.isArray(changes[table]) ? changes[table]!.slice(0, MAX_INCOMING_PER_TABLE) : [];
    for (const raw of incoming) {
      if (!isValidEntry(table, raw)) continue;
      const key = keyOf(table, raw)!;
      const rawStamp = stampOf(table, raw);
      const stamp = Math.min(rawStamp, ceiling);
      // 时钟超前的设备：时间戳按上限入库，避免这条记录永远胜出
      const entry =
        rawStamp > ceiling ? { ...raw, [table === 'history' ? 'timestamp' : 'updatedAt']: stamp } : raw;
      const tomb = doc.deleted[`${table}:${key}`];
      if (tomb !== undefined && tomb >= stamp) continue;
      const cur = doc[table][key];
      if (cur && stampOf(table, cur) >= stamp) continue;
      doc[table][key] = entry;
      if (tomb !== undefined) delete doc.deleted[`${table}:${key}`];
      changed = true;
    }
  }

  const deleted = changes.deleted && typeof changes.deleted === 'object' ? changes.deleted : {};
  let n = 0;
  for (const [k, rawTs] of Object.entries(deleted)) {
    if (++n > MAX_INCOMING_PER_TABLE * 3) break;
    if (typeof rawTs !== 'number' || !Number.isFinite(rawTs) || k.length > 620) continue;
    const i = k.indexOf(':');
    const table = k.slice(0, i) as SyncTableName;
    if (!TABLES.includes(table)) continue;
    const key = k.slice(i + 1);
    const ts = Math.min(rawTs, ceiling);
    const prev = doc.deleted[k];
    if (prev === undefined || prev < ts) {
      doc.deleted[k] = ts;
      changed = true;
    }
    const cur = doc[table][key];
    if (cur && stampOf(table, cur) <= ts) {
      delete doc[table][key];
      changed = true;
    }
  }

  const cfg = changes.config;
  if (
    cfg && typeof cfg === 'object' &&
    cfg.data && typeof cfg.data === 'object' && !Array.isArray(cfg.data) &&
    typeof cfg.updatedAt === 'number' && Number.isFinite(cfg.updatedAt) && cfg.updatedAt > 0
  ) {
    let size = Infinity;
    try {
      size = JSON.stringify(cfg.data).length;
    } catch {
      /* 不可序列化：丢弃 */
    }
    const stamp = Math.min(cfg.updatedAt, ceiling);
    if (size <= MAX_CONFIG_BYTES && (!doc.config || doc.config.updatedAt < stamp)) {
      doc.config = { data: cfg.data, updatedAt: stamp };
      changed = true;
    }
  }

  if (changed) prune(doc, now);
  return changed;
}

/** 按上限裁剪各表、清理过期墓碑 */
export function prune(doc: SyncDoc, now = Date.now()): void {
  for (const table of TABLES) {
    const entries = Object.entries(doc[table]);
    const limit = LIMITS[table];
    if (entries.length > limit) {
      entries.sort((a, b) => stampOf(table, b[1]) - stampOf(table, a[1]));
      doc[table] = Object.fromEntries(entries.slice(0, limit));
    }
  }
  for (const [k, ts] of Object.entries(doc.deleted)) {
    if (now - ts > TOMBSTONE_TTL_MS) delete doc.deleted[k];
  }
}

/** 读盘后的结构兜底：字段缺失或类型不对时回落为空 */
export function normalizeDoc(raw: unknown): SyncDoc {
  const d = emptyDoc();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Partial<SyncDoc>;
  for (const table of TABLES) {
    const t = r[table];
    if (t && typeof t === 'object' && !Array.isArray(t)) d[table] = t as SyncDoc[typeof table];
  }
  if (r.deleted && typeof r.deleted === 'object') d.deleted = r.deleted;
  if (typeof r.rev === 'number' && Number.isFinite(r.rev)) d.rev = r.rev;
  const c = r.config;
  if (c && typeof c === 'object' && c.data && typeof c.data === 'object' && typeof c.updatedAt === 'number') {
    d.config = { data: c.data, updatedAt: c.updatedAt };
  }
  return d;
}
