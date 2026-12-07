import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface TooltipProps {
  /** Optional header rendered above the body in a slightly larger weight
   * with an accent color and a divider underneath. */
  title?: ReactNode;
  /** Tooltip body. Can be plain text or rich React nodes. Multi-line text
   * (\n) is rendered preserving the breaks. */
  content: ReactNode;
  /** Wrapped trigger element. Hover/focus on this shows the tooltip. */
  children: ReactNode;
  /** Hover delay before the tooltip appears (ms). Default 350 — matches the
   * native OS tooltip rhythm closely enough that it feels familiar. */
  delay?: number;
  /** Maximum tooltip width in px. Default 320. */
  maxWidth?: number;
  /** Where the tooltip sits relative to the trigger. Default "top". */
  side?: "top" | "bottom";
  /** Extra class(es) for the trigger wrapper — e.g. to make it the clipping
   * grid cell itself rather than an inner box. */
  triggerClassName?: string;
  /** Only show the tooltip when the trigger's content is actually clipped
   * (overflowing). Used for ellipsis cells where the tooltip just reveals the
   * full value — no point showing it when everything already fits. */
  onlyWhenClipped?: boolean;
}

/**
 * Modern, portal-rendered tooltip with arrow and fade-in animation. Replaces
 * the native HTML `title` attribute for spots where we want consistent
 * styling, multi-line content, and a richer visual.
 *
 * Uses position: fixed inside a body-level portal so the bubble can escape
 * any clipping ancestors (table cells, overflow:hidden containers, etc.).
 */
export function Tooltip({ title, content, children, delay = 350, maxWidth = 320, side = "top", triggerClassName, onlyWhenClipped }: TooltipProps) {
  const [show, setShow] = useState(false);
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);
  /** Horizontal shift applied when the tooltip would overflow the viewport.
   * Negative = pulled left to stay on screen, positive = pushed right. */
  const [shiftX, setShiftX] = useState(0);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const enterTimerRef = useRef<number | null>(null);

  const measure = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setCoords({
      x: rect.left + rect.width / 2,
      y: side === "top" ? rect.top : rect.bottom,
    });
    // Reset shift so the layout effect below can recompute from a clean slate.
    setShiftX(0);
  };

  const onEnter = () => {
    // Skip when the trigger content isn't actually clipped — nothing to reveal.
    if (onlyWhenClipped) {
      const el = triggerRef.current;
      if (el && el.scrollWidth <= el.clientWidth + 1) return;
    }
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
    enterTimerRef.current = window.setTimeout(() => {
      measure();
      setShow(true);
    }, delay);
  };
  const onLeave = () => {
    if (enterTimerRef.current) {
      clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    setShow(false);
  };

  // Re-measure on scroll/resize so the tooltip stays anchored if the trigger moves.
  useEffect(() => {
    if (!show) return;
    const reposition = () => measure();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show]);

  // Shift the bubble horizontally to keep it on screen.
  //
  // Earlier versions measured the rendered bubble width, but that's
  // unreliable: when the trigger is near the right edge the browser wraps
  // the bubble's text earlier than `maxWidth` would normally allow, so the
  // measured width was already the squeezed width — shifting then let the
  // bubble re-expand and overflow again.
  //
  // Instead we treat `maxWidth` as the worst-case width and compute the
  // shift purely from trigger position. This may shift slightly more than
  // necessary for short tooltips (bubble ends up a bit left of center) but
  // never lets it overflow.
  useLayoutEffect(() => {
    if (!show || !coords) return;
    const margin = 8;
    const vw = window.innerWidth;
    const halfWidth = maxWidth / 2;
    const expectedLeft = coords.x - halfWidth;
    const expectedRight = coords.x + halfWidth;
    let shift = 0;
    if (expectedRight > vw - margin) shift = -(expectedRight - (vw - margin));
    else if (expectedLeft < margin) shift = margin - expectedLeft;
    setShiftX(shift);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, coords, maxWidth]);

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onFocus={onEnter}
        onBlur={onLeave}
        className={triggerClassName ? `tooltip-trigger ${triggerClassName}` : "tooltip-trigger"}
      >
        {children}
      </span>
      {show &&
        coords &&
        createPortal(
          <div
            ref={bubbleRef}
            className={`tooltip-bubble tooltip-side-${side}`}
            style={{
              left: coords.x + shiftX,
              top: coords.y,
              maxWidth,
            }}
            role="tooltip"
          >
            <div className="tooltip-bubble-inner">
              {title && <div className="tooltip-bubble-title">{title}</div>}
              <div className="tooltip-bubble-body">{content}</div>
            </div>
            {/* When the bubble has been shifted to stay on screen, the arrow
                still anchors to the trigger by compensating the shift. */}
            <div className="tooltip-arrow" style={{ left: `calc(50% - ${shiftX}px)` }} />
          </div>,
          document.body,
        )}
    </>
  );
}
