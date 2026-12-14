import { NextResponse } from 'next/server';
import { isPasswordConfigured, userFromCookieHeader } from '@/lib/auth';
import { getEnvSources } from '@/lib/env-sources';
import { getEnvLiveSources } from '@/lib/env-live-sources';
import { getEnvSubscriptions } from '@/lib/env-subscriptions';
import { getEnvRecommendSource } from '@/lib/env-recommend-source';
import { getEnvImageMode } from '@/lib/env-image-mode';
import { getServerSubscriptionSources } from '@/lib/server-subscriptions';
import { isAdultFilterEnforced } from '@/lib/cms-parser';

export const runtime = 'nodejs';

/** 站点状态：客户端据此决定是否弹出登录框 / 提示管理员配置密码，并获取预置采集站与预置直播源 */
export async function GET(req: Request) {
  const passwordRequired = isPasswordConfigured();
  const user = passwordRequired ? userFromCookieHeader(req.headers.get('cookie')) : null;
  const verified = user !== null;
  // SERVER_SUBSCRIPTIONS：服务器自己拉取的订阅，解析出的源与 DEFAULT_SOURCES 一并作为预置源
  const server = await getServerSubscriptionSources();
  return NextResponse.json({
    passwordRequired,
    verified,
    // 当前登录的账号（同一账号的设备之间同步数据）
    user,
    // 服务器强制成人内容过滤：设备端开关无效
    adultFilterEnforced: isAdultFilterEnforced(),
    // 构建时由 next.config.ts 从 package.json 注入
    version: process.env.APP_VERSION || 'dev',
    // 部署者通过 DEFAULT_SOURCES 预置的采集站
    defaultSources: [...getEnvSources(), ...server.sources],
    // 部署者通过 DEFAULT_LIVE_SOURCES 预置的直播源（M3U 订阅）
    defaultLiveSources: [...getEnvLiveSources(), ...server.liveSources],
    // 部署者通过 DEFAULT_SUBSCRIPTIONS 预置的 SourceList 订阅链接
    defaultSubscriptions: getEnvSubscriptions(),
    // 部署者通过 DEFAULT_RECOMMEND_SOURCE 指定的首页推荐数据源默认值（未配置时为 null）
    defaultRecommendSource: getEnvRecommendSource() ?? null,
    // 部署者通过 DEFAULT_IMAGE_MODE 指定的封面图加载方式默认值（未配置时为 null）
    defaultImageMode: getEnvImageMode() ?? null,
  });
}
