import { describe, expect, it } from 'vitest';
import { mergeConfigs } from './config-sync';

describe('mergeConfigs', () => {
  it('源取并集，同 key 以服务器为准；开关以服务器为准', () => {
    const local = {
      customAPIs: [{ key: 'a', name: '本机A' }, { key: 'c', name: '本机C' }],
      selectedKeys: ['a', 'c'],
      subscriptions: [{ url: 'u1' }],
      adFilter: false,
    };
    const remote = {
      customAPIs: [{ key: 'a', name: '服务器A' }, { key: 'b', name: 'B' }],
      selectedKeys: ['b'],
      subscriptions: [{ url: 'u2' }],
      adFilter: true,
    };
    const m = mergeConfigs(local, remote);
    expect(m.customAPIs).toEqual([{ key: 'a', name: '服务器A' }, { key: 'b', name: 'B' }, { key: 'c', name: '本机C' }]);
    expect(m.selectedKeys).toEqual(['b', 'a', 'c']);
    expect(m.subscriptions).toEqual([{ url: 'u2' }, { url: 'u1' }]);
    expect(m.adFilter).toBe(true);
  });
});
