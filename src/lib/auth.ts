import crypto from 'node:crypto';

/**
 * 会话鉴权：httpOnly cookie + HMAC 签名。
 *
 * 相比旧版的改进：
 * - 页面源码不再下发 sha256(password)，前端拿不到任何可重放的凭证；
 * - 兼容模式「哈希即凭证」被彻底移除；
 * - 登录接口只接受 POST body，不再把明文密码放 query。
 */

export const SESSION_COOKIE = 'ltv_session';
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 天

export function getPassword(): string {
  return process.env.PASSWORD || '';
}

export function isPasswordConfigured(): boolean {
  return getPassword().length > 0;
}

function getSecret(): string {
  if (process.env.PROXY_SECRET) return process.env.PROXY_SECRET;
  return crypto.createHash('sha256').update(getPassword() + ':libretv::session-salt').digest('hex');
}

function hmac(payload: string): string {
  return crypto.createHmac('sha256', getSecret()).update(payload).digest('hex');
}

/**
 * 账号名：去首尾空格、英文转小写；1-32 位，允许中英文、数字、下划线、横线、点。
 * 不合法返回 null。
 */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const u = raw.trim().toLowerCase();
  if (u.length < 1 || u.length > 32) return null;
  return /^[\p{L}\p{N}_.-]+$/u.test(u) ? u : null;
}

/**
 * 账号密码表（可选）：USERS={"alice":"pwd1","bob":"pwd2"}。
 * 表里有的账号用各自密码；不在表里的账号用全站 PASSWORD（首次登录即创建）。
 * 设 ALLOW_NEW_USERS=0 时只允许表里的账号登录。
 */
function userTable(): Record<string, string> {
  const raw = process.env.USERS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const u = normalizeUsername(k);
      if (u && typeof v === 'string' && v) out[u] = v;
    }
    return out;
  } catch {
    console.warn('[LibreTV] USERS 不是合法的 JSON 对象，已忽略');
    return {};
  }
}

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}

/** 生成签名会话 token：`<expiresAtMs>.<base64url(账号)>.<hmac>` */
export function signSession(username: string): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = `${expiresAt}.${b64(username)}`;
  return { token: `${payload}.${hmac(payload)}`, expiresAt };
}

/** 校验会话 token，返回账号名；无效返回 null（旧版不带账号的 token 视为无效，需重新登录） */
export function verifySession(token: string | undefined | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [exp, user64, sig] = parts;
  const payload = `${exp}.${user64}`;
  const expected = hmac(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const expiresAt = parseInt(exp, 10);
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return null;
  try {
    return normalizeUsername(Buffer.from(user64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function safeEqual(input: string, expectedPassword: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(expectedPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

/** 校验账号密码（恒定时间比较） */
export function checkPassword(input: string, username: string): boolean {
  const table = userTable();
  if (username in table) return safeEqual(input, table[username]);
  if (process.env.ALLOW_NEW_USERS === '0' || process.env.ALLOW_NEW_USERS === 'false') return false;
  const password = getPassword();
  if (!password) return false;
  return safeEqual(input, password);
}

/** 从请求 Cookie 中解析当前账号；未登录返回 null */
export function userFromCookieHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(';');
  for (const c of cookies) {
    const eq = c.indexOf('=');
    if (eq === -1) continue;
    const name = c.slice(0, eq).trim();
    if (name === SESSION_COOKIE) {
      return verifySession(decodeURIComponent(c.slice(eq + 1).trim()));
    }
  }
  return null;
}

/** 从请求 Cookie 中解析会话 */
export function sessionFromCookieHeader(cookieHeader: string | null): boolean {
  return userFromCookieHeader(cookieHeader) !== null;
}

// —— 登录速率限制（内存实现，单实例部署足够；多实例可换 Redis） ——

const attemptMap = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 10 * 60 * 1000;

export function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = attemptMap.get(ip);
  if (!entry || now > entry.resetAt) {
    attemptMap.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (entry.count >= MAX_ATTEMPTS) return false;
  entry.count += 1;
  return true;
}

export function clearRateLimit(ip: string): void {
  attemptMap.delete(ip);
}

// 定期清理过期限流记录，避免长期运行下 Map 膨胀
if (typeof setInterval === 'function') {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of attemptMap) {
      if (now > entry.resetAt) attemptMap.delete(ip);
    }
  }, 60 * 1000);
  // 不阻止 Node 进程退出
  if (typeof timer.unref === 'function') timer.unref();
}
