'use client';

import { useEffect } from 'react';
import {
  beginTextEdit,
  currentScope,
  endTextEdit,
  firstInViewport,
  rankInDirection,
  focusableIn,
  focusAndReveal,
  isEditingText,
  isTextField,
  type Direction,
} from '@/lib/tv-nav';

/**
 * 电视模式：遥控器方向键导航 + 焦点高亮 + 返回键 + 播放器遥控操作。
 *
 * 开启条件（任一）：
 * - 电视 App 的 WebView（UA 含 LibreTVBox）；
 * - 地址带 ?tv=1（会记住，?tv=0 关闭），便于在电视自带浏览器里使用。
 *
 * 播放页在电视模式下自动网页全屏；全屏时：
 *   OK 暂停/继续 · ←/→ 快退/快进 · ↓ 或 返回 退出全屏（露出选集等按钮）
 */

const TV_FLAG_KEY = 'ltv_tv_mode';

interface ArtLike {
  fullscreenWeb: boolean;
  playing: boolean;
  toggle: () => void;
  currentTime: number;
  duration: number;
  notice?: { show: string };
}

declare global {
  interface Window {
    __ltvArt?: ArtLike | null;
    /** 原生壳的返回键回调：返回 true 表示网页已处理 */
    __ltvTvBack?: () => boolean;
    LibreTVBox?: { exitApp?: () => void; openMenu?: () => void; checkUpdate?: () => void; version?: () => string };
  }
}

export function detectTvMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const sp = new URLSearchParams(window.location.search);
    const flag = sp.get('tv');
    if (flag === '1') localStorage.setItem(TV_FLAG_KEY, '1');
    if (flag === '0') localStorage.removeItem(TV_FLAG_KEY);
    if (/LibreTVBox/i.test(navigator.userAgent)) return true;
    return localStorage.getItem(TV_FLAG_KEY) === '1';
  } catch {
    return /LibreTVBox/i.test(navigator.userAgent);
  }
}

const KEY_DIR: Record<string, Direction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
};

function isNativelyActivated(el: Element): boolean {
  return ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(el.tagName);
}

function playerInFullscreen(): ArtLike | null {
  const art = window.__ltvArt;
  return art && art.fullscreenWeb ? art : null;
}

function notice(art: ArtLike, text: string) {
  try {
    if (art.notice) art.notice.show = text;
  } catch {
    /* ignore */
  }
}

function sendEscape(): void {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
}

/** 返回键：退全屏 → 关弹窗/抽屉 → 后退一页 → 交给原生（退出 App） */
function handleBack(): boolean {
  const active = document.activeElement;
  if (isEditingText(active)) {
    endTextEdit(active);
    return true;
  }
  // 展开着的下拉（如最近搜索）：先收起
  if (active instanceof HTMLElement && active.getAttribute('aria-expanded') === 'true') {
    sendEscape();
    return true;
  }
  const art = playerInFullscreen();
  if (art) {
    art.fullscreenWeb = false;
    setTimeout(() => {
      const frame = document.querySelector<HTMLElement>('[data-tv-player]');
      if (frame) focusAndReveal(frame);
    }, 50);
    return true;
  }
  const scope = currentScope();
  if (scope !== document) {
    sendEscape();
    return true;
  }
  if (window.location.pathname !== '/' || window.location.search) {
    window.history.back();
    return true;
  }
  return false;
}

