import { promises as fs } from 'node:fs';
import path from 'node:path';
import { applyChanges, normalizeDoc, type SyncChanges, type SyncDoc } from './sync-merge';

/**
 * 云同步的服务端存储：单个 JSON 文件（默认 /app/data/sync.json，可用 SYNC_DATA_DIR 改目录）。
 * 一个部署实例 = 一份共享数据（同一访问密码下的所有设备共用），数据量很小，
 * 文件存储足够；写入用「临时文件 + rename」保证原子性，并在进程内串行化。
 */

function dataDir(): string {
  return process.env.SYNC_DATA_DIR || path.join(process.cwd(), 'data');
}

function filePath(): string {
  return path.join(dataDir(), 'sync.json');
}

export function isSyncEnabled(): boolean {
  return process.env.SYNC_ENABLED !== '0' && process.env.SYNC_ENABLED !== 'false';
}

let cache: SyncDoc | null = null;
let chain: Promise<unknown> = Promise.resolve();

async function load(): Promise<SyncDoc> {
  if (cache) return cache;
  try {
    const text = await fs.readFile(filePath(), 'utf8');
    cache = normalizeDoc(JSON.parse(text));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') console.error('[sync] 读取同步数据失败，按空数据处理：', err);
    cache = normalizeDoc(null);
  }
  return cache;
}

async function persist(doc: SyncDoc): Promise<void> {
  await fs.mkdir(dataDir(), { recursive: true });
  const tmp = `${filePath()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(doc), 'utf8');
  await fs.rename(tmp, filePath());
}

/** 串行执行，避免并发请求交错读写 */
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export function readDoc(): Promise<SyncDoc> {
  return serialize(load);
}

/**
 * 合并客户端变更。返回合并前的 rev（用于判断客户端是否落后）与合并后的文档。
 */
export function mergeChanges(changes: SyncChanges): Promise<{ before: number; doc: SyncDoc }> {
  return serialize(async () => {
    const doc = await load();
    const before = doc.rev;
    if (applyChanges(doc, changes)) {
      doc.rev = before + 1;
      await persist(doc);
    }
    return { before, doc };
  });
}
