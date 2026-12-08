import { describe, expect, it } from 'vitest';
import { wheelCamera, zoomCamera, type Camera2D, type CameraWheelInput } from './cad-camera';

const camera: Camera2D = { cx: 60, cy: 40, zoom: 4 };
const viewport = { width: 800, height: 600 };
const input: CameraWheelInput = {
  deltaY: 0, deltaMode: 0,
  pinch: false, cursor: { x: 200, y: 120 },
};

function worldAt(state: Camera2D) {
  return {
    x: state.cx + (input.cursor.x - viewport.width / 2) / state.zoom,
    y: state.cy - (input.cursor.y - viewport.height / 2) / state.zoom,
  };
}

describe('CAD camera wheel navigation', () => {
  it('zooms on ordinary scroll at the OrbitControls rate, without modifiers', () => {
    const next = wheelCamera(camera, viewport, { ...input, deltaY: 100 });
    expect(next.zoom).toBeCloseTo(camera.zoom * 0.95);
    expect(worldAt(next).x).toBeCloseTo(worldAt(camera).x);
    expect(worldAt(next).y).toBeCloseTo(worldAt(camera).y);
  });

  it('uses the OrbitControls pinch multiplier for browser-generated Ctrl+wheel', () => {
    const pinch = wheelCamera(camera, viewport, { ...input, pinch: true, deltaY: 10 });
    const wheel = wheelCamera(camera, viewport, { ...input, deltaY: 100 });
    expect(pinch).toEqual(wheel);
  });

  it('responds proportionally to tiny pinch deltas instead of jumping 15 percent', () => {
    const next = wheelCamera(camera, viewport, { ...input, pinch: true, deltaY: -0.5 });
    expect(next.zoom).toBeGreaterThan(camera.zoom);
    expect(next.zoom / camera.zoom).toBeLessThan(1.003);
  });

  it('does not depend on how many events a trackpad emits', () => {
    const event = { ...input, pinch: true, deltaY: -1 };
    let accumulated = camera;
    for (let i = 0; i < 10; i++) accumulated = wheelCamera(accumulated, viewport, event);
    const combined = wheelCamera(camera, viewport, { ...event, deltaY: -10 });
    expect(accumulated.zoom).toBeCloseTo(combined.zoom);
    expect(accumulated.cx).toBeCloseTo(combined.cx);
    expect(accumulated.cy).toBeCloseTo(combined.cy);
  });

  it.each([1, 2])('normalizes deltaMode %i for zoom', (deltaMode) => {
    const units = deltaMode === 1 ? 16 : 100;
    expect(wheelCamera(camera, viewport, { ...input, deltaY: 1, deltaMode }))
      .toEqual(wheelCamera(camera, viewport, { ...input, deltaY: units }));
  });

  it('does nothing for zero vertical scroll', () => {
    expect(wheelCamera(camera, viewport, input)).toBe(camera);
  });

  it.each([0, Infinity])('clamps extreme zoom factor %s without moving the cursor anchor', (factor) => {
    const next = zoomCamera(camera, viewport, input.cursor, factor);
    expect(next.zoom).toBe(factor === 0 ? 0.15 : 200);
    expect(worldAt(next).x).toBeCloseTo(worldAt(camera).x);
    expect(worldAt(next).y).toBeCloseTo(worldAt(camera).y);
    expect(zoomCamera(next, viewport, input.cursor, factor)).toBe(next);
  });

  it('supports cumulative Safari gesture scales as incremental ratios', () => {
    const first = zoomCamera(camera, viewport, input.cursor, 1.1);
    const second = zoomCamera(first, viewport, input.cursor, 1.3 / 1.1);
    expect(second.zoom).toBeCloseTo(camera.zoom * 1.3);
    expect(worldAt(second).x).toBeCloseTo(worldAt(camera).x);
    expect(worldAt(second).y).toBeCloseTo(worldAt(camera).y);
  });
});
