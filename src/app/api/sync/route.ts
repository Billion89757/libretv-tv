import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { userFromCookieHeader } from '@/lib/auth';
import { isSyncEnabled, mergeChanges, readDoc } from '@/lib/sync-store';
import type { SyncChanges } from '@/lib/sync-merge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** 拉取当前账号的完整同步数据（播放记录 / 进度 / 收藏 / 设置 / 删除墓碑） */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isSyncEnabled()) return jsonError('服务器未开启同步', 404);
  const user = userFromCookieHeader(req.headers.get('cookie'));
  if (!user) return jsonError('未登录', 401);
  const doc = await readDoc(user);
  return NextResponse.json({ rev: doc.rev, doc }, { headers: { 'Cache-Control': 'no-store' } });
}

/**
 * 推送本地变更并取回结果。
 * body: { changes: SyncChanges, sinceRev: number }
 * 客户端的 sinceRev 与合并前的服务端版本一致时只回 rev（说明没有别的设备写过），
 * 否则附带完整文档供客户端对齐。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isSyncEnabled()) return jsonError('服务器未开启同步', 404);
  const user = userFromCookieHeader(req.headers.get('cookie'));
  if (!user) return jsonError('未登录', 401);

  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return jsonError('同步数据过大', 413);

  let body: { changes?: SyncChanges; sinceRev?: number };
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return jsonError('同步数据过大', 413);
    body = JSON.parse(text);
  } catch {
    return jsonError('请求格式错误', 400);
  }

  const { before, doc } = await mergeChanges(user, body.changes || {});
  const behind = typeof body.sinceRev !== 'number' || body.sinceRev !== before;
  return NextResponse.json(behind ? { rev: doc.rev, doc } : { rev: doc.rev }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
