'use client';

import { useAppStore } from './store';

/**
 * 共享设置的云同步：点播源、订阅、直播源及少量播放偏好。
 * 在任一设备（网页 / 电视）上改过，其他设备下次同步时自动跟上，
 * 不必再登录 VPS 改环境变量。
 *
 * 整份设置「后写者胜」。只同步与设备无关的字段：
 * 源测速/健康度、画质缓存、封面加载方式、音量增强等按设备各自保留。
 */

export const SYNCED_CONFIG_KEYS = [
  'customAPIs',
  'selectedKeys',
  'subscriptions',
  'envKeysSeen',
  'envSubsSeen',
  'liveSubscriptions',
  'liveSelectedUrls',
  'liveFavorites',
  'liveEnvKeysSeen',
  'yellowFilter',
  'adFilter',
  'autoplayNext',
  'autoSkipSegments',
  'skipMarks',
  'doubanEnabled',
  'recommendSource',
  'recommendSourceTouched',
  'doubanCategories',
] as const;

const UPDATED_KEY = 'ltv_cfg_updated';
const PENDING_KEY = 'ltv_cfg_pending';
const INIT_KEY = 'ltv_cfg_initialized';

export interface RemoteConfig {
  data: Record<string, unknown>;
  updatedAt: number;
}

function ls(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getNum(key: string): number {
  const v = Number(ls()?.getItem(key));
  return Number.isFinite(v) ? v : 0;
}

function setItem(key: string, value: string | null): void {
  try {
    if (value === null) ls()?.removeItem(key);
    else ls()?.setItem(key, value);
  } catch {
    /* ignore */
  }
}

export function pickConfig(): Record<string, unknown> {
  const s = useAppStore.getState() as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SYNCED_CONFIG_KEYS) if (s[k] !== undefined) out[k] = s[k];
  return out;
}

export function isConfigInitialized(): boolean {
  return ls()?.getItem(INIT_KEY) === '1';
}

let lastSnapshot = '';
let lastRefs: unknown[] = [];
let applying = false;
let tracking = false;

/** 先比引用：搜索时健康度等字段高频写入，不必每次都序列化整份设置 */
function refsChanged(): boolean {
  const s = useAppStore.getState() as unknown as Record<string, unknown>;
  const refs = SYNCED_CONFIG_KEYS.map((k) => s[k]);
  const changed = refs.length !== lastRefs.length || refs.some((r, i) => r !== lastRefs[i]);
  lastRefs = refs;
  return changed;
}

/** 开始监听设置变化（须在 persist 恢复之后调用；重复调用无副作用） */
export function startConfigTracking(onChange: () => void): void {
  if (tracking) return;
  tracking = true;
  lastSnapshot = JSON.stringify(pickConfig());
  refsChanged();
  useAppStore.subscribe(() => {
    if (!refsChanged() || applying) return;
    const snap = JSON.stringify(pickConfig());
    if (snap === lastSnapshot) return;
    lastSnapshot = snap;
    // 首次与服务器对齐之前的变化（如本机启动时自动导入预置源）不算用户修改
    if (!isConfigInitialized()) return;
    setItem(UPDATED_KEY, String(Date.now()));
    setItem(PENDING_KEY, '1');
    onChange();
  });
}

/** 待推送的设置（没有本地修改时返回 undefined） */
export function pendingConfig(): RemoteConfig | undefined {
  if (ls()?.getItem(PENDING_KEY) !== '1') return undefined;
  return { data: pickConfig(), updatedAt: getNum(UPDATED_KEY) || Date.now() };
}

/** 推送成功：推送期间没有再改动才清除待推送标记 */
export function ackConfig(sent: RemoteConfig): void {
  if (getNum(UPDATED_KEY) === sent.updatedAt) setItem(PENDING_KEY, null);
}

function applyData(data: Record<string, unknown>): void {
  const patch: Record<string, unknown> = {};
  for (const k of SYNCED_CONFIG_KEYS) if (k in data) patch[k] = data[k];
  applying = true;
  try {
    useAppStore.setState(patch as never);
  } finally {
    applying = false;
  }
  lastSnapshot = JSON.stringify(pickConfig());
  refsChanged();
}

/**
 * 合并服务器上的设置。返回 true 表示本机需要把自己的设置推上去（服务器还没有设置时）。
 * - 本机首次同步：服务器有就整份采用；服务器没有就以本机为准上传；
 * - 之后：服务器的更新时间更晚才覆盖本机。
 */
export function applyRemoteConfig(remote: RemoteConfig | undefined): boolean {
  if (!isConfigInitialized()) {
    setItem(INIT_KEY, '1');
    if (remote && remote.data) {
      applyData(remote.data);
      setItem(UPDATED_KEY, String(remote.updatedAt));
      setItem(PENDING_KEY, null);
      return false;
    }
    setItem(UPDATED_KEY, String(Date.now()));
    setItem(PENDING_KEY, '1');
    return true;
  }
  if (remote && remote.data && remote.updatedAt > getNum(UPDATED_KEY)) {
    applyData(remote.data);
    setItem(UPDATED_KEY, String(remote.updatedAt));
    setItem(PENDING_KEY, null);
  }
  return false;
}
