/**
 * 电视遥控器的方向键「空间导航」：在当前可聚焦元素里，按方向找几何上最近的下一个。
 * 纯 DOM 计算，不依赖 React；tv-mode.tsx 负责接键盘事件。
 */

export type Direction = 'up' | 'down' | 'left' | 'right';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[role="button"]:not([aria-disabled="true"])',
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[tabindex]:not([tabindex="-1"])',
  '[data-tv-focusable]',
].join(',');

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function isVisible(el: HTMLElement, rect: DOMRect): boolean {
  if (rect.width < 2 || rect.height < 2) return false;
  if (el.closest('[aria-hidden="true"], [inert]')) return false;
  const style = getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none') return false;
  // 透明且不可点的元素（如悬停才出现的按钮）：聚焦后会通过 focus:opacity-100 现身，仍算可见
  return true;
}

/** 当前导航范围：最上层的模态对话框 / 抽屉，没有则整页 */
export function currentScope(): ParentNode {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="alertdialog"], [role="dialog"][aria-modal="true"], [role="dialog"]')
  ).filter((d) => {
    const r = d.getBoundingClientRect();
    // 关闭后仍挂载、只是移出屏幕的抽屉不算
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth && r.bottom > 0 && r.top < window.innerHeight;
  });
  // alertdialog（确认框）优先；其余取文档顺序最后一个（通常是最上层）
  const alert = dialogs.filter((d) => d.getAttribute('role') === 'alertdialog').pop();
  return alert ?? dialogs.pop() ?? document;
}

/**
 * 真正能拿到焦点的元素：原生可聚焦（tabIndex ≥ 0）或显式标记 data-tv-focusable。
 * 只有 role="option" 之类语义、却没有 tabindex 的元素 focus() 会静默失败，
 * 若当成候选，方向键会「选中」它却移不动焦点，看起来就是卡住了。
 */
function canFocus(el: HTMLElement): boolean {
  return el.tabIndex >= 0 || el.hasAttribute('data-tv-focusable');
}

/**
 * 被浮层（下拉、弹出菜单等绝对/固定定位元素）盖住的元素不可导航：
 * 否则方向键会把焦点移到「看不见」的元素上。吸顶的顶栏（sticky）不算浮层，
 * 长列表滚动时被顶栏暂时盖住的条目仍可导航（聚焦后会滚到可见处）。
 */
function coveredByFloatingLayer(el: HTMLElement, rect: DOMRect): boolean {
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
  const top = document.elementFromPoint(x, y);
  if (!top || el.contains(top) || top.contains(el)) return false;
  for (let n: Element | null = top; n && n !== document.body; n = n.parentElement) {
    if (n.contains(el)) return false;
    const pos = getComputedStyle(n).position;
    if (pos === 'absolute' || pos === 'fixed') return true;
  }
  return false;
}

export function focusableIn(scope: ParentNode): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE))) {
    if (!canFocus(el)) continue;
    const rect = el.getBoundingClientRect();
    if (isVisible(el, rect) && !coveredByFloatingLayer(el, rect)) out.push(el);
  }
  return out;
}

