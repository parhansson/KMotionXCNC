export interface Camera2D {
  /** World position at the center of the canvas (mm). */
  cx: number;
  cy: number;
  /** CSS pixels per millimeter. */
  zoom: number;
}

interface Viewport {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

/** Keep the world point under the cursor fixed, including at the zoom limits. */
export function zoomCamera(
  camera: Camera2D,
  viewport: Viewport,
  cursor: Point,
  factor: number,
): Camera2D {
  const zoom = Math.max(0.15, Math.min(200, camera.zoom * factor));
  if (zoom === camera.zoom) return camera;
  const dx = cursor.x - viewport.width / 2;
  const dy = cursor.y - viewport.height / 2;
  return {
    cx: camera.cx + dx / camera.zoom - dx / zoom,
    cy: camera.cy - dy / camera.zoom + dy / zoom,
    zoom,
  };
}

export interface CameraWheelInput {
  deltaY: number;
  deltaMode: number;
  /** Browser-generated Ctrl+wheel pinch, rather than a held Control key. */
  pinch: boolean;
  cursor: Point;
}

/** Match OrbitControls wheel/pinch zoom sensitivity, independent of event frequency. */
export function wheelCamera(camera: Camera2D, viewport: Viewport, input: CameraWheelInput): Camera2D {
  // Match OrbitControls' pixel/line/page normalization and exponential zoom.
  const units = input.deltaMode === 1 ? 16 : input.deltaMode === 2 ? 100 : 1;
  const delta = input.deltaY * units * (input.pinch ? 10 : 1);
  return zoomCamera(camera, viewport, input.cursor, Math.pow(0.95, delta / 100));
}