export function TvMode() {
  useEffect(() => {
    if (!detectTvMode()) return;
    const root = document.documentElement;
    root.classList.add('tv-mode');

    // 大屏放大：以 1280 宽为基准按比例放大根字号（Tailwind 尺寸大多基于 rem）
    const applyScale = () => {
      const scale = Math.min(1.6, Math.max(1, window.innerWidth / 1280));
      root.style.fontSize = `${16 * scale}px`;
    };
    applyScale();
    window.addEventListener('resize', applyScale);

    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const navigate = (dir: Direction, allowScrollRetry = true): boolean => {
      const scope = currentScope();
      const candidates = focusableIn(scope);
      const active = document.activeElement as HTMLElement | null;
      const current = active && active !== document.body && candidates.includes(active) ? active : null;
      if (!current) {
        const preferred = scope === document ? document.querySelector<HTMLElement>('[data-tv-autofocus]') : null;
        const first = preferred && candidates.includes(preferred) ? preferred : firstInViewport(candidates);
        if (first) focusAndReveal(first);
        return Boolean(first);
      }
      // 按远近依次尝试：个别元素 focus 失败时顺延到下一个，而不是原地卡住
      for (const next of rankInDirection(current, candidates, dir).slice(0, 8)) {
        if (focusAndReveal(next)) return true;
      }
      // 到底了：长列表可能是懒加载 / 虚拟列表，先滚一屏再找一次
      if (allowScrollRetry && (dir === 'down' || dir === 'up') && scope === document) {
        window.scrollBy({ top: (dir === 'down' ? 1 : -1) * window.innerHeight * 0.6, behavior: 'smooth' });
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => navigate(dir, false), 350);
      }
      return false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const active = document.activeElement;

      // —— 播放器全屏：交给播放器，只拦截少数键 ——
      const art = playerInFullscreen();
      if (art) {
        if (e.key === 'Enter' || e.key === 'MediaPlayPause' || e.key === ' ') {
          art.toggle();
          notice(art, art.playing ? '播放' : '暂停');
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'Escape') {
          art.fullscreenWeb = false;
          e.preventDefault();
          e.stopImmediatePropagation();
          setTimeout(() => {
            // 焦点落在播放框上：再按 OK 回到全屏，按 ↓ 去选集等按钮
            const frame = document.querySelector<HTMLElement>('[data-tv-player]');
            if (frame) focusAndReveal(frame);
          }, 50);
          return;
        }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          // 遥控器按一下 10 秒（播放器自带键盘快捷键是 5 秒，这里接管）
          const step = e.key === 'ArrowLeft' ? -10 : 10;
          const t = Math.max(0, Math.min(art.duration || Infinity, art.currentTime + step));
          art.currentTime = t;
          notice(art, `${step > 0 ? '快进' : '快退'} 10 秒`);
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        if (e.key === 'ArrowUp') {
          // 上键留给音量（播放器原有快捷键），不做空间导航
          return;
        }
        return;
      }

      // —— 媒体键（非全屏） ——
      if (e.key === 'MediaPlayPause' && window.__ltvArt) {
        window.__ltvArt.toggle();
        e.preventDefault();
        return;
      }

      // —— 方向键：空间导航 ——
      const dir = KEY_DIR[e.key];
      if (dir) {
        // 文本框里左右键用来移动光标，光标在两端时才跳出
        if (isEditingText(active)) {
          if (dir === 'left' || dir === 'right') {
            const el = active;
            const len = el.value.length;
            const pos = el.selectionStart ?? 0;
            const end = el.selectionEnd ?? pos;
            if (dir === 'left' && pos > 0) return;
            if (dir === 'right' && end < len) return;
          }
        }
        // 下拉框（select）：方向键照常导航，按 OK 由系统弹出选项列表
        navigate(dir);
        // 无论是否找到目标都吃掉事件：避免播放器快捷键在页面上误快进
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      // —— OK 键 ——
      if (e.key === 'Enter' && active && active !== document.body) {
        const el = active as HTMLElement;
        // 只读状态的输入框：进入编辑、弹出输入法
        if (isTextField(el) && el.readOnly && el.dataset.tvReadonly === '1') {
          beginTextEdit(el);
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        // 编辑中按回车（输入法的「搜索 / 完成」）：照常提交，随后收起输入法回到导航
        if (isEditingText(el)) {
          setTimeout(() => {
            if (document.activeElement === el) endTextEdit(el);
          }, 0);
          return;
        }
        if (el.matches('[data-tv-player]')) {
          const a = window.__ltvArt;
          if (a) {
            a.fullscreenWeb = true;
            if (!a.playing) a.toggle();
          }
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        if (!isNativelyActivated(el) && !el.matches('[role="button"]')) {
          el.click();
          e.preventDefault();
        }
      }
    };

    // 捕获阶段：先于播放器挂在 document 上的快捷键处理
    window.addEventListener('keydown', onKeyDown, true);

    window.__ltvTvBack = handleBack;
    // 调试 / 自动化检查用：当前范围内的可导航元素
    (window as unknown as { __ltvFocusables?: () => HTMLElement[] }).__ltvFocusables = () =>
      focusableIn(currentScope());
    // 在电视浏览器（无原生壳）里，Backspace 也当返回用
    const onBackspace = (e: KeyboardEvent) => {
      if (e.key !== 'Backspace' && e.key !== 'BrowserBack' && e.key !== 'GoBack') return;
      if (isEditingText(document.activeElement)) return;
      if (handleBack()) e.preventDefault();
    };
    window.addEventListener('keydown', onBackspace);

    // 首屏给一个初始焦点：优先页面指定的元素（如首页搜索框）
    const initial = setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const preferred = document.querySelector<HTMLElement>('[data-tv-autofocus]');
      if (preferred) focusAndReveal(preferred);
      else navigate('down', false);
    }, 600);

    return () => {
      window.removeEventListener('resize', applyScale);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keydown', onBackspace);
      clearTimeout(initial);
      if (retryTimer) clearTimeout(retryTimer);
      root.classList.remove('tv-mode');
      root.style.fontSize = '';
      delete window.__ltvTvBack;
    };
  }, []);

  return null;
}
