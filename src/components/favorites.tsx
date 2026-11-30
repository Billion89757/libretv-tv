'use client';

import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Link from 'next/link';
import { Drawer } from './drawer';
import { EmptyState, LoadingState } from './states';
import { Icon } from './icon';
import { SmartImage } from './smart-image';
import { useToast } from './toast';
import {
  addFavorite,
  db,
  favoriteIdOf,
  removeFavorite,
  MAX_FAVORITES,
  type FavoriteEntry,
} from '@/lib/db';
import { buildWatchUrl, cn, formatRelativeTime } from '@/lib/utils';
import { resolveSource, useAppStore } from '@/lib/store';

/**
 * 收藏：按「源 + 影片」收藏剧集/电影，参与云同步。
 * 收藏面板里点击条目会接着上次看到的集数播放（取同一影片的观看历史）。
 */

export interface FavoriteTarget {
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  title: string;
  pic?: string;
  year?: string;
  remarks?: string;
}

export function useIsFavorite(sourceKey: string, vodId: string): boolean | undefined {
  return useLiveQuery(
    async () => (sourceKey && vodId ? Boolean(await db.favorites.get(favoriteIdOf(sourceKey, vodId))) : false),
    [sourceKey, vodId]
  );
}

export function FavoriteButton({
  target,
  className,
  compact = false,
}: {
  target: FavoriteTarget | null;
  className?: string;
  /** 窄屏只显示图标 */
  compact?: boolean;
}) {
  const { toast } = useToast();
  const isFav = useIsFavorite(target?.sourceKey ?? '', target?.vodId ?? '');
  if (!target || !target.vodId) return null;

  const toggle = () => {
    if (isFav) {
      void removeFavorite(target.sourceKey, target.vodId).then(() => toast('已取消收藏', 'info'));
    } else {
      void addFavorite(target).then(() => toast('已加入收藏', 'success'));
    }
  };

  return (
    <button
      type="button"
      className={cn('btn-ghost btn-sm', isFav && 'text-danger', className)}
      onClick={toggle}
      aria-pressed={Boolean(isFav)}
      aria-label={isFav ? '取消收藏' : '收藏'}
    >
      <Icon name={isFav ? 'heartSolid' : 'heart'} className={cn('w-4 h-4', !compact && 'sm:mr-1')} />
      {!compact && <span className="hidden sm:inline">{isFav ? '已收藏' : '收藏'}</span>}
    </button>
  );
}

export function FavoritesPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const favorites = useLiveQuery(
    () => db.favorites.orderBy('updatedAt').reverse().limit(MAX_FAVORITES).toArray(),
    [open]
  );
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const all = favorites ?? [];
    return keyword ? all.filter((f) => f.title.toLowerCase().includes(keyword)) : all;
  }, [favorites, keyword]);
  const total = favorites?.length ?? 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="我的收藏"
      width="max-w-lg"
      subheader={
        total > 6 ? (
          <input
            type="text"
            className="w-full h-9 px-3 rounded-lg border border-line bg-chip text-sm text-content placeholder:text-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
            placeholder="搜索收藏..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索收藏"
          />
        ) : undefined
      }
    >
      {!favorites ? (
        <LoadingState />
      ) : total === 0 ? (
        <EmptyState variant="plain" title="还没有收藏" description="在播放页或详情里点「收藏」即可加入" />
      ) : visible.length === 0 ? (
        <EmptyState variant="plain" title={`没有匹配「${query.trim()}」的收藏`} />
      ) : (
        <ul className="space-y-2">
          {visible.map((item) => (
            <FavoriteItem key={item.id} item={item} onNavigate={onClose} />
          ))}
        </ul>
      )}
    </Drawer>
  );
}

function FavoriteItem({ item, onNavigate }: { item: FavoriteEntry; onNavigate: () => void }) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const { toast } = useToast();
  const [imgFailed, setImgFailed] = useState(false);
  const source = resolveSource({ customAPIs, envSources }, item.sourceKey);
  // 续看：同一影片的观看历史里记着上次的集数
  const history = useLiveQuery(() => db.history.get(`${item.sourceKey}_${item.vodId}`), [item.id]);

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: history?.episodeIndex ?? 0,
    title: item.title,
    sourceUrl: source?.url ?? item.sourceUrl,
    detail: source?.detail,
  });

  const remove = () => {
    void removeFavorite(item.sourceKey, item.vodId).then(() => {
      toast('已取消收藏', 'info', {
        action: {
          label: '撤销',
          onClick: () => {
            void addFavorite({ ...item }).then(() => toast('已恢复', 'success'));
          },
        },
      });
    });
  };

  return (
    <li className="relative group">
      <Link
        href={href}
        onClick={onNavigate}
        className="block bg-card hover:bg-hover rounded-lg p-3 pr-10 transition-colors"
      >
        <div className="flex items-center gap-3">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt=""
              className="w-10 h-14 object-cover rounded bg-chip"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <div className="w-10 h-14 rounded bg-chip flex items-center justify-center shrink-0">
              <Icon name="heart" className="w-4 h-4 text-faint" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-content truncate">{item.title}</div>
            <div className="text-xs text-faint mt-0.5 flex items-center gap-1.5 flex-wrap">
              {item.year && <span>{item.year}</span>}
              {item.remarks && <span>· {item.remarks}</span>}
              {history ? (
                <span>· 看到第 {history.episodeIndex + 1} 集</span>
              ) : (
                <span>· 收藏于 {formatRelativeTime(item.addedAt)}</span>
              )}
            </div>
          </div>
        </div>
      </Link>
      <button
        className={cn(
          'absolute right-2 top-2 p-2 rounded-full text-faint hover:text-danger',
          'opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity'
        )}
        aria-label="取消收藏"
        title="取消收藏（可在提示中撤销）"
        onClick={remove}
      >
        <Icon name="close" className="w-4 h-4" />
      </button>
    </li>
  );
}
