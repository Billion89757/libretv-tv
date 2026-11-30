import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { applyChanges, normalizeDoc, type SyncChanges, type SyncDoc } from './sync-merge';

/**
 * 云同步的服务端存储：每个账号一个 JSON 文件（默认目录 /app/data/users，可用 SYNC_DATA_DIR 改根目录）。
 * 文件名取账号名的哈希，避免特殊字符与路径穿越；数据量很小，文件存储足够；
 * 写入用「临时文件 + rename」保证原子性，并在进程内串行化。
 */

function dataDir(): string {
  return process.env.SYNC_DATA_DIR || path.join(process.cwd(), 'data');
}

function userDir(): string {
  return path.join(dataDir(), 'users');
}

function filePath(user: string): string {
  const id = crypto.createHash('sha256').update(user).digest('hex').slice(0, 24);
  return path.join(userDir(), `${id}.json`);
}

export function isSyncEnabled(): boolean {
  return process.env.SYNC_ENABLED !== '0' && process.env.SYNC_ENABLED !== 'false';
}

const cache = new Map<string, SyncDoc>();
let chain: Promise<unknown> = Promise.resolve();

async function load(user: string): Promise<SyncDoc> {
  const hit = cache.get(user);
  if (hit) return hit;
  let doc: SyncDoc;
  try {
    const text = await fs.readFile(filePath(user), 'utf8');
    doc = normalizeDoc(JSON.parse(text));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') console.error('[sync] 读取同步数据失败，按空数据处理：', err);
    doc = normalizeDoc(null);
  }
  // 账号多时只缓存最近使用的一批，其余按需读盘
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  cache.set(user, doc);
  return doc;
}

async function persist(user: string, doc: SyncDoc): Promise<void> {
  await fs.mkdir(userDir(), { recursive: true });
  const target = filePath(user);
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(doc), 'utf8');
  await fs.rename(tmp, target);
}

/** 串行执行，避免并发请求交错读写 */
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export function readDoc(user: string): Promise<SyncDoc> {
  return serialize(() => load(user));
}

/**
 * 合并客户端变更。返回合并前的 rev（用于判断客户端是否落后）与合并后的文档。
 */
export function mergeChanges(user: string, changes: SyncChanges): Promise<{ before: number; doc: SyncDoc }> {
  return serialize(async () => {
    const doc = await load(user);
    const before = doc.rev;
    if (applyChanges(doc, changes)) {
      doc.rev = before + 1;
      await persist(user, doc);
    }
    return { before, doc };
  });
}
