import { describe, expect, it } from 'vitest';
import { applyChanges, emptyDoc, LIMITS, normalizeDoc } from './sync-merge';

const NOW = 1_800_000_000_000;

const h = (id: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
  id,
  sourceKey: 's',
  vodId: id,
  title: id,
  episodeIndex: 0,
  totalEpisodes: 1,
  playbackPosition: 0,
  duration: 0,
  timestamp,
  ...extra,
});

describe('applyChanges', () => {
  it('后写者胜：较新的记录覆盖，较旧的被忽略', () => {
    const doc = emptyDoc();
    applyChanges(doc, { history: [h('a', 100, { episodeIndex: 1 })] }, NOW);
    applyChanges(doc, { history: [h('a', 50, { episodeIndex: 9 })] }, NOW);
    expect(doc.history.a.episodeIndex).toBe(1);
    applyChanges(doc, { history: [h('a', 200, { episodeIndex: 3 })] }, NOW);
    expect(doc.history.a.episodeIndex).toBe(3);
  });

  it('墓碑删除旧记录，且阻止更旧的写入复活', () => {
    const doc = emptyDoc();
    // 时间戳取近期值：墓碑超过 60 天会被清理
    applyChanges(doc, { history: [h('a', NOW - 100)] }, NOW);
    expect(applyChanges(doc, { deleted: { 'history:a': NOW - 50 } }, NOW)).toBe(true);
    expect(doc.history.a).toBeUndefined();
    applyChanges(doc, { history: [h('a', NOW - 80)] }, NOW);
    expect(doc.history.a).toBeUndefined();
  });

  it('超过 60 天的墓碑被清理', () => {
    const doc = emptyDoc();
    applyChanges(doc, { deleted: { 'history:old': NOW - 61 * 86_400_000, 'history:new': NOW - 1000 } }, NOW);
    expect(Object.keys(doc.deleted)).toEqual(['history:new']);
  });

  it('删除后的新写入可以复活并清除墓碑', () => {
    const doc = emptyDoc();
    applyChanges(doc, { deleted: { 'favorites:x': 100 } }, NOW);
    applyChanges(doc, { favorites: [{ id: 'x', title: 'x', updatedAt: 200 }] }, NOW);
    expect(doc.favorites.x).toBeDefined();
    expect(doc.deleted['favorites:x']).toBeUndefined();
  });

  it('进度表按 key 合并', () => {
    const doc = emptyDoc();
    applyChanges(doc, { progress: [{ key: 's_1_0', position: 10, duration: 100, updatedAt: 5 }] }, NOW);
    applyChanges(doc, { progress: [{ key: 's_1_0', position: 30, duration: 100, updatedAt: 6 }] }, NOW);
    expect(doc.progress['s_1_0'].position).toBe(30);
  });

  it('丢弃非法记录与未知表的墓碑', () => {
    const doc = emptyDoc();
    const changed = applyChanges(
      doc,
      {
        history: [{ id: '', timestamp: 1 }, { foo: 1 } as never, h('ok', 10)],
        deleted: { 'evil:x': 1, 'history:y': Number.NaN as never },
      },
      NOW
    );
    expect(changed).toBe(true);
    expect(Object.keys(doc.history)).toEqual(['ok']);
    expect(doc.deleted).toEqual({});
  });

  it('来自未来的时间戳被压到 now + 1 天', () => {
    const doc = emptyDoc();
    applyChanges(doc, { history: [h('a', NOW + 365 * 86_400_000)] }, NOW);
    // 一条正常的新写入（不晚于压制后的上限）不会被永远压住
    applyChanges(doc, { deleted: { 'history:a': NOW + 2 * 86_400_000 } }, NOW + 2 * 86_400_000);
    expect(doc.history.a).toBeUndefined();
  });

  it('超出上限时只保留最新的记录', () => {
    const doc = emptyDoc();
    const many = Array.from({ length: LIMITS.history + 20 }, (_, i) => h(`v${i}`, i + 1));
    applyChanges(doc, { history: many }, NOW);
    const keys = Object.keys(doc.history);
    expect(keys).toHaveLength(LIMITS.history);
    expect(doc.history.v0).toBeUndefined();
    expect(doc.history[`v${LIMITS.history + 19}`]).toBeDefined();
  });

  it('没有实际变化时返回 false', () => {
    const doc = emptyDoc();
    applyChanges(doc, { history: [h('a', 100)] }, NOW);
    expect(applyChanges(doc, { history: [h('a', 100)] }, NOW)).toBe(false);
  });
});

describe('共享设置', () => {
  it('较新的设置整份覆盖，较旧的忽略', () => {
    const doc = emptyDoc();
    applyChanges(doc, { config: { data: { customAPIs: [{ key: 'a' }] }, updatedAt: NOW - 10 } }, NOW);
    expect(applyChanges(doc, { config: { data: { customAPIs: [] }, updatedAt: NOW - 20 } }, NOW)).toBe(false);
    expect(doc.config?.data.customAPIs).toEqual([{ key: 'a' }]);
    applyChanges(doc, { config: { data: { customAPIs: [{ key: 'b' }] }, updatedAt: NOW - 5 } }, NOW);
    expect(doc.config?.data.customAPIs).toEqual([{ key: 'b' }]);
  });

  it('非法设置被丢弃，读盘时保留合法设置', () => {
    const doc = emptyDoc();
    expect(applyChanges(doc, { config: { data: [] as never, updatedAt: NOW } }, NOW)).toBe(false);
    expect(applyChanges(doc, { config: { data: {}, updatedAt: Number.NaN } }, NOW)).toBe(false);
    const restored = normalizeDoc({ config: { data: { x: 1 }, updatedAt: 5 } });
    expect(restored.config).toEqual({ data: { x: 1 }, updatedAt: 5 });
  });
});

describe('normalizeDoc', () => {
  it('损坏数据回落为空文档', () => {
    expect(normalizeDoc('oops')).toEqual(emptyDoc());
    expect(normalizeDoc({ history: [], rev: 'x' })).toEqual(emptyDoc());
  });
});
