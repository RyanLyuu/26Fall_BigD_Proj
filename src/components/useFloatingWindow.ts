import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';

interface Point {
  x: number;
  y: number;
}

interface Drag {
  pointerId: number;
  handle: HTMLButtonElement;
  pointerOrigin: Point;
  panelOrigin: Point;
  moved: boolean;
}

interface Viewport {
  left: number;
  top: number;
  width: number;
  height: number;
  layoutWidth: number;
  layoutHeight: number;
  margin: number;
}

function readViewport(): Viewport {
  const { clientWidth: layoutWidth, clientHeight: layoutHeight } = document.documentElement;
  const visible = window.visualViewport;
  return {
    left: visible?.offsetLeft ?? 0,
    top: visible?.offsetTop ?? 0,
    width: Math.min(layoutWidth, visible?.width ?? layoutWidth),
    height: Math.min(layoutHeight, visible?.height ?? layoutHeight),
    layoutWidth,
    layoutHeight,
    margin: window.matchMedia('(max-width: 600px)').matches ? 8 : 12,
  };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(min, value), Math.max(min, max));
}

function constrain(point: Point, panel: HTMLElement, viewport = readViewport()): Point {
  const { left, top, width, height, margin } = viewport;
  const rect = panel.getBoundingClientRect();
  return {
    x: clamp(point.x, left + margin, left + width - margin - rect.width),
    y: clamp(point.y, top + margin, top + height - margin - rect.height),
  };
}

function release(drag: Drag) {
  if (drag.handle.hasPointerCapture(drag.pointerId)) {
    drag.handle.releasePointerCapture(drag.pointerId);
  }
}

/** Keep the window CSS-docked until it is moved, then retain its last position while hidden. */
export function useFloatingWindow(open: boolean) {
  const panelRef = useRef<HTMLElement>(null);
  const drag = useRef<Drag | null>(null);
  const preferredPosition = useRef<Point | null>(null);
  const lastPosition = useRef<Point | null>(null);
  const [position, setPosition] = useState<Point | null>(null);
  const [visibleViewport, setVisibleViewport] = useState<Viewport | null>(null);
  const [dragging, setDragging] = useState(false);

  const updatePosition = useCallback((point: Point, resizedViewport?: Viewport) => {
    const panel = panelRef.current;
    if (!panel) return;
    const next = constrain(point, panel, resizedViewport);
    // Temporary viewport changes (e.g. the keyboard opening) do not replace a user's position.
    if (!resizedViewport) preferredPosition.current = next;
    if (next.x === lastPosition.current?.x && next.y === lastPosition.current?.y) return;
    lastPosition.current = next;
    setPosition(next);
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) {
      setDragging(false);
      return;
    }

    function fitWindow() {
      const viewport = readViewport();
      // The on-screen keyboard can shrink the visible viewport without resizing the layout viewport.
      const covered = viewport.left > 1 || viewport.top > 1 ||
        viewport.layoutWidth - viewport.width > 1 || viewport.layoutHeight - viewport.height > 1;
      setVisibleViewport(previous => {
        if (!covered) return null;
        if (previous && previous.left === viewport.left && previous.top === viewport.top &&
          previous.width === viewport.width && previous.height === viewport.height &&
          previous.layoutWidth === viewport.layoutWidth && previous.layoutHeight === viewport.layoutHeight &&
          previous.margin === viewport.margin) return previous;
        return viewport;
      });
      if (preferredPosition.current) updatePosition(preferredPosition.current, viewport);
    }

    fitWindow();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fitWindow);
    observer?.observe(panel);
    const visible = window.visualViewport;
    window.addEventListener('resize', fitWindow);
    visible?.addEventListener('resize', fitWindow);
    visible?.addEventListener('scroll', fitWindow);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', fitWindow);
      visible?.removeEventListener('resize', fitWindow);
      visible?.removeEventListener('scroll', fitWindow);
      const current = drag.current;
      if (current) {
        drag.current = null;
        release(current);
      }
    };
  }, [open, updatePosition]);

  function handleDragStart(event: PointerEvent<HTMLButtonElement>) {
    const panel = panelRef.current;
    if (!open || !panel || drag.current || !event.isPrimary || event.button !== 0) return;
    const handle = event.currentTarget;
    const { left, top } = panel.getBoundingClientRect();
    handle.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      handle,
      pointerOrigin: { x: event.clientX, y: event.clientY },
      panelOrigin: { x: left, y: top },
      moved: false,
    };
    setDragging(true);
  }

  function handleDragMove(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.pointerOrigin.x;
    const dy = event.clientY - current.pointerOrigin.y;
    // Ignore minor pointer jitter so tapping the handle preserves the default docking.
    if (!current.moved && Math.hypot(dx, dy) < 3) return;
    current.moved = true;
    updatePosition({ x: current.panelOrigin.x + dx, y: current.panelOrigin.y + dy });
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    release(current);
    setDragging(false);
  }

  function handleDragEnd(event: PointerEvent<HTMLButtonElement>) {
    handleDragMove(event);
    finishDrag(event);
  }

  function moveWindow(dx: number, dy: number) {
    const panel = panelRef.current;
    if (!open || !panel || drag.current) return;
    const { left, top } = panel.getBoundingClientRect();
    const current = lastPosition.current ?? { x: left, y: top };
    updatePosition({ x: current.x + dx, y: current.y + dy });
  }

  const panelStyle: CSSProperties | undefined = position || visibleViewport ? {} : undefined;
  if (panelStyle && visibleViewport) {
    const { left, top, width, height, layoutWidth, layoutHeight, margin } = visibleViewport;
    panelStyle.maxWidth = Math.max(0, width - 2 * margin);
    panelStyle.maxHeight = Math.max(0, height - 2 * margin);
    panelStyle.right = Math.max(0, layoutWidth - left - width) + margin;
    panelStyle.bottom = Math.max(0, layoutHeight - top - height) + margin;
  }
  if (panelStyle && position) {
    panelStyle.left = position.x;
    panelStyle.top = position.y;
    panelStyle.right = 'auto';
    panelStyle.bottom = 'auto';
  }

  return {
    panelRef, panelStyle, handleDragStart, handleDragMove, handleDragEnd,
    handleDragCancel: finishDrag, handleLostCapture: finishDrag, moveWindow, dragging: open && dragging,
  };
}
