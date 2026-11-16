import { useEffect, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { ThemeMode } from '../types.ts';

interface DocumentWithViewTransition {
  startViewTransition?: (callback: () => void) => { finished: Promise<void> };
}

export const THEME_STORAGE_KEY = 'orbitallens-color-scheme';

/**
 * Reads persisted theme preference, defaulting to `'light'` (Phase 2 Light display mode default).
 */
export function readStoredThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'system' || raw === 'light') {
      return raw;
    }
  } catch {
    // Ignore storage access errors in sandboxed contexts
  }
  return 'light';
}

/**
 * Updates `<meta name="color-scheme">` and persists preference to `localStorage`
 * so `:root:has(> head > meta[name="color-scheme"])` and `light-dark()` resolve synchronously.
 */
export function applyThemeMode(mode: ThemeMode): void {
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute(
        'content',
        mode === 'dark' ? 'dark' : mode === 'system' ? 'light dark' : 'light',
      );
    }
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Resolves effective `'light' | 'dark'` scheme for `<canvas>` 2D diagnostic charts.
 */
export function resolveEffectiveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

/**
 * Progressive-enhancement roving-tabindex fallback for `focusgroup` (`toolbar` & `tabs` guides):
 * Installed ONLY when `'focusGroup' in HTMLElement.prototype` is false; never runs when native `focusgroup` is present.
 */
export function useRovingFocusGroupFallback(
  containerRef: RefObject<HTMLElement | null>,
  options: {
    selector?: string;
    wrap?: boolean;
    activateOnFocus?: boolean;
  } = {},
): void {
  const { selector = 'button:not(:disabled)', wrap = true, activateOnFocus = false } = options;

  useEffect(() => {
    if (typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) {
      return;
    }
    const root = containerRef.current;
    if (!root) return;

    const getItems = () =>
      Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
        (el) => !el.hasAttribute('disabled') && el.offsetParent !== null,
      );

    const syncTabIndices = () => {
      const items = getItems();
      if (items.length === 0) return;
      const preferred =
        items.find((el) => el.getAttribute('aria-selected') === 'true') ??
        items.find((el) => el.hasAttribute('focusgroupstart')) ??
        items.find((el) => el.tabIndex === 0) ??
        items[0];
      for (const el of items) {
        el.tabIndex = el === preferred ? 0 : -1;
      }
    };

    syncTabIndices();

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== 'ArrowRight' &&
        e.key !== 'ArrowLeft' &&
        e.key !== 'Home' &&
        e.key !== 'End'
      ) {
        return;
      }
      const items = getItems();
      if (items.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const curIdx = active ? items.indexOf(active) : -1;
      if (curIdx < 0) return;

      e.preventDefault();
      let nextIdx = curIdx;
      if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = items.length - 1;
      } else {
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        if (wrap) {
          nextIdx = (curIdx + delta + items.length) % items.length;
        } else {
          nextIdx = Math.max(0, Math.min(items.length - 1, curIdx + delta));
        }
      }

      const target = items[nextIdx];
      if (!target) return;
      for (const el of items) {
        el.tabIndex = el === target ? 0 : -1;
      }
      target.focus();
      if (activateOnFocus) {
        target.click();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const items = getItems();
      if (!items.includes(target)) return;
      for (const el of items) {
        el.tabIndex = el === target ? 0 : -1;
      }
    };

    root.addEventListener('keydown', onKeyDown);
    root.addEventListener('focusin', onFocusIn);
    return () => {
      root.removeEventListener('keydown', onKeyDown);
      root.removeEventListener('focusin', onFocusIn);
    };
  }, [containerRef, selector, wrap, activateOnFocus]);
}

/**
 * Runs a state update inside the native View Transition API when supported and motion is allowed,
 * then optionally routes focus to the destination container (per Google Chrome Modern Web Guidance).
 */
export function runViewTransition(
  update: () => void,
  focusTarget?: HTMLElement | null,
): void {
  const doc = document as Document & DocumentWithViewTransition;
  const prefersReduced =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  if (!prefersReduced && typeof doc.startViewTransition === 'function') {
    const vt = doc.startViewTransition(() => {
      flushSync(update);
    });
    if (focusTarget) {
      vt.finished.then(() => {
        focusTarget.focus({ preventScroll: true });
      }).catch(() => {});
    }
  } else {
    update();
    if (focusTarget) {
      requestAnimationFrame(() => focusTarget.focus({ preventScroll: true }));
    }
  }
}

/**
 * Anchors native top-layer `[popover]` menus cleanly beneath their trigger button
 * across all viewport sizes and DPI scalings.
 */
export function syncPopoverFallbackPosition(
  triggerEl: HTMLElement,
  popoverId: string,
  align: 'left' | 'right' = 'right',
): void {
  const pop = document.getElementById(popoverId);
  if (!pop) return;
  const rect = triggerEl.getBoundingClientRect();
  pop.style.top = `${Math.round(rect.bottom + 6)}px`;
  if (align === 'right') {
    pop.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    pop.style.left = 'auto';
  } else {
    pop.style.left = `${Math.max(8, Math.round(rect.left))}px`;
    pop.style.right = 'auto';
  }
}
