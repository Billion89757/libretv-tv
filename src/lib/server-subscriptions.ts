import crypto from 'node:crypto';
import { checkUpstreamAllowed, isValidProxyUrl } from './ssrf';
import { fetchUpstream } from './fetch-utils';
import { parseSubscriptionJson, parseSubscriptionPayload } from './tvbox-parser';
import { isAdultFilterEnforced, looksLikeAdultSource } from './cms-parser';
import type { LiveSourceConfig, SourceConfig } from './types';

/**
 * 服务器端订阅（SERVER_SUBSCRIPTIONS）：由 VPS 自己拉取订阅列表，
 * 解析出的点播源 / 直播源与 DEFAULT_SOURCES 一样作为「预置源」下发给所有设备。
 *
 * 与 DEFAULT_SUBSCRIPTIONS（各设备各自导入）不同：源列表只在服务器上维护，
 * 每台设备打开即用，不依赖设备之间的设置同步；订阅更新后自动生效（6 小时刷新一次）。
 *
 * 源的 key 由地址哈希得到，订阅顺序变化不影响已有的观看记录。
 */

const TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;

interface Cache {
  sources: SourceConfig[];
  liveSources: LiveSourceConfig[];
  fetchedAt: number;
  ok: boolean;
}

let cache: Cache | null = null;
let inflight: Promise<Cache> | null = null;

export function getServerSubscriptionUrls(): string[] {
  const raw = (process.env.SERVER_SUBSCRIPTIONS || '').trim();
  if (!raw) return [];
  let list: unknown;
  try {
    list = raw.startsWith('[') ? JSON.parse(raw) : raw.split(/[\s,]+/);
  } catch {
    console.warn('[LibreTV] SERVER_SUBSCRIPTIONS 不是合法的 JSON 数组，已忽略');
    return [];
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u.trim())).map((u) => u.trim()))];
}

function keyOf(prefix: string, url: string): string {
  return `${prefix}_${crypto.createHash('sha1').update(url).digest('hex').slice(0, 10)}`;
}

async function fetchOne(url: string) {
  const verdict = await checkUpstreamAllowed(url);
  if (!verdict.ok) throw new Error(verdict.reason);
  const res = await fetchUpstream(url, { timeoutMs: 10_000, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseSubscriptionPayload(parseSubscriptionJson(await res.text()));
}

async function refresh(urls: string[]): Promise<Cache> {
  const results = await Promise.allSettled(urls.map(fetchOne));
  const sources: SourceConfig[] = [];
  const liveSources: LiveSourceConfig[] = [];
  const seenVod = new Set<string>();
  const seenLive = new Set<string>();
  let okCount = 0;
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.warn(`[LibreTV] 服务器订阅拉取失败 ${urls[i]}：`, r.reason instanceof Error ? r.reason.message : r.reason);
      return;
    }
    okCount++;
    for (const s of r.value.sources) {
      // 服务器强制成人过滤时，成人源（标记了 isAdult 或名字像成人站）不下发
      if (isAdultFilterEnforced() && (s.isAdult || looksLikeAdultSource(s.name))) continue;
      const u = s.url.replace(/\/+$/, '');
      if (!isValidProxyUrl(u) || seenVod.has(u)) continue;
      seenVod.add(u);
      sources.push({ key: keyOf('srv', u), name: s.name, url: u, detail: s.detail, isAdult: s.isAdult });
    }
    for (const s of r.value.liveSources) {
      const u = s.url.trim();
      if (seenLive.has(u)) continue;
      seenLive.add(u);
      liveSources.push({ key: keyOf('srvlive', u), name: s.name || u, url: u, epg: s.epg });
    }
  });
  const next: Cache = { sources, liveSources, fetchedAt: Date.now(), ok: okCount > 0 };
  // 全部失败时保留上一次成功的结果
  if (!next.ok && cache?.ok) return { ...cache, fetchedAt: Date.now() - TTL_MS + RETRY_MS };
  return next;
}

/** 取服务器订阅解析出的源（首次会等待拉取完成，之后过期在后台刷新） */
export async function getServerSubscriptionSources(): Promise<{ sources: SourceConfig[]; liveSources: LiveSourceConfig[] }> {
  const urls = getServerSubscriptionUrls();
  if (urls.length === 0) return { sources: [], liveSources: [] };
  const stale = !cache || Date.now() - cache.fetchedAt > (cache.ok ? TTL_MS : RETRY_MS);
  if (stale && !inflight) {
    inflight = refresh(urls)
      .then((c) => (cache = c))
      .finally(() => {
        inflight = null;
      });
  }
  if (!cache && inflight) await inflight.catch(() => {});
  return { sources: cache?.sources ?? [], liveSources: cache?.liveSources ?? [] };
}
