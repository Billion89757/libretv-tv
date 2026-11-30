import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ssrf', () => ({
  checkUpstreamAllowed: async () => ({ ok: true }),
  isValidProxyUrl: (u: string) => /^https?:\/\//.test(u),
}));

const bodies: Record<string, string> = {
  'https://a.example/list.json': JSON.stringify({
    name: 'A',
    sources: [
      { name: '源一', url: 'https://one.example/api.php/provide/vod' },
      { name: '源二', url: 'https://two.example/api.php/provide/vod/' },
    ],
    liveSources: [{ name: '直播', url: 'https://live.example/a.m3u' }],
  }),
  'https://b.example/list.json': JSON.stringify({
    sources: [{ name: '源二重复', url: 'https://two.example/api.php/provide/vod' }],
  }),
};

vi.mock('./fetch-utils', () => ({
  fetchUpstream: async (url: string) => {
    const body = bodies[url];
    return body ? new Response(body, { status: 200 }) : new Response('x', { status: 404 });
  },
}));

describe('getServerSubscriptionSources', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('未配置时为空', async () => {
    delete process.env.SERVER_SUBSCRIPTIONS;
    const { getServerSubscriptionSources } = await import('./server-subscriptions');
    expect(await getServerSubscriptionSources()).toEqual({ sources: [], liveSources: [] });
  });

  it('拉取并合并多个订阅，按地址去重，key 稳定', async () => {
    process.env.SERVER_SUBSCRIPTIONS = JSON.stringify([
      'https://a.example/list.json',
      'https://b.example/list.json',
      'https://missing.example/x.json',
    ]);
    const { getServerSubscriptionSources } = await import('./server-subscriptions');
    const r = await getServerSubscriptionSources();
    expect(r.sources.map((s) => s.name)).toEqual(['源一', '源二']);
    expect(r.sources[1].url).toBe('https://two.example/api.php/provide/vod');
    expect(r.sources[0].key).toMatch(/^srv_[0-9a-f]{10}$/);
    expect(r.liveSources).toHaveLength(1);
    const again = await getServerSubscriptionSources();
    expect(again.sources[0].key).toBe(r.sources[0].key);
  });
});
