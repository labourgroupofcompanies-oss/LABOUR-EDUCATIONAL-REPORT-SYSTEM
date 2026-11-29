/**
 * useDraggableButton.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Smooth Draggable Floating Button Hook (All-Screen Safe)
 *
 * Enables free dragging of floating launcher buttons on desktop (mouse),
 * tablets, and mobile phones (touch), preventing accidental clicks on drag,
 * keeping clear of mobile bottom navigation bars & safe areas, and persisting
 * custom placement accurately in localStorage.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { useState, useRef, useEffect, useCallback } from 'react';

export const useDraggableButton = (storageKey = 'copilot_button_pos') => {
  const buttonRef = useRef(null);
  const latestPosRef = useRef(null);
  const dragInfoRef = useRef({
    isDragging: false,
    hasMoved: false,
    startX: 0,
    startY: 0,
    initialLeft: 0,
    initialTop: 0
  });

  // Clamp position to viewport bounds & mobile bottom-nav safe zone
  const clampCoordinates = useCallback((x, y) => {
    if (typeof window === 'undefined') return { x, y };
    const btn = buttonRef.current;
    const width = btn ? btn.offsetWidth || 54 : 54;
    const height = btn ? btn.offsetHeight || 54 : 54;
    const isMobile = window.innerWidth <= 768;
    const sidePadding = isMobile ? 10 : 14;
    const topPadding = isMobile ? 64 : 14;
    const bottomPadding = isMobile ? 82 : 16; // Keep above MobileNavBar on phones

    const minX = sidePadding;
    const maxX = Math.max(minX, window.innerWidth - width - sidePadding);
    const minY = topPadding;
    const maxY = Math.max(minY, window.innerHeight - height - bottomPadding);

    return {
      x: Math.round(Math.min(Math.max(x, minX), maxX)),
      y: Math.round(Math.min(Math.max(y, minY), maxY))
    };
  }, []);

  // Load saved coordinates if available
  const [position, setPosition] = useState(() => {
    try {
      if (typeof window === 'undefined') return null;
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          latestPosRef.current = parsed;
          return parsed;
        }
      }
    } catch (_) {}
    return null;
  });

  const [isActivelyDragging, setIsActivelyDragging] = useState(false);

  // Re-clamp saved position on mount and window resize / orientation change
  useEffect(() => {
    const reclamp = () => {
      setPosition(prev => {
        if (!prev) return null;
        const next = clampCoordinates(prev.x, prev.y);
        latestPosRef.current = next;
        return next;
      });
    };

    reclamp();
    window.addEventListener('resize', reclamp);
    window.addEventListener('orientationchange', reclamp);
    return () => {
      window.removeEventListener('resize', reclamp);
      window.removeEventListener('orientationchange', reclamp);
    };
  }, [clampCoordinates]);

  const startDrag = useCallback((clientX, clientY) => {
    const btn = buttonRef.current;
    if (!btn) return;

    const rect = btn.getBoundingClientRect();
    dragInfoRef.current = {
      isDragging: true,
      hasMoved: false,
      startX: clientX,
      startY: clientY,
      initialLeft: rect.left,
      initialTop: rect.top
    };
  }, []);

  const onMove = useCallback((clientX, clientY) => {
    const info = dragInfoRef.current;
    if (!info.isDragging) return;

    const dx = clientX - info.startX;
    const dy = clientY - info.startY;
    const distance = Math.hypot(dx, dy);

    if (!info.hasMoved && distance > 6) {
      info.hasMoved = true;
      setIsActivelyDragging(true);
    }

    if (info.hasMoved) {
      const clamped = clampCoordinates(info.initialLeft + dx, info.initialTop + dy);
      latestPosRef.current = clamped;
      setPosition(clamped);
    }
  }, [clampCoordinates]);

  const endDrag = useCallback(() => {
    const info = dragInfoRef.current;
    if (!info.isDragging) return;

    if (info.hasMoved && latestPosRef.current) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(latestPosRef.current));
      } catch (_) {}
    }

    info.isDragging = false;
    setTimeout(() => {
      setIsActivelyDragging(false);
      info.hasMoved = false;
    }, 60);
  }, [storageKey]);

  const handleMouseDown = useCallback((e) => {
    if (e.button !== 0) return;
    startDrag(e.clientX, e.clientY);

    const handleMouseMove = (moveEvt) => onMove(moveEvt.clientX, moveEvt.clientY);
    const handleMouseUp = () => {
      endDrag();
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  }, [startDrag, onMove, endDrag]);

  const handleTouchStart = useCallback((e) => {
    if (!e.touches || e.touches.length === 0) return;
    const touch = e.touches[0];
    startDrag(touch.clientX, touch.clientY);

    const handleTouchMove = (moveEvt) => {
      if (!moveEvt.touches || moveEvt.touches.length === 0) return;
      const t = moveEvt.touches[0];
      onMove(t.clientX, t.clientY);
    };

    const handleTouchEnd = () => {
      endDrag();
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchEnd);
    };

    window.addEventListener('touchmove', handleTouchMove, { passive: true });
    window.addEventListener('touchend', handleTouchEnd);
    window.addEventListener('touchcancel', handleTouchEnd);
  }, [startDrag, onMove, endDrag]);

  const preventClickIfDragged = useCallback((e) => {
    if (dragInfoRef.current.hasMoved || isActivelyDragging) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    return false;
  }, [isActivelyDragging]);

  const resetPosition = useCallback(() => {
    try {
      localStorage.removeItem(storageKey);
    } catch (_) {}
    latestPosRef.current = null;
    setPosition(null);
  }, [storageKey]);

  return {
    buttonRef,
    position,
    isActivelyDragging,
    handleMouseDown,
    handleTouchStart,
    preventClickIfDragged,
    resetPosition
  };
};

export default useDraggableButton;