function overlap(a1: number, a2: number, b1: number, b2: number): number {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

/**
 * 给定方向的候选打分：主轴距离 + 2×副轴偏移，副轴有重叠时偏移记 0。
 * 返回 null 表示不在该方向上。
 */
export function score(from: Rect, to: Rect, dir: Direction): number | null {
  const fcx = (from.left + from.right) / 2;
  const fcy = (from.top + from.bottom) / 2;
  const tcx = (to.left + to.right) / 2;
  const tcy = (to.top + to.bottom) / 2;
  let primary: number;
  let secondary: number;
  switch (dir) {
    case 'right':
      if (tcx <= fcx + 1 || to.right <= from.right) return null;
      primary = Math.max(0, to.left - from.right);
      secondary = overlap(from.top, from.bottom, to.top, to.bottom) > 0 ? 0 : Math.abs(tcy - fcy);
      break;
    case 'left':
      if (tcx >= fcx - 1 || to.left >= from.left) return null;
      primary = Math.max(0, from.left - to.right);
      secondary = overlap(from.top, from.bottom, to.top, to.bottom) > 0 ? 0 : Math.abs(tcy - fcy);
      break;
    case 'down':
      if (tcy <= fcy + 1 || to.bottom <= from.bottom) return null;
      primary = Math.max(0, to.top - from.bottom);
      secondary = overlap(from.left, from.right, to.left, to.right) > 0 ? Math.abs(to.left - from.left) * 0.05 : Math.abs(tcx - fcx);
      break;
    case 'up':
      if (tcy >= fcy - 1 || to.top >= from.top) return null;
      primary = Math.max(0, from.top - to.bottom);
      secondary = overlap(from.left, from.right, to.left, to.right) > 0 ? Math.abs(to.left - from.left) * 0.05 : Math.abs(tcx - fcx);
      break;
  }
  return primary + secondary * 2;
}

/** 该方向上的候选，按距离从近到远 */
export function rankInDirection(current: HTMLElement, candidates: HTMLElement[], dir: Direction): HTMLElement[] {
  const from = current.getBoundingClientRect();
  const scored: { el: HTMLElement; s: number }[] = [];
  for (const c of candidates) {
    if (c === current || c.contains(current) || current.contains(c)) continue;
    const s = score(from, c.getBoundingClientRect(), dir);
    if (s !== null) scored.push({ el: c, s });
  }
  scored.sort((a, b) => a.s - b.s);
  return scored.map((x) => x.el);
}

export function findNext(current: HTMLElement | null, candidates: HTMLElement[], dir: Direction): HTMLElement | null {
  if (!current) return null;
  return rankInDirection(current, candidates, dir)[0] ?? null;
}

/** 没有焦点时的起点：视口内最靠左上的元素 */
export function firstInViewport(candidates: HTMLElement[]): HTMLElement | null {
  const vh = window.innerHeight;
  const inView = candidates.filter((c) => {
    const r = c.getBoundingClientRect();
    return r.bottom > 0 && r.top < vh;
  });
  const list = inView.length ? inView : candidates;
  let best: HTMLElement | null = null;
  let bestKey = Infinity;
  for (const c of list) {
    const r = c.getBoundingClientRect();
    const key = Math.round(r.top / 20) * 100_000 + r.left;
    if (key < bestKey) {
      bestKey = key;
      best = c;
    }
  }
  return best;
}

export function isTextField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const t = (el as HTMLInputElement).type;
  return !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file', 'reset', 'image'].includes(t);
}

/**
 * 电视上的输入框：方向键经过时先设为只读，避免输入法抢走遥控器方向键（焦点卡在输入框里出不来）；
 * 按 OK 才真正进入编辑（见 beginTextEdit），离开或提交后恢复只读。
 */
const guarded = new WeakSet<HTMLElement>();
export function guardTextField(el: HTMLInputElement | HTMLTextAreaElement): void {
  if (el.dataset.tvEditing === '1') return;
  if (!el.readOnly) {
    el.readOnly = true;
    el.dataset.tvReadonly = '1';
  }
  if (!guarded.has(el)) {
    guarded.add(el);
    el.addEventListener('blur', () => {
      if (el.dataset.tvReadonly === '1' || el.dataset.tvEditing === '1') {
        el.dataset.tvEditing = '';
        el.readOnly = true;
        el.dataset.tvReadonly = '1';
      }
    });
  }
}

/** OK 键：解除只读并重新聚焦，弹出输入法 */
export function beginTextEdit(el: HTMLInputElement | HTMLTextAreaElement): void {
  if (el.dataset.tvReadonly !== '1') return;
  el.dataset.tvEditing = '1';
  el.readOnly = false;
  el.blur();
  el.dataset.tvEditing = '1';
  el.readOnly = false;
  el.focus({ preventScroll: true });
  el.click();
  try {
    const len = el.value.length;
    el.setSelectionRange(len, len);
  } catch {
    /* 部分类型不支持选区 */
  }
}

/** 结束编辑：恢复只读并重新聚焦，让输入法收起、方向键回到导航 */
export function endTextEdit(el: HTMLInputElement | HTMLTextAreaElement): void {
  el.dataset.tvEditing = '';
  el.readOnly = true;
  el.dataset.tvReadonly = '1';
  el.blur();
  el.focus({ preventScroll: true });
}

export function isEditingText(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  return isTextField(el) && !el.readOnly;
}

/** 聚焦并滚到可见（只在元素不完整可见时才滚，避免画面乱跳） */
export function focusAndReveal(el: HTMLElement): boolean {
  if (el.matches('[data-tv-focusable]') && !el.hasAttribute('tabindex')) el.tabIndex = -1;
  if (isTextField(el)) guardTextField(el);
  el.focus({ preventScroll: true });
  if (document.activeElement !== el) return false;
  const r = el.getBoundingClientRect();
  const margin = 48;
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  if (r.top < margin || r.bottom > vh - margin || r.left < 0 || r.right > vw) {
    el.scrollIntoView({
      block: r.height > vh * 0.6 ? 'start' : 'center',
      inline: 'nearest',
      behavior: (window as { __ltvInstantScroll?: boolean }).__ltvInstantScroll ? 'auto' : 'smooth',
    });
  }
  return true;
}
