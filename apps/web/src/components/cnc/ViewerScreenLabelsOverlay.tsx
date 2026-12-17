import React, { useEffect, useRef } from 'react';
import type { ToolpathRenderer, ViewerDatumInfo, ViewerTheme } from '@kmxcnc/viewer-3d';

export interface ViewerScreenLabelsOverlayProps {
  renderer: ToolpathRenderer | null;
  rendererEpoch: number;
  visible: boolean;
  theme: ViewerTheme;
  datumInfo?: ViewerDatumInfo | null;
}

const DatumReticleSvg: React.FC<{ color: string }> = ({ color }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" className="block drop-shadow-sm">
    <line x1="2" y1="12" x2="22" y2="12" stroke={color} strokeWidth="1.8" />
    <line x1="12" y1="2" x2="12" y2="22" stroke={color} strokeWidth="1.8" />
    <circle cx="12" cy="12" r="6.5" fill="rgba(15, 23, 42, 0.78)" stroke={color} strokeWidth="1.6" />
    <path d="M12,12 L12,5.5 A6.5,6.5 0 0,1 18.5,12 Z" fill={color} />
    <path d="M12,12 L12,18.5 A6.5,6.5 0 0,1 5.5,12 Z" fill={color} />
  </svg>
);

/**
 * Shared host-rendered HTML/SVG overlay for crisp Retina axis labels (+X/+Y/+Z)
 * and datum badges (G54 / G53 M0) across ALL ToolpathRenderer backends (WebGL,
 * WebGPU Native, and third-party renderer plugins).
 *
 * Updates DOM transforms directly via `renderer.onCameraChange` with zero React
 * re-renders during orbit, pan, or zoom.
 */
export const ViewerScreenLabelsOverlay: React.FC<ViewerScreenLabelsOverlayProps> = ({
  renderer,
  rendererEpoch,
  visible,
  theme,
  datumInfo,
}) => {
  const xRef = useRef<HTMLDivElement | null>(null);
  const yRef = useRef<HTMLDivElement | null>(null);
  const zRef = useRef<HTMLDivElement | null>(null);
  const workTargetRef = useRef<HTMLDivElement | null>(null);
  const workBadgeRef = useRef<HTMLDivElement | null>(null);
  const machineTargetRef = useRef<HTMLDivElement | null>(null);
  const machineBadgeRef = useRef<HTMLDivElement | null>(null);

  const m0 = datumInfo?.machineZeroInWork ?? { x: 0, y: 0, z: 0 };
  const sepDist = Math.hypot(m0.x, m0.y, m0.z);
  const isCoincident = sepDist < 0.5;
  const workLabelText = datumInfo?.workLabel || 'G54';
  const showDatums = visible && datumInfo?.visible !== false;

  useEffect(() => {
    if (!visible || !renderer?.projectToScreen) return;

    const place = (el: HTMLDivElement | null, x: number, y: number, show: boolean) => {
      if (!el) return;
      if (!show) {
        el.style.display = 'none';
        return;
      }
      el.style.display = 'block';
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
    };

    const update = () => {
      if (!renderer.projectToScreen) return;
      const origin = renderer.projectToScreen({ x: 0, y: 0, z: 0 });
      if (!origin || !origin.visible) {
        place(xRef.current, 0, 0, false);
        place(yRef.current, 0, 0, false);
        place(zRef.current, 0, 0, false);
        place(workTargetRef.current, 0, 0, false);
        place(workBadgeRef.current, 0, 0, false);
      } else {
        const placeAxis = (el: HTMLDivElement | null, tipWorld: { x: number; y: number; z: number }) => {
          const tip = renderer.projectToScreen!(tipWorld);
          if (!tip || !tip.visible) {
            place(el, 0, 0, false);
            return;
          }
          const dx = tip.x - origin.x;
          const dy = tip.y - origin.y;
          const len = Math.hypot(dx, dy);
          if (len < 3) {
            place(el, 0, 0, false);
            return;
          }
          // Position badge cleanly at constant ~60px screen distance along projected axis
          const dist = Math.min(Math.max(len + 12, 46), 68);
          place(el, origin.x + (dx / len) * dist, origin.y + (dy / len) * dist, true);
        };

        placeAxis(xRef.current, { x: 40, y: 0, z: 0 });
        placeAxis(yRef.current, { x: 0, y: 40, z: 0 });
        placeAxis(zRef.current, { x: 0, y: 0, z: 40 });

        if (showDatums) {
          place(workTargetRef.current, origin.x, origin.y, true);
          place(workBadgeRef.current, origin.x, origin.y - 20, true);
        } else {
          place(workTargetRef.current, 0, 0, false);
          place(workBadgeRef.current, 0, 0, false);
        }
      }

      if (showDatums && !isCoincident) {
        const m0Pt = renderer.projectToScreen({ x: m0.x, y: m0.y, z: m0.z });
        if (m0Pt && m0Pt.visible) {
          place(machineTargetRef.current, m0Pt.x, m0Pt.y, true);
          place(machineBadgeRef.current, m0Pt.x, m0Pt.y - 20, true);
        } else {
          place(machineTargetRef.current, 0, 0, false);
          place(machineBadgeRef.current, 0, 0, false);
        }
      } else {
        place(machineTargetRef.current, 0, 0, false);
        place(machineBadgeRef.current, 0, 0, false);
      }
    };

    update();
    const unsub = renderer.onCameraChange?.(update);
    return () => {
      unsub?.();
    };
  }, [
    renderer,
    rendererEpoch,
    visible,
    showDatums,
    isCoincident,
    m0.x,
    m0.y,
    m0.z,
  ]);

  if (!visible || !renderer?.projectToScreen) return null;

  const isDark = theme === 'dark';
  const badgeBg = isDark ? 'bg-slate-900/85' : 'bg-slate-50/90';
  const machineColor = isDark ? '#fbbf24' : '#d97706';
  const workColor = isDark ? '#34d399' : '#059669';
  const baseBadge = `pointer-events-none absolute left-0 top-0 select-none rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none shadow-sm ${badgeBg}`;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-[5] overflow-hidden"
    >
      {/* Axis Labels */}
      <div
        ref={xRef}
        style={{ display: 'none', color: '#f87171', borderColor: '#f87171' }}
        className={baseBadge}
      >
        +X
      </div>
      <div
        ref={yRef}
        style={{ display: 'none', color: '#4ade80', borderColor: '#4ade80' }}
        className={baseBadge}
      >
        +Y
      </div>
      <div
        ref={zRef}
        style={{ display: 'none', color: '#60a5fa', borderColor: '#60a5fa' }}
        className={baseBadge}
      >
        +Z
      </div>

      {/* Work Zero (G54) or Combined G53/G54 Datum */}
      {showDatums && (
        <>
          <div ref={workTargetRef} style={{ display: 'none' }} className="pointer-events-none absolute left-0 top-0">
            <DatumReticleSvg color={workColor} />
          </div>
          <div
            ref={workBadgeRef}
            style={{
              display: 'none',
              color: workColor,
              borderColor: isCoincident ? machineColor : workColor,
            }}
            className={baseBadge}
          >
            {isCoincident ? `G53 / ${workLabelText}` : workLabelText}
          </div>

          {!isCoincident && (
            <>
              <div
                ref={machineTargetRef}
                style={{ display: 'none' }}
                className="pointer-events-none absolute left-0 top-0"
              >
                <DatumReticleSvg color={machineColor} />
              </div>
              <div
                ref={machineBadgeRef}
                style={{ display: 'none', color: machineColor, borderColor: machineColor }}
                className={baseBadge}
              >
                G53 (M0)
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
};
