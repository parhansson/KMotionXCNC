import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadCadCamUiPrefs, saveCadCamUiPrefs } from '../../lib/ui-preferences';
import {
  Activity,
  ArrowUpRight,
  ChevronDown,
  Circle,
  CornerUpRight,
  Crosshair,
  Grid3x3,
  Hand,
  Hexagon,
  Maximize2,
  Minus,
  MousePointer2,
  PenTool,
  RectangleHorizontal,
  Redo2,
  Ruler,
  Scissors,
  Slash,
  Sparkles,
  Spline,
  Square,
  Trash2,
  Undo2,
  Waypoints,
} from 'lucide-react';
import {
  getArcGeometry,
  sampleSpline,
  type BezierSegment,
  type CamOperation,
  type IgmDocument,
  type IgmParametricShape,
  type IgmSegment,
  type SplineSegment,
} from '@kmxcnc/igm';
import {
  DEFAULT_SNAP_OPTIONS,
  applyOrthoConstraint,
  createArcFrom3Points,
  createBezierSegment,
  createCircleSegment,
  createLineSegment,
  createPointSegment,
  resolveClickSelectionIds,
  createRectSegments,
  createSplineSegment,
  findConnectedContourIds,
  findSnapPoint,
  getSegmentMetrics,
  hitTestDocument,
  hitTestMarquee,
  pointAtDistance,
  type BezierHandleKey,
  type CadToolId,
  type Point2D,
  type SnapOptions,
  type SnapResult,
} from '@kmxcnc/cad-editor';
import {
  extractClosedLoops,
  resolveOperationSegments,
  type CamOrderOverlay,
  type ContourLeadPreview,
} from '@kmxcnc/cam-engine';
import type { PluginGenerator, PluginGeneratorManifest } from '@kmxcnc/plugin-sdk';
import type { MachineBounds } from '@kmxcnc/viewer-3d';
import { wheelCamera, zoomCamera, type Camera2D } from './cad-camera';
import { NumberInput } from '../ui/NumberInput';

export type ParametricToolSelection = { kind: 'generator'; generatorId: string };

export interface GhostPreviewState {
  doc: IgmDocument;
  offset: Point2D;
  /** Optional placement anchor marker (e.g. pocket center or generator insert point). */
  marker?: Point2D;
}

export interface CadCanvas2DProps {
  /** Whether the parent view is currently visible; disables global keyboard shortcuts when false. */
  isActive?: boolean;
  /** 'cad' shows full drawing/editing tools; 'cam' shows read-only selection/measure/pan for CAM target picking. */
  mode?: 'cad' | 'cam';
  doc: IgmDocument;
  activeLayerId: string;
  selectedIds: ReadonlySet<string>;
  /** Ordered CAM operations for rendering translucent pocket fills on active pocket targets. */
  operations?: readonly CamOperation[];
  /** Optional segment IDs to highlight (e.g. target geometry of the currently selected CAM operation). */
  highlightedIds?: ReadonlySet<string>;
  /** Optional CAM contour lead-in/lead-out previews rendered in `mode="cam"`. */
  camLeadPreviews?: readonly ContourLeadPreview[];
  /** Optional CAM execution-order badges (1, 2, 3...) and rapid transfer lines in CAM 2D mode. */
  camOrderOverlay?: CamOrderOverlay;
  /** Interactive CAM point-picking mode in `mode="cam"`. */
  camPickMode?: 'none' | 'start' | 'approach' | 'exit';
  /** Called when the user clicks a point in CAM pick mode. */
  onCamPickPoint?: (mode: 'start' | 'approach' | 'exit', point: Point2D) => void;
  /** Called when the user presses Esc to cancel CAM pick mode. */
  onCancelCamPick?: () => void;
  /** Optional interactive 2-point CAD action (Move 2-Pt or Mirror across line). */
  interactiveAction?:
    | { kind: 'move-2pt' }
    | { kind: 'mirror-line'; keepOriginal: boolean }
    | null;
  onCancelInteractiveAction?: () => void;
  onMirrorAcrossLine?: (a: Point2D, b: Point2D, keepOriginal: boolean) => void;
  /** Plugin generators available in the toolbar menu. */
  generators?: readonly (PluginGenerator | PluginGeneratorManifest)[];
  /** Currently active parametric/plugin tool (Pocket or Generator). */
  activeParametricTool?: ParametricToolSelection | null;
  onSelectParametricTool?: (selection: ParametricToolSelection | null) => void;
  onOpenExternalPlugins?: () => void;
  /** Optional live ghost preview of a parametric pocket or generator before insertion. */
  ghostPreview?: GhostPreviewState | null;
  /** Called when the user clicks on the canvas while a parametric tool is active. */
  onPickPlacementPoint?: (point: Point2D) => void;
  theme: 'dark' | 'light';
  machineBounds?: MachineBounds;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onSelectIds: (ids: Set<string>) => void;
  onAddSegments: (segments: IgmSegment[]) => void;
  /** Optional handler for creating first-class parametric 2D shapes (e.g. from the R Rect tool). */
  onAddParametricShape?: (shape: IgmParametricShape) => void;
  onMoveSelection: (dx: number, dy: number) => void;
  onSetBezierPoint?: (segmentId: string, handle: BezierHandleKey, point: Point2D) => void;
  onSetSplineControlPoint?: (segmentId: string, index: number, point: Point2D) => void;
  onFilletCorner?: (segIdA: string, segIdB: string, radius: number) => void;
  onChamferCorner?: (segIdA: string, segIdB: string, size: number) => void;
  onTrimSegment?: (segmentId: string, clickPoint: Point2D) => void;
  onExtendSegment?: (segmentId: string, clickPoint: Point2D) => void;
  onDeleteSelection: () => void;
}

const LAYER_PALETTE = [
  '#38bdf8',
  '#34d399',
  '#f472b6',
  '#a78bfa',
  '#fb923c',
  '#facc15',
  '#2dd4bf',
];

const DRAW_TOOLS: Array<{
  id: CadToolId;
  label: string;
  shortcut: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'select', label: 'Select', shortcut: 'V', icon: MousePointer2 },
  { id: 'point', label: 'Point', shortcut: 'D', icon: Crosshair },
  { id: 'line', label: 'Line', shortcut: 'L', icon: Minus },
  { id: 'polyline', label: 'Polyline', shortcut: 'P', icon: PenTool },
  { id: 'arc', label: '3-Pt Arc', shortcut: 'A', icon: Spline },
  { id: 'bezier', label: 'Bézier', shortcut: 'B', icon: Waypoints },
  { id: 'spline', label: 'Spline', shortcut: 'S', icon: Activity },
  { id: 'circle', label: 'Circle', shortcut: 'C', icon: Circle },
  { id: 'rect', label: 'Rect', shortcut: 'R', icon: Square },
  { id: 'polygon', label: 'Polygon', shortcut: 'G', icon: Hexagon },
  { id: 'slot', label: 'Slot', shortcut: 'O', icon: RectangleHorizontal },
  { id: 'fillet', label: 'Fillet', shortcut: 'F', icon: CornerUpRight },
  { id: 'chamfer', label: 'Chamfer', shortcut: 'K', icon: Slash },
  { id: 'trim', label: 'Trim', shortcut: 'T', icon: Scissors },
  { id: 'extend', label: 'Extend', shortcut: 'E', icon: ArrowUpRight },
];

const NAV_TOOLS: Array<{
  id: CadToolId;
  label: string;
  shortcut: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'measure', label: 'Measure', shortcut: 'M', icon: Ruler },
  { id: 'pan', label: 'Pan', shortcut: 'H', icon: Hand },
];

const TOOLS = [...DRAW_TOOLS, ...NAV_TOOLS];

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bg: string,
  fg: string,
) {
  ctx.save();
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const metrics = ctx.measureText(text);
  const padX = 5;
  const h = 18;
  const w = metrics.width + padX * 2;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - h / 2, w, h, 4);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

export const CadCanvas2D: React.FC<CadCanvas2DProps> = ({
  isActive = true,
  mode = 'cad',
  doc,
  activeLayerId,
  selectedIds,
  operations,
  highlightedIds,
  camLeadPreviews,
  camOrderOverlay,
  camPickMode = 'none',
  onCamPickPoint,
  onCancelCamPick,
  interactiveAction = null,
  onCancelInteractiveAction,
  onMirrorAcrossLine,
  generators = [],
  activeParametricTool = null,
  onSelectParametricTool,
  onOpenExternalPlugins,
  ghostPreview = null,
  onPickPlacementPoint,
  theme,
  machineBounds,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onSelectIds,
  onAddSegments,
  onAddParametricShape,
  onMoveSelection,
  onSetBezierPoint,
  onSetSplineControlPoint,
  onFilletCorner,
  onChamferCorner,
  onTrimSegment,
  onExtendSegment,
  onDeleteSelection,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initialUiPrefs = useMemo(() => loadCadCamUiPrefs(), []);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toolbarMenuRef = useRef<HTMLDivElement | null>(null);

  const [openMenu, setOpenMenu] = useState<'generators' | null>(null);
  const [size, setSize] = useState({ width: 640, height: 420 });
  const [camera, setCamera] = useState<Camera2D>(
    initialUiPrefs.canvas2dCamera ?? { cx: 60, cy: 40, zoom: 4 },
  );
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const [tool, setTool] = useState<CadToolId>('select');
  const [actionAnchor, setActionAnchor] = useState<Point2D | null>(null);
  const isCamMode = mode === 'cam';

  useEffect(() => {
    if (!interactiveAction) {
      setActionAnchor(null);
      setDragDelta(null);
    }
  }, [interactiveAction]);

  useEffect(() => {
    if (isCamMode && tool !== 'select' && tool !== 'measure' && tool !== 'pan') {
      setTool('select');
      setDraftPoints([]);
      setCornerFirstSegId(null);
      setTypedLength('');
      setOpenMenu(null);
    }
  }, [isCamMode, tool]);
  const [snapEnabled, setSnapEnabled] = useState(initialUiPrefs.snapEnabled ?? true);
  const [gridStepMm, setGridStepMm] = useState(initialUiPrefs.gridStepMm ?? 5);
  const [showDimensions, setShowDimensions] = useState(initialUiPrefs.showDimensions ?? true);

  useEffect(() => {
    saveCadCamUiPrefs({ snapEnabled, gridStepMm, showDimensions });
  }, [snapEnabled, gridStepMm, showDimensions]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveCadCamUiPrefs({ canvas2dCamera: camera });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [camera]);

  useEffect(() => {
    return () => {
      saveCadCamUiPrefs({ canvas2dCamera: cameraRef.current });
    };
  }, []);

  // Interactive drawing / drag states
  const [draftPoints, setDraftPoints] = useState<Point2D[]>([]);
  const [cornerFirstSegId, setCornerFirstSegId] = useState<string | null>(null);
  const [filletRadius, setFilletRadius] = useState(5);
  const [chamferSize, setChamferSize] = useState(3);
  const [polygonSides, setPolygonSides] = useState(6);
  const [slotWidth, setSlotWidth] = useState(10);
  const [measurePts, setMeasurePts] = useState<[Point2D, Point2D] | null>(null);
  const [cursorWorld, setCursorWorld] = useState<Point2D>({ x: 0, y: 0 });
  const [activeSnap, setActiveSnap] = useState<SnapResult>({ point: { x: 0, y: 0 }, kind: 'none' });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [typedLength, setTypedLength] = useState('');
  const [shiftDown, setShiftDown] = useState(false);

  // Panning / Marquee / Drag-move refs
  const panStateRef = useRef<{ startX: number; startY: number; cx: number; cy: number } | null>(null);
  const marqueeRef = useRef<{ start: Point2D; current: Point2D } | null>(null);
  const [marqueeBox, setMarqueeBox] = useState<{ start: Point2D; current: Point2D } | null>(null);
  const dragMoveRef = useRef<{ start: Point2D; current: Point2D } | null>(null);
  const [dragDelta, setDragDelta] = useState<Point2D | null>(null);
  const dragHandleRef = useRef<
    | { segmentId: string; kind: 'bezier'; bezierKey: BezierHandleKey; current: Point2D }
    | { segmentId: string; kind: 'spline'; splineIndex: number; current: Point2D }
    | null
  >(null);
  const [dragHandlePreview, setDragHandlePreview] = useState<
    | { segmentId: string; kind: 'bezier'; bezierKey: BezierHandleKey; point: Point2D }
    | { segmentId: string; kind: 'spline'; splineIndex: number; point: Point2D }
    | null
  >(null);
  const hasAutoFitRef = useRef(Boolean(initialUiPrefs.canvas2dCamera));

  // If exactly one Bezier or Spline segment is selected, expose it for control-point handle editing
  const singleSelectedCurve = useMemo<BezierSegment | SplineSegment | null>(() => {
    if (selectedIds.size !== 1) return null;
    const onlyId = Array.from(selectedIds)[0]!;
    for (const layer of doc.layers) {
      if (!layer.visible) continue;
      for (const seg of layer.segments) {
        if (seg.id === onlyId && (seg.type === 'bezier' || seg.type === 'spline')) {
          return seg;
        }
      }
    }
    return null;
  }, [doc, selectedIds]);

  const layerColorMap = useMemo(() => {
    const map = new Map<string, string>();
    doc.layers.forEach((l, i) => {
      map.set(l.id, l.color || LAYER_PALETTE[i % LAYER_PALETTE.length]!);
    });
    return map;
  }, [doc.layers]);

  // Precompute closed loops for any enabled pocket operations (for translucent evenodd shading)
  const pocketOpLoops = useMemo(() => {
    const list: Array<{ id: string; loops: Array<Array<{ x: number; y: number }>> }> = [];
    if (!operations || operations.length === 0) return list;
    for (const op of operations) {
      if (!op.enabled || op.kind !== 'pocket') continue;
      const segs = resolveOperationSegments(doc, op.target);
      if (segs.length === 0) continue;
      const { loops } = extractClosedLoops(segs, 0.05, 0.1);
      if (loops.length > 0) list.push({ id: op.id, loops });
    }
    return list;
  }, [doc, operations]);

  // Close toolbar dropdowns when clicking outside
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (toolbarMenuRef.current && !toolbarMenuRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [openMenu]);

  // Group plugin generators by category for the dropdown menu
  const groupedGenerators = useMemo(() => {
    const groups = new Map<string, (PluginGenerator | PluginGeneratorManifest)[]>();
    for (const g of generators) {
      const cat = g.category?.trim() || 'Generators';
      const list = groups.get(cat) ?? [];
      list.push(g);
      groups.set(cat, list);
    }
    return Array.from(groups.entries());
  }, [generators]);

  // Resize observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      setSize({
        width: Math.max(100, Math.floor(rect.width)),
        height: Math.max(100, Math.floor(rect.height)),
      });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitView = useCallback(() => {
    const b = doc.bounds;
    const minX = !b.empty ? b.min.x : 0;
    const maxX = !b.empty ? b.max.x : 120;
    const minY = !b.empty ? b.min.y : 0;
    const maxY = !b.empty ? b.max.y : 80;
    const w = Math.max(10, maxX - minX);
    const h = Math.max(10, maxY - minY);
    const zoomX = (size.width * 0.8) / w;
    const zoomY = (size.height * 0.8) / h;
    const zoom = Math.max(0.2, Math.min(80, Math.min(zoomX, zoomY)));
    setCamera({
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      zoom,
    });
  }, [doc.bounds, size.width, size.height]);

  useEffect(() => {
    if (!hasAutoFitRef.current && size.width > 120 && !doc.bounds.empty) {
      hasAutoFitRef.current = true;
      fitView();
    }
  }, [size.width, doc.bounds.empty, fitView]);

  const worldToScreen = useCallback(
    (p: Point2D): Point2D => ({
      x: (p.x - camera.cx) * camera.zoom + size.width / 2,
      y: size.height / 2 - (p.y - camera.cy) * camera.zoom,
    }),
    [camera, size.width, size.height],
  );

  const screenToWorld = useCallback(
    (sx: number, sy: number): Point2D => ({
      x: (sx - size.width / 2) / camera.zoom + camera.cx,
      y: (size.height / 2 - sy) / camera.zoom + camera.cy,
    }),
    [camera, size.width, size.height],
  );

  const computeSnappedPoint = useCallback(
    (rawWorld: Point2D, orthoAnchor?: Point2D): SnapResult => {
      const target = shiftDown && orthoAnchor ? applyOrthoConstraint(orthoAnchor, rawWorld) : rawWorld;
      const snapOpts: SnapOptions = {
        ...DEFAULT_SNAP_OPTIONS,
        enabled: snapEnabled,
        gridStepMm,
        snapRadiusMm: Math.max(0.5, 12 / camera.zoom),
        ...(orthoAnchor ? { anchorPoint: orthoAnchor } : {}),
      };
      return findSnapPoint(doc, target, snapOpts);
    },
    [doc, snapEnabled, gridStepMm, camera.zoom, shiftDown],
  );

  // Keyboard shortcuts & direct numeric length entry
  useEffect(() => {
    if (!isActive) {
      setShiftDown(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftDown(true);
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
        return;
      }

      if (e.key === 'Escape') {
        setOpenMenu(null);
        setDraftPoints([]);
        setCornerFirstSegId(null);
        setTypedLength('');
        setMeasurePts(null);
        if (interactiveAction) {
          setActionAnchor(null);
          setDragDelta(null);
          onCancelInteractiveAction?.();
        } else if (isCamMode && camPickMode !== 'none') {
          onCancelCamPick?.();
        } else if (activeParametricTool) {
          onSelectParametricTool?.(null);
        } else if (tool !== 'select') {
          setTool('select');
        } else {
          onSelectIds(new Set());
        }
        return;
      }

      // Arrow-key nudge on selected geometry in Select mode (Shift = 0.1 mm, Alt = 10 mm, default = gridStep)
      if (
        !isCamMode &&
        tool === 'select' &&
        !interactiveAction &&
        selectedIds.size > 0 &&
        draftPoints.length === 0 &&
        (e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight')
      ) {
        e.preventDefault();
        const step = e.shiftKey ? 0.1 : e.altKey ? 10 : Math.max(0.1, gridStepMm);
        const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
        const dy = e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0;
        onMoveSelection(dx, dy);
        return;
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && !isCamMode && draftPoints.length === 0 && !typedLength) {
        if (selectedIds.size > 0) {
          e.preventDefault();
          onDeleteSelection();
        }
        return;
      }

      if (e.key === 'Enter' && tool === 'spline' && draftPoints.length >= 2) {
        e.preventDefault();
        const seg = createSplineSegment(draftPoints, activeLayerId, 3, false);
        onAddSegments([seg]);
        onSelectIds(new Set([seg.id!]));
        setDraftPoints([]);
        return;
      }

      // Direct numeric input while drawing line / polyline / circle
      if (
        draftPoints.length > 0 &&
        (tool === 'line' || tool === 'polyline' || tool === 'circle')
      ) {
        if (/^[0-9.]$/.test(e.key)) {
          e.preventDefault();
          setTypedLength((prev) => prev + e.key);
          return;
        }
        if (e.key === 'Backspace' && typedLength.length > 0) {
          e.preventDefault();
          setTypedLength((prev) => prev.slice(0, -1));
          return;
        }
        if (e.key === 'Enter' && typedLength.length > 0) {
          e.preventDefault();
          const val = Number(typedLength);
          setTypedLength('');
          if (Number.isFinite(val) && val > 0) {
            const anchor = draftPoints[draftPoints.length - 1]!;
            if (tool === 'circle') {
              if (onAddParametricShape) {
                onAddParametricShape({
                  kind: 'circle',
                  centerX: anchor.x,
                  centerY: anchor.y,
                  diameter: Math.round(val * 2 * 1000) / 1000,
                });
              } else {
                const seg = createCircleSegment(anchor, val, activeLayerId);
                onAddSegments([seg]);
                onSelectIds(new Set([seg.id!]));
              }
              setDraftPoints([]);
            } else {
              const endPt = pointAtDistance(anchor, activeSnap.point, val);
              const seg = createLineSegment(anchor, endPt, activeLayerId);
              onAddSegments([seg]);
              onSelectIds(new Set([seg.id!]));
              if (tool === 'polyline') {
                setDraftPoints([endPt]);
              } else {
                setDraftPoints([]);
              }
            }
          }
          return;
        }
      }

      // Tool single-key shortcuts
      const lower = e.key.toLowerCase();
      const allowedTools = isCamMode
        ? TOOLS.filter((t) => t.id === 'select' || t.id === 'measure' || t.id === 'pan')
        : TOOLS;
      const matched = allowedTools.find((t) => t.shortcut.toLowerCase() === lower);
      if (matched) {
        e.preventDefault();
        setOpenMenu(null);
        setDraftPoints([]);
        setCornerFirstSegId(null);
        setTypedLength('');
        onSelectParametricTool?.(null);
        setTool(matched.id);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftDown(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    isActive,
    tool,
    activeParametricTool,
    draftPoints,
    typedLength,
    activeSnap.point,
    activeLayerId,
    selectedIds,
    onAddSegments,
    onDeleteSelection,
    onRedo,
    onSelectIds,
    onSelectParametricTool,
    onUndo,
    isCamMode,
    camPickMode,
    onCancelCamPick,
  ]);

  // Pointer handlers
  const getCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>): Point2D => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const sc = getCanvasCoords(e);
    const rawWorld = screenToWorld(sc.x, sc.y);

    // Middle-button drag, OrbitControls-style right-button drag, or Pan tool.
    if (e.button === 1 || e.button === 2 || tool === 'pan') {
      e.preventDefault();
      panStateRef.current = { startX: sc.x, startY: sc.y, cx: camera.cx, cy: camera.cy };
      return;
    }
    if (e.button !== 0) return;

    const anchor = draftPoints.length > 0 ? draftPoints[draftPoints.length - 1] : undefined;
    const snap = computeSnappedPoint(rawWorld, anchor);
    const pt = snap.point;

    // Click-to-place for active parametric tool (Pocket or Plugin Generator)
    if (activeParametricTool && onPickPlacementPoint) {
      onPickPlacementPoint(pt);
      return;
    }

    // Interactive 2-point CAD actions (Move 2-Pt or Mirror across line)
    if (!isCamMode && interactiveAction) {
      if (!actionAnchor) {
        setActionAnchor(pt);
        return;
      }
      if (interactiveAction.kind === 'move-2pt') {
        const dx = pt.x - actionAnchor.x;
        const dy = pt.y - actionAnchor.y;
        setActionAnchor(null);
        setDragDelta(null);
        if (Math.hypot(dx, dy) > 1e-6) {
          onMoveSelection(dx, dy);
        }
        onCancelInteractiveAction?.();
      } else if (interactiveAction.kind === 'mirror-line') {
        if (Math.hypot(pt.x - actionAnchor.x, pt.y - actionAnchor.y) > 1e-4) {
          onMirrorAcrossLine?.(actionAnchor, pt, interactiveAction.keepOriginal);
          setActionAnchor(null);
          onCancelInteractiveAction?.();
        }
      }
      return;
    }

    // Interactive CAM Start / Approach point picking in CAM 2D Target Picker
    if (isCamMode && camPickMode !== 'none' && onCamPickPoint) {
      onCamPickPoint(camPickMode, rawWorld);
      return;
    }

    if (tool === 'select') {
      // First check draggable control-point handles on a single selected Bezier/Spline (CAD mode only)
      if (!isCamMode && singleSelectedCurve && singleSelectedCurve.id) {
        const handleRadiusPx = 10;
        if (singleSelectedCurve.type === 'bezier' && onSetBezierPoint) {
          const handles: Array<{ key: BezierHandleKey; pt: Point2D }> = [
            { key: 'cp1', pt: singleSelectedCurve.cp1 },
            { key: 'cp2', pt: singleSelectedCurve.cp2 },
            { key: 'start', pt: singleSelectedCurve.start },
            { key: 'end', pt: singleSelectedCurve.end },
          ];
          for (const h of handles) {
            const hSc = worldToScreen(h.pt);
            if (Math.hypot(sc.x - hSc.x, sc.y - hSc.y) <= handleRadiusPx) {
              dragHandleRef.current = {
                segmentId: singleSelectedCurve.id,
                kind: 'bezier',
                bezierKey: h.key,
                current: h.pt,
              };
              setDragHandlePreview({
                segmentId: singleSelectedCurve.id,
                kind: 'bezier',
                bezierKey: h.key,
                point: h.pt,
              });
              return;
            }
          }
        } else if (singleSelectedCurve.type === 'spline' && onSetSplineControlPoint) {
          for (let idx = 0; idx < singleSelectedCurve.controlPoints.length; idx++) {
            const cp = singleSelectedCurve.controlPoints[idx]!;
            const hSc = worldToScreen(cp);
            if (Math.hypot(sc.x - hSc.x, sc.y - hSc.y) <= handleRadiusPx) {
              dragHandleRef.current = {
                segmentId: singleSelectedCurve.id,
                kind: 'spline',
                splineIndex: idx,
                current: cp,
              };
              setDragHandlePreview({
                segmentId: singleSelectedCurve.id,
                kind: 'spline',
                splineIndex: idx,
                point: cp,
              });
              return;
            }
          }
        }
      }

      // Check draggable center handle on selected circles / arcs so users can grab the center directly
      if (!isCamMode && selectedIds.size > 0) {
        const centerHitPx = 11;
        for (const layer of doc.layers) {
          if (!layer.visible) continue;
          for (const seg of layer.segments) {
            if (!seg.id || !selectedIds.has(seg.id) || seg.type !== 'arc') continue;
            const cSc = worldToScreen(seg.center);
            if (Math.hypot(sc.x - cSc.x, sc.y - cSc.y) <= centerHitPx) {
              const centerPt = { x: seg.center.x, y: seg.center.y };
              dragMoveRef.current = { start: centerPt, current: centerPt };
              setDragDelta({ x: 0, y: 0 });
              return;
            }
          }
        }
      }

      const tol = Math.max(0.5, 8 / camera.zoom);
      const hit = hitTestDocument(doc, rawWorld, tol);
      if (hit) {
        // Plain click selects the outermost IgmGroupObject (if grouped), or the
        // parametric/legacy shapeId (if part of a shape); Alt+click isolates the
        // individual sub-segment.
        const unitIds = resolveClickSelectionIds(doc, hit.layerId, hit.segmentId, e.altKey);

        if (e.shiftKey) {
          const next = new Set(selectedIds);
          const allSelected = unitIds.every((id) => next.has(id));
          for (const id of unitIds) {
            if (allSelected) next.delete(id);
            else next.add(id);
          }
          onSelectIds(next);
        } else if (!unitIds.every((id) => selectedIds.has(id))) {
          onSelectIds(new Set(unitIds));
        }
        // Start drag move on selected geometry (CAD mode only)
        if (!isCamMode) {
          dragMoveRef.current = { start: pt, current: pt };
          setDragDelta({ x: 0, y: 0 });
        }
      } else {
        if (!e.shiftKey) onSelectIds(new Set());
        marqueeRef.current = { start: rawWorld, current: rawWorld };
        setMarqueeBox({ start: rawWorld, current: rawWorld });
      }
      return;
    }

    if (tool === 'fillet' || tool === 'chamfer') {
      const tol = Math.max(0.5, 8 / camera.zoom);
      const hit = hitTestDocument(doc, rawWorld, tol);
      if (!hit) {
        setCornerFirstSegId(null);
        return;
      }
      if (!cornerFirstSegId) {
        setCornerFirstSegId(hit.segmentId);
        onSelectIds(new Set([hit.segmentId]));
      } else if (hit.segmentId === cornerFirstSegId) {
        setCornerFirstSegId(null);
      } else {
        if (tool === 'fillet') {
          onFilletCorner?.(cornerFirstSegId, hit.segmentId, Math.max(0.1, filletRadius));
        } else {
          onChamferCorner?.(cornerFirstSegId, hit.segmentId, Math.max(0.1, chamferSize));
        }
        setCornerFirstSegId(null);
      }
      return;
    }

    if (tool === 'trim' || tool === 'extend') {
      const tol = Math.max(0.5, 8 / camera.zoom);
      const hit = hitTestDocument(doc, rawWorld, tol);
      if (hit) {
        if (tool === 'trim') {
          onTrimSegment?.(hit.segmentId, rawWorld);
        } else {
          onExtendSegment?.(hit.segmentId, rawWorld);
        }
      }
      return;
    }

    if (tool === 'measure') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
        setMeasurePts(null);
      } else {
        setMeasurePts([draftPoints[0]!, pt]);
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'line') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
        setTypedLength('');
      } else {
        const seg = createLineSegment(draftPoints[0]!, pt, activeLayerId);
        onAddSegments([seg]);
        onSelectIds(new Set([seg.id!]));
        setDraftPoints([]);
        setTypedLength('');
      }
      return;
    }

    if (tool === 'polyline') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
        setTypedLength('');
      } else {
        const prev = draftPoints[draftPoints.length - 1]!;
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-4) {
          const seg = createLineSegment(prev, pt, activeLayerId);
          onAddSegments([seg]);
          onSelectIds(new Set([seg.id!]));
          setDraftPoints([pt]);
          setTypedLength('');
        }
      }
      return;
    }

    if (tool === 'circle') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
        setTypedLength('');
      } else {
        const center = draftPoints[0]!;
        const r = Math.hypot(pt.x - center.x, pt.y - center.y);
        if (r > 0.05) {
          if (onAddParametricShape) {
            onAddParametricShape({
              kind: 'circle',
              centerX: center.x,
              centerY: center.y,
              diameter: Math.round(r * 2 * 1000) / 1000,
            });
          } else {
            const seg = createCircleSegment(center, r, activeLayerId);
            onAddSegments([seg]);
            onSelectIds(new Set([seg.id!]));
          }
        }
        setDraftPoints([]);
        setTypedLength('');
      }
      return;
    }

    if (tool === 'rect') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
      } else {
        const p0 = draftPoints[0]!;
        const lengthX = Math.abs(pt.x - p0.x);
        const widthY = Math.abs(pt.y - p0.y);
        if (lengthX > 1e-4 && widthY > 1e-4) {
          if (onAddParametricShape) {
            onAddParametricShape({
              kind: 'rect',
              centerX: (p0.x + pt.x) / 2,
              centerY: (p0.y + pt.y) / 2,
              lengthX: Math.round(lengthX * 1000) / 1000,
              widthY: Math.round(widthY * 1000) / 1000,
              cornerRadius: 0,
            });
          } else {
            const segs = createRectSegments(p0, pt, activeLayerId);
            if (segs.length > 0) {
              onAddSegments(segs);
              onSelectIds(new Set(segs.map((s) => s.id!)));
            }
          }
        }
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'polygon') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
      } else {
        const c = draftPoints[0]!;
        const r = Math.hypot(pt.x - c.x, pt.y - c.y);
        if (r > 1e-4 && onAddParametricShape) {
          const angleDeg = Math.round(((Math.atan2(pt.y - c.y, pt.x - c.x) * 180) / Math.PI) * 100) / 100;
          onAddParametricShape({
            kind: 'polygon',
            centerX: c.x,
            centerY: c.y,
            sides: Math.max(3, Math.round(polygonSides)),
            radius: Math.round(r * 1000) / 1000,
            angleDeg,
            cornerRadius: 0,
          });
        }
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'slot') {
      if (draftPoints.length === 0) {
        setDraftPoints([pt]);
      } else {
        const a = draftPoints[0]!;
        const w = Math.max(0.1, slotWidth);
        const c2c = Math.hypot(pt.x - a.x, pt.y - a.y);
        const angleDeg =
          c2c > 1e-4
            ? Math.round(((Math.atan2(pt.y - a.y, pt.x - a.x) * 180) / Math.PI) * 100) / 100
            : 0;
        if (onAddParametricShape) {
          onAddParametricShape({
            kind: 'slot',
            centerX: (a.x + pt.x) / 2,
            centerY: (a.y + pt.y) / 2,
            length: Math.round((c2c + w) * 1000) / 1000,
            width: Math.round(w * 1000) / 1000,
            angleDeg,
          });
        }
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'arc') {
      if (draftPoints.length < 2) {
        setDraftPoints([...draftPoints, pt]);
      } else {
        const seg = createArcFrom3Points(draftPoints[0]!, draftPoints[1]!, pt, activeLayerId);
        onAddSegments([seg]);
        onSelectIds(new Set([seg.id!]));
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'point') {
      const seg = createPointSegment(pt, activeLayerId);
      onAddSegments([seg]);
      onSelectIds(new Set([seg.id!]));
      return;
    }

    if (tool === 'bezier') {
      if (draftPoints.length < 3) {
        setDraftPoints([...draftPoints, pt]);
      } else {
        const seg = createBezierSegment(
          draftPoints[0]!,
          draftPoints[1]!,
          draftPoints[2]!,
          pt,
          activeLayerId,
        );
        onAddSegments([seg]);
        onSelectIds(new Set([seg.id!]));
        setDraftPoints([]);
      }
      return;
    }

    if (tool === 'spline') {
      if (draftPoints.length >= 3) {
        const first = draftPoints[0]!;
        const closeTol = Math.max(0.5, 10 / camera.zoom);
        if (Math.hypot(pt.x - first.x, pt.y - first.y) <= closeTol) {
          const seg = createSplineSegment(draftPoints, activeLayerId, 3, true);
          onAddSegments([seg]);
          onSelectIds(new Set([seg.id!]));
          setDraftPoints([]);
          return;
        }
      }
      setDraftPoints([...draftPoints, pt]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const sc = getCanvasCoords(e);
    const pan = panStateRef.current;
    if (pan) {
      // Capture the drag snapshot before React queues the update: pointerup may
      // clear the ref before the updater runs (including StrictMode replays).
      const dxPx = sc.x - pan.startX;
      const dyPx = sc.y - pan.startY;
      setCamera((prev) => ({
        ...prev,
        cx: pan.cx - dxPx / prev.zoom,
        cy: pan.cy + dyPx / prev.zoom,
      }));
      return;
    }

    const rawWorld = screenToWorld(sc.x, sc.y);
    setCursorWorld(rawWorld);

    if (marqueeRef.current) {
      marqueeRef.current = { ...marqueeRef.current, current: rawWorld };
      setMarqueeBox(marqueeRef.current);
      return;
    }

    const anchor = draftPoints.length > 0 ? draftPoints[draftPoints.length - 1] : undefined;
    const snap = computeSnappedPoint(rawWorld, anchor);
    setActiveSnap(snap);

    if (dragHandleRef.current) {
      const h = dragHandleRef.current;
      const snapPt = snap.point;
      if (h.kind === 'bezier') {
        dragHandleRef.current = { ...h, current: snapPt };
        setDragHandlePreview({
          segmentId: h.segmentId,
          kind: 'bezier',
          bezierKey: h.bezierKey,
          point: snapPt,
        });
      } else {
        dragHandleRef.current = { ...h, current: snapPt };
        setDragHandlePreview({
          segmentId: h.segmentId,
          kind: 'spline',
          splineIndex: h.splineIndex,
          point: snapPt,
        });
      }
      return;
    }

    if (dragMoveRef.current) {
      dragMoveRef.current = { ...dragMoveRef.current, current: snap.point };
      setDragDelta({
        x: snap.point.x - dragMoveRef.current.start.x,
        y: snap.point.y - dragMoveRef.current.start.y,
      });
      return;
    }

    if (!isCamMode && interactiveAction?.kind === 'move-2pt' && actionAnchor) {
      setDragDelta({
        x: snap.point.x - actionAnchor.x,
        y: snap.point.y - actionAnchor.y,
      });
    }

    if (tool === 'select') {
      // First check draggable control-point handles on a single selected Bezier/Spline (CAD mode only)
      if (!isCamMode && singleSelectedCurve && singleSelectedCurve.id) {
        const handleRadiusPx = 10;
        if (singleSelectedCurve.type === 'bezier' && onSetBezierPoint) {
          const handles: Array<{ key: BezierHandleKey; pt: Point2D }> = [
            { key: 'cp1', pt: singleSelectedCurve.cp1 },
            { key: 'cp2', pt: singleSelectedCurve.cp2 },
            { key: 'start', pt: singleSelectedCurve.start },
            { key: 'end', pt: singleSelectedCurve.end },
          ];
          for (const h of handles) {
            const hSc = worldToScreen(h.pt);
            if (Math.hypot(sc.x - hSc.x, sc.y - hSc.y) <= handleRadiusPx) {
              dragHandleRef.current = {
                segmentId: singleSelectedCurve.id,
                kind: 'bezier',
                bezierKey: h.key,
                current: h.pt,
              };
              setDragHandlePreview({
                segmentId: singleSelectedCurve.id,
                kind: 'bezier',
                bezierKey: h.key,
                point: h.pt,
              });
              return;
            }
          }
        } else if (singleSelectedCurve.type === 'spline' && onSetSplineControlPoint) {
          for (let idx = 0; idx < singleSelectedCurve.controlPoints.length; idx++) {
            const cp = singleSelectedCurve.controlPoints[idx]!;
            const hSc = worldToScreen(cp);
            if (Math.hypot(sc.x - hSc.x, sc.y - hSc.y) <= handleRadiusPx) {
              dragHandleRef.current = {
                segmentId: singleSelectedCurve.id,
                kind: 'spline',
                splineIndex: idx,
                current: cp,
              };
              setDragHandlePreview({
                segmentId: singleSelectedCurve.id,
                kind: 'spline',
                splineIndex: idx,
                point: cp,
              });
              return;
            }
          }
        }
      }

      const tol = Math.max(0.5, 8 / camera.zoom);
      const hit = hitTestDocument(doc, rawWorld, tol);
      setHoveredId(hit?.segmentId ?? null);
    } else {
      setHoveredId(null);
    }
  };

  const handlePointerUp = () => {
    panStateRef.current = null;

    if (marqueeRef.current) {
      const { start, current } = marqueeRef.current;
      if (Math.hypot(current.x - start.x, current.y - start.y) > 1 / camera.zoom) {
        const ids = hitTestMarquee(doc, start, current);
        onSelectIds(new Set(ids));
      }
      marqueeRef.current = null;
      setMarqueeBox(null);
    }

    if (dragHandleRef.current) {
      const h = dragHandleRef.current;
      if (h.kind === 'bezier') {
        onSetBezierPoint?.(h.segmentId, h.bezierKey, h.current);
      } else {
        onSetSplineControlPoint?.(h.segmentId, h.splineIndex, h.current);
      }
      dragHandleRef.current = null;
      setDragHandlePreview(null);
      return;
    }

    if (dragMoveRef.current) {
      const dx = dragMoveRef.current.current.x - dragMoveRef.current.start.x;
      const dy = dragMoveRef.current.current.y - dragMoveRef.current.start.y;
      if (Math.hypot(dx, dy) > 0.01) {
        onMoveSelection(dx, dy);
      }
      dragMoveRef.current = null;
      setDragDelta(null);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool === 'spline' && draftPoints.length >= 2) {
      const seg = createSplineSegment(draftPoints, activeLayerId, 3, false);
      onAddSegments([seg]);
      onSelectIds(new Set([seg.id!]));
      setDraftPoints([]);
      return;
    }
    if (tool !== 'select') return;
    const rect = canvasRef.current!.getBoundingClientRect();
    const rawWorld = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const tol = Math.max(0.5, 8 / camera.zoom);
    const hit = hitTestDocument(doc, rawWorld, tol);
    if (!hit) return;
    const connected = findConnectedContourIds(doc, hit.segmentId);
    if (connected.length > 0) {
      if (e.shiftKey) {
        const next = new Set(selectedIds);
        for (const id of connected) next.add(id);
        onSelectIds(next);
      } else {
        onSelectIds(new Set(connected));
      }
    }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !isActive) return;
    let controlDown = false;
    let gestureScale = 1;
    const onKey = (event: KeyboardEvent) => { controlDown = event.ctrlKey; };
    const onBlur = () => { controlDown = false; gestureScale = 1; };
    const cursor = (event: { clientX: number; clientY: number }) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const input = {
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        pinch: event.ctrlKey && !controlDown,
        cursor: cursor(event),
      };
      setCamera((previous) => wheelCamera(previous, size, input));
    };
    // Safari on macOS reports trackpad pinch as GestureEvents instead of Ctrl+wheel.
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      gestureScale = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as Event & { scale: number; clientX: number; clientY: number };
      if (!Number.isFinite(gesture.scale) || gesture.scale <= 0) return;
      const factor = gesture.scale / gestureScale;
      gestureScale = gesture.scale;
      const anchor = cursor(gesture);
      setCamera((previous) => zoomCamera(previous, size, anchor, factor));
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      gestureScale = 1;
    };
    // React wheel handlers are passive; a native listener prevents page scroll/browser zoom.
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('gesturestart', onGestureStart, { passive: false });
    canvas.addEventListener('gesturechange', onGestureChange, { passive: false });
    canvas.addEventListener('gestureend', onGestureEnd, { passive: false });
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('gesturestart', onGestureStart);
      canvas.removeEventListener('gesturechange', onGestureChange);
      canvas.removeEventListener('gestureend', onGestureEnd);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [isActive, size]);

  // --- Render 2D Canvas ---
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(size.width * dpr);
    canvas.height = Math.floor(size.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    const isDark = theme === 'dark';
    ctx.fillStyle = isDark ? '#0b1016' : '#f8fafc';
    ctx.fillRect(0, 0, size.width, size.height);

    // 1. Grid
    const minWorld = screenToWorld(0, size.height);
    const maxWorld = screenToWorld(size.width, 0);
    let step = gridStepMm;
    while (step * camera.zoom < 12) step *= 2;
    const majorStep = step * 5;

    ctx.lineWidth = 1;
    const startX = Math.floor(minWorld.x / step) * step;
    const startY = Math.floor(minWorld.y / step) * step;

    for (let x = startX; x <= maxWorld.x; x += step) {
      const sx = worldToScreen({ x, y: 0 }).x;
      const isMajor = Math.abs(Math.round(x / majorStep) * majorStep - x) < 1e-4;
      ctx.strokeStyle = isDark
        ? isMajor
          ? 'rgba(148,163,184,0.16)'
          : 'rgba(148,163,184,0.06)'
        : isMajor
          ? 'rgba(15,23,42,0.14)'
          : 'rgba(15,23,42,0.05)';
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, size.height);
      ctx.stroke();
    }
    for (let y = startY; y <= maxWorld.y; y += step) {
      const sy = worldToScreen({ x: 0, y }).y;
      const isMajor = Math.abs(Math.round(y / majorStep) * majorStep - y) < 1e-4;
      ctx.strokeStyle = isDark
        ? isMajor
          ? 'rgba(148,163,184,0.16)'
          : 'rgba(148,163,184,0.06)'
        : isMajor
          ? 'rgba(15,23,42,0.14)'
          : 'rgba(15,23,42,0.05)';
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(size.width, sy);
      ctx.stroke();
    }

    // Machine bounds outline
    if (machineBounds) {
      const bMin = worldToScreen({ x: machineBounds.minX, y: machineBounds.maxY });
      const bMax = worldToScreen({ x: machineBounds.maxX, y: machineBounds.minY });
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = isDark ? 'rgba(245,158,11,0.28)' : 'rgba(217,119,6,0.35)';
      ctx.strokeRect(bMin.x, bMin.y, bMax.x - bMin.x, bMax.y - bMin.y);
      ctx.restore();
    }

    // Origin axes
    const origin = worldToScreen({ x: 0, y: 0 });
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = 'rgba(239,68,68,0.55)';
    ctx.beginPath();
    ctx.moveTo(origin.x, origin.y);
    ctx.lineTo(size.width, origin.y);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(34,197,94,0.55)';
    ctx.beginPath();
    ctx.moveTo(origin.x, origin.y);
    ctx.lineTo(origin.x, 0);
    ctx.stroke();

    // Helper to draw a segment
    const drawSegment = (
      seg: IgmSegment,
      stroke: string,
      lineWidth: number,
      offset?: Point2D | null,
      dashed = false,
    ) => {
      const ox = offset?.x ?? 0;
      const oy = offset?.y ?? 0;
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      if (dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      if (seg.type === 'point') {
        const p = worldToScreen({ x: seg.start.x + ox, y: seg.start.y + oy });
        const arm = 8;
        const rPx = 4.5;
        ctx.moveTo(p.x - arm, p.y);
        ctx.lineTo(p.x + arm, p.y);
        ctx.moveTo(p.x, p.y - arm);
        ctx.lineTo(p.x, p.y + arm);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(p.x, p.y, rPx, 0, Math.PI * 2);
        ctx.stroke();
        if (seg.label || seg.diameter) {
          const text = seg.label ?? `Ø${seg.diameter}`;
          ctx.fillStyle = stroke;
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(text, p.x + arm + 3, p.y - 3);
        }
        ctx.restore();
        return;
      }
      if (seg.type === 'line') {
        const a = worldToScreen({ x: seg.start.x + ox, y: seg.start.y + oy });
        const b = worldToScreen({ x: seg.end.x + ox, y: seg.end.y + oy });
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      } else if (seg.type === 'bezier') {
        const a = worldToScreen({ x: seg.start.x + ox, y: seg.start.y + oy });
        const c1 = worldToScreen({ x: seg.cp1.x + ox, y: seg.cp1.y + oy });
        const c2 = worldToScreen({ x: seg.cp2.x + ox, y: seg.cp2.y + oy });
        const b = worldToScreen({ x: seg.end.x + ox, y: seg.end.y + oy });
        ctx.moveTo(a.x, a.y);
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, b.x, b.y);
      } else if (seg.type === 'spline') {
        const tol = Math.max(0.01, 0.5 / Math.max(camera.zoom, 0.1));
        const pts = sampleSpline(seg, tol);
        if (pts.length >= 2) {
          const p0 = worldToScreen({ x: pts[0]!.x + ox, y: pts[0]!.y + oy });
          ctx.moveTo(p0.x, p0.y);
          for (let k = 1; k < pts.length; k++) {
            const pk = worldToScreen({ x: pts[k]!.x + ox, y: pts[k]!.y + oy });
            ctx.lineTo(pk.x, pk.y);
          }
        }
      } else {
        const g = getArcGeometry(seg);
        const c = worldToScreen({ x: g.cu + ox, y: g.cv + oy });
        const rPx = g.radius * camera.zoom;
        // Screen Y is flipped, so canvas angle = -worldAngle and anticlockwise flips
        const startCanvas = -g.startAngle;
        const endCanvas = -(g.startAngle + g.sweep);
        const anticlockwise = !seg.clockwise;
        if (Math.abs(g.sweep) >= Math.PI * 2 - 1e-6) {
          ctx.arc(c.x, c.y, rPx, 0, Math.PI * 2);
        } else {
          ctx.arc(c.x, c.y, rPx, startCanvas, endCanvas, anticlockwise);
        }
      }
      ctx.stroke();
      ctx.restore();
    };

    // 1.5. Translucent evenodd pocket shading for active pocket CAM operations
    for (const { loops } of pocketOpLoops) {
      ctx.save();
      ctx.fillStyle = '#38bdf8';
      ctx.globalAlpha = isDark ? 0.16 : 0.14;
      ctx.beginPath();
      for (const loop of loops) {
        if (loop.length < 3) continue;
        const p0 = worldToScreen(loop[0]!);
        ctx.moveTo(p0.x, p0.y);
        for (let k = 1; k < loop.length; k++) {
          const pk = worldToScreen(loop[k]!);
          ctx.lineTo(pk.x, pk.y);
        }
        ctx.closePath();
      }
      ctx.fill('evenodd');
      ctx.restore();
    }

    // 2. Render all visible IGM segments
    const selectedSegs: IgmSegment[] = [];
    for (const layer of doc.layers) {
      if (!layer.visible) continue;
      const isRefLayer = layer.role === 'reference';
      const baseColor = isRefLayer
        ? isDark
          ? 'rgba(148,163,184,0.72)'
          : 'rgba(100,116,139,0.75)'
        : (layerColorMap.get(layer.id) ?? '#38bdf8');
      for (const seg of layer.segments) {
        const isSel = Boolean(seg.id && selectedIds.has(seg.id));
        const isHov = Boolean(seg.id && hoveredId === seg.id);
        const isHighlighted = Boolean(seg.id && highlightedIds?.has(seg.id));
        if (isSel) selectedSegs.push(seg);

        const isRapid = seg.kind === 'rapid';
        const color = isSel
          ? '#f59e0b'
          : isHov
            ? '#22d3ee'
            : isHighlighted
              ? '#38bdf8'
              : isRapid
                ? isDark
                  ? 'rgba(148,163,184,0.35)'
                  : 'rgba(100,116,139,0.4)'
                : baseColor;
        const width = isSel ? 2.5 : isHighlighted ? 2.6 : isHov ? 2.2 : isRapid ? 1 : isRefLayer ? 1.25 : 1.5;
        let renderSeg: IgmSegment = seg;
        if (dragHandlePreview && seg.id === dragHandlePreview.segmentId) {
          if (dragHandlePreview.kind === 'bezier' && seg.type === 'bezier') {
            const p = dragHandlePreview.point;
            renderSeg = {
              ...seg,
              ...(dragHandlePreview.bezierKey === 'start' ? { start: { ...seg.start, x: p.x, y: p.y } } : {}),
              ...(dragHandlePreview.bezierKey === 'cp1' ? { cp1: { ...seg.cp1, x: p.x, y: p.y } } : {}),
              ...(dragHandlePreview.bezierKey === 'cp2' ? { cp2: { ...seg.cp2, x: p.x, y: p.y } } : {}),
              ...(dragHandlePreview.bezierKey === 'end' ? { end: { ...seg.end, x: p.x, y: p.y } } : {}),
            };
          } else if (dragHandlePreview.kind === 'spline' && seg.type === 'spline') {
            const p = dragHandlePreview.point;
            const nextCtrl = seg.controlPoints.map((cp, idx) =>
              idx === dragHandlePreview.splineIndex ? { ...cp, x: p.x, y: p.y } : cp,
            );
            const first = nextCtrl[0]!;
            const last = nextCtrl[nextCtrl.length - 1]!;
            renderSeg = {
              ...seg,
              controlPoints: nextCtrl,
              start: { ...seg.start, x: first.x, y: first.y },
              end: seg.closed
                ? { ...seg.end, x: first.x, y: first.y }
                : { ...seg.end, x: last.x, y: last.y },
            };
          }
        }
        drawSegment(renderSeg, color, width, isSel ? dragDelta : null, isRapid || isRefLayer);
      }
    }

    // 2.5. Draggable control-point polygon & handles for a single selected Bezier / Spline (CAD mode only)
    if (!isCamMode && singleSelectedCurve && tool === 'select') {
      const ox = dragDelta?.x ?? 0;
      const oy = dragDelta?.y ?? 0;
      const applyPreview = (
        pt: Point2D,
        match: boolean,
      ): Point2D =>
        match && dragHandlePreview ? dragHandlePreview.point : { x: pt.x + ox, y: pt.y + oy };

      ctx.save();
      if (singleSelectedCurve.type === 'bezier') {
        const s = applyPreview(
          singleSelectedCurve.start,
          dragHandlePreview?.kind === 'bezier' &&
            dragHandlePreview.segmentId === singleSelectedCurve.id &&
            dragHandlePreview.bezierKey === 'start',
        );
        const c1 = applyPreview(
          singleSelectedCurve.cp1,
          dragHandlePreview?.kind === 'bezier' &&
            dragHandlePreview.segmentId === singleSelectedCurve.id &&
            dragHandlePreview.bezierKey === 'cp1',
        );
        const c2 = applyPreview(
          singleSelectedCurve.cp2,
          dragHandlePreview?.kind === 'bezier' &&
            dragHandlePreview.segmentId === singleSelectedCurve.id &&
            dragHandlePreview.bezierKey === 'cp2',
        );
        const e = applyPreview(
          singleSelectedCurve.end,
          dragHandlePreview?.kind === 'bezier' &&
            dragHandlePreview.segmentId === singleSelectedCurve.id &&
            dragHandlePreview.bezierKey === 'end',
        );
        const ss = worldToScreen(s);
        const sc1 = worldToScreen(c1);
        const sc2 = worldToScreen(c2);
        const se = worldToScreen(e);

        // Tangent arms
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.75)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(ss.x, ss.y);
        ctx.lineTo(sc1.x, sc1.y);
        ctx.moveTo(se.x, se.y);
        ctx.lineTo(sc2.x, sc2.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Control handles (cyan circles) & endpoint handles (amber squares)
        for (const h of [sc1, sc2]) {
          ctx.fillStyle = '#0f172a';
          ctx.strokeStyle = '#22d3ee';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(h.x, h.y, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        for (const ep of [ss, se]) {
          ctx.fillStyle = '#fbbf24';
          ctx.strokeStyle = '#0f172a';
          ctx.lineWidth = 1.5;
          ctx.fillRect(ep.x - 4.5, ep.y - 4.5, 9, 9);
          ctx.strokeRect(ep.x - 4.5, ep.y - 4.5, 9, 9);
        }
      } else {
        const pts = singleSelectedCurve.controlPoints.map((cp, idx) =>
          worldToScreen(
            applyPreview(
              cp,
              dragHandlePreview?.kind === 'spline' &&
                dragHandlePreview.segmentId === singleSelectedCurve.id &&
                dragHandlePreview.splineIndex === idx,
            ),
          ),
        );
        if (pts.length >= 2) {
          ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
          ctx.lineWidth = 1.25;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(pts[0]!.x, pts[0]!.y);
          for (let k = 1; k < pts.length; k++) {
            ctx.lineTo(pts[k]!.x, pts[k]!.y);
          }
          if (singleSelectedCurve.closed) ctx.closePath();
          ctx.stroke();
          ctx.setLineDash([]);
        }
        pts.forEach((p, idx) => {
          const isEnd = idx === 0 || idx === pts.length - 1;
          ctx.fillStyle = isEnd ? '#fbbf24' : '#0f172a';
          ctx.strokeStyle = isEnd ? '#0f172a' : '#22d3ee';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        });
      }
      ctx.restore();
    }

    // 3. Endpoint handles & dimension labels on selected segments
    if (showDimensions && selectedSegs.length > 0 && selectedSegs.length <= 12) {
      for (const seg of selectedSegs) {
        const m = getSegmentMetrics(seg);
        const ox = dragDelta?.x ?? 0;
        const oy = dragDelta?.y ?? 0;
        const sPt = worldToScreen({ x: seg.start.x + ox, y: seg.start.y + oy });
        const ePt = worldToScreen({ x: seg.end.x + ox, y: seg.end.y + oy });

        // Omit start/end square on full circles (center handle is the natural move grip)
        if (!(m.type === 'arc' && m.isFullCircle)) {
          ctx.fillStyle = '#fbbf24';
          ctx.fillRect(sPt.x - 3, sPt.y - 3, 6, 6);
          ctx.fillRect(ePt.x - 3, ePt.y - 3, 6, 6);
        }

        if (m.type === 'line') {
          const mid = worldToScreen({ x: m.midpoint.x + ox, y: m.midpoint.y + oy });
          drawBadge(
            ctx,
            `${m.length2d.toFixed(2)} mm`,
            mid.x,
            mid.y - 12,
            isDark ? 'rgba(15,23,42,0.9)' : 'rgba(255,255,255,0.92)',
            isDark ? '#fbbf24' : '#b45309',
          );
        } else if (m.type === 'arc') {
          const cPt = worldToScreen({ x: m.center.x + ox, y: m.center.y + oy });
          ctx.save();
          ctx.fillStyle = isDark ? 'rgba(15,23,42,0.85)' : 'rgba(255,255,255,0.9)';
          ctx.strokeStyle = '#fbbf24';
          ctx.lineWidth = 1.75;
          ctx.beginPath();
          ctx.arc(cPt.x, cPt.y, 5.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(cPt.x - 3.5, cPt.y);
          ctx.lineTo(cPt.x + 3.5, cPt.y);
          ctx.moveTo(cPt.x, cPt.y - 3.5);
          ctx.lineTo(cPt.x, cPt.y + 3.5);
          ctx.stroke();
          ctx.restore();

          const label = m.isFullCircle
            ? `Ø${m.diameter.toFixed(2)} (R${m.radius.toFixed(2)})`
            : `R${m.radius.toFixed(2)} · L${m.arcLength.toFixed(1)}`;
          drawBadge(
            ctx,
            label,
            cPt.x,
            cPt.y - 14,
            isDark ? 'rgba(15,23,42,0.9)' : 'rgba(255,255,255,0.92)',
            isDark ? '#fbbf24' : '#b45309',
          );
        } else if (m.type === 'point') {
          const ptScreen = worldToScreen({ x: m.position.x + ox, y: m.position.y + oy });
          const label = `Pt (${m.position.x.toFixed(2)}, ${m.position.y.toFixed(2)})`;
          drawBadge(
            ctx,
            label,
            ptScreen.x,
            ptScreen.y - 14,
            isDark ? 'rgba(15,23,42,0.9)' : 'rgba(255,255,255,0.92)',
            isDark ? '#fbbf24' : '#b45309',
          );
        } else {
          const mid = worldToScreen({ x: m.midpoint.x + ox, y: m.midpoint.y + oy });
          const label =
            m.type === 'bezier'
              ? `Bézier · L${m.length.toFixed(1)} mm`
              : `Spline (${m.controlPointCount} pts) · L${m.length.toFixed(1)} mm`;
          drawBadge(
            ctx,
            label,
            mid.x,
            mid.y - 12,
            isDark ? 'rgba(15,23,42,0.9)' : 'rgba(255,255,255,0.92)',
            isDark ? '#fbbf24' : '#b45309',
          );
        }
      }
    }

    // 4. Draft preview while drawing
    if (!isCamMode && interactiveAction && actionAnchor) {
      const aSc = worldToScreen(actionAnchor);
      const bSc = worldToScreen(activeSnap.point);
      const isMirror = interactiveAction.kind === 'mirror-line';
      ctx.save();
      ctx.strokeStyle = isMirror ? '#22d3ee' : '#fbbf24';
      ctx.lineWidth = 1.75;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(aSc.x, aSc.y);
      ctx.lineTo(bSc.x, bSc.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = isMirror ? '#22d3ee' : '#fbbf24';
      ctx.beginPath();
      ctx.arc(aSc.x, aSc.y, 4, 0, Math.PI * 2);
      ctx.fill();
      const midX = (aSc.x + bSc.x) / 2;
      const midY = (aSc.y + bSc.y) / 2;
      const dx = activeSnap.point.x - actionAnchor.x;
      const dy = activeSnap.point.y - actionAnchor.y;
      drawBadge(
        ctx,
        isMirror
          ? `Mirror axis (${Math.hypot(dx, dy).toFixed(1)} mm)`
          : `ΔX ${dx.toFixed(2)}, ΔY ${dy.toFixed(2)}`,
        midX,
        midY - 12,
        '#0f172a',
        isMirror ? '#22d3ee' : '#fbbf24',
      );
      ctx.restore();
    }
    if (draftPoints.length > 0) {
      const previewEnd =
        typedLength && Number(typedLength) > 0
          ? pointAtDistance(draftPoints[draftPoints.length - 1]!, activeSnap.point, Number(typedLength))
          : activeSnap.point;

      if (tool === 'line' || tool === 'polyline' || tool === 'measure') {
        const a = draftPoints[0]!;
        const sA = worldToScreen(a);
        const sB = worldToScreen(previewEnd);
        ctx.save();
        ctx.strokeStyle = tool === 'measure' ? '#22d3ee' : '#f59e0b';
        ctx.lineWidth = 1.75;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sA.x, sA.y);
        ctx.lineTo(sB.x, sB.y);
        ctx.stroke();
        ctx.restore();

        const dx = previewEnd.x - a.x;
        const dy = previewEnd.y - a.y;
        const len = Math.hypot(dx, dy);
        const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
        const mid = { x: (sA.x + sB.x) / 2, y: (sA.y + sB.y) / 2 };
        drawBadge(
          ctx,
          typedLength ? `L=${typedLength} mm (Enter)` : `L ${len.toFixed(2)} mm · ${ang.toFixed(1)}°`,
          mid.x,
          mid.y - 14,
          '#0f172a',
          '#38bdf8',
        );
      } else if (tool === 'circle') {
        const c = draftPoints[0]!;
        const r =
          typedLength && Number(typedLength) > 0
            ? Number(typedLength)
            : Math.hypot(activeSnap.point.x - c.x, activeSnap.point.y - c.y);
        if (r > 0.01) {
          const sc = worldToScreen(c);
          ctx.save();
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 1.75;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(sc.x, sc.y, r * camera.zoom, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
          drawBadge(
            ctx,
            typedLength ? `R=${typedLength} mm (Enter)` : `R ${r.toFixed(2)} · Ø${(r * 2).toFixed(2)}`,
            sc.x,
            sc.y - 14,
            '#0f172a',
            '#38bdf8',
          );
        }
      } else if (tool === 'rect') {
        const p1 = draftPoints[0]!;
        const p2 = activeSnap.point;
        const s1 = worldToScreen(p1);
        const s2 = worldToScreen(p2);
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.75;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(
          Math.min(s1.x, s2.x),
          Math.min(s1.y, s2.y),
          Math.abs(s2.x - s1.x),
          Math.abs(s2.y - s1.y),
        );
        ctx.restore();
        drawBadge(
          ctx,
          `${Math.abs(p2.x - p1.x).toFixed(2)} × ${Math.abs(p2.y - p1.y).toFixed(2)} mm`,
          (s1.x + s2.x) / 2,
          Math.min(s1.y, s2.y) - 14,
          '#0f172a',
          '#38bdf8',
        );
      } else if (tool === 'polygon') {
        const c = draftPoints[0]!;
        const p2 = activeSnap.point;
        const r = Math.hypot(p2.x - c.x, p2.y - c.y);
        if (r > 1e-4) {
          const n = Math.max(3, Math.round(polygonSides));
          const baseRad = Math.atan2(p2.y - c.y, p2.x - c.x);
          const step = (Math.PI * 2) / n;
          ctx.save();
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 1.75;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          for (let i = 0; i <= n; i++) {
            const a = baseRad + i * step;
            const sp = worldToScreen({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) });
            if (i === 0) ctx.moveTo(sp.x, sp.y);
            else ctx.lineTo(sp.x, sp.y);
          }
          ctx.stroke();
          ctx.restore();
          const sc = worldToScreen(c);
          const af = 2 * r * Math.cos(Math.PI / n);
          drawBadge(
            ctx,
            `${n}-gon · R ${r.toFixed(2)} · AF ${af.toFixed(2)} mm`,
            sc.x,
            sc.y - 14,
            '#0f172a',
            '#38bdf8',
          );
        }
      } else if (tool === 'slot') {
        const a = draftPoints[0]!;
        const b = activeSnap.point;
        const r = Math.max(0.05, slotWidth / 2);
        const c2c = Math.hypot(b.x - a.x, b.y - a.y);
        const angle = c2c > 1e-4 ? Math.atan2(b.y - a.y, b.x - a.x) : 0;
        const nx = -Math.sin(angle);
        const ny = Math.cos(angle);
        const p1 = worldToScreen({ x: a.x - nx * r, y: a.y - ny * r });
        const p2 = worldToScreen({ x: b.x - nx * r, y: b.y - ny * r });
        const p4 = worldToScreen({ x: a.x + nx * r, y: a.y + ny * r });
        const sa = worldToScreen(a);
        const sb = worldToScreen(b);
        const rPx = r * camera.zoom;
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.75;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        // Canvas Y is flipped relative to world Y, so world CCW is screen CW (anticlockwise=true for screen)
        ctx.arc(sb.x, sb.y, rPx, -(angle - Math.PI / 2), -(angle + Math.PI / 2), true);
        ctx.lineTo(p4.x, p4.y);
        ctx.arc(sa.x, sa.y, rPx, -(angle + Math.PI / 2), -(angle - Math.PI / 2), true);
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
        const mid = worldToScreen({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        drawBadge(
          ctx,
          `Slot ${(c2c + slotWidth).toFixed(2)} × ${slotWidth.toFixed(2)} mm`,
          mid.x,
          mid.y - rPx - 14,
          '#0f172a',
          '#38bdf8',
        );
      } else if (tool === 'arc') {
        if (draftPoints.length === 1) {
          const s1 = worldToScreen(draftPoints[0]!);
          const s2 = worldToScreen(activeSnap.point);
          ctx.save();
          ctx.strokeStyle = '#f59e0b';
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(s1.x, s1.y);
          ctx.lineTo(s2.x, s2.y);
          ctx.stroke();
          ctx.restore();
        } else if (draftPoints.length === 2) {
          const previewArc = createArcFrom3Points(
            draftPoints[0]!,
            draftPoints[1]!,
            activeSnap.point,
            activeLayerId,
          );
          drawSegment(previewArc, '#f59e0b', 1.75, null, true);
          const m = getSegmentMetrics(previewArc);
          if (m.type === 'arc') {
            const sc = worldToScreen(m.midpoint);
            drawBadge(ctx, `R ${m.radius.toFixed(2)} mm`, sc.x, sc.y - 14, '#0f172a', '#38bdf8');
          }
        }
      } else if (tool === 'bezier') {
        const previewPts = [...draftPoints, activeSnap.point];
        const screenPts = previewPts.map(worldToScreen);
        ctx.save();
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.7)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(screenPts[0]!.x, screenPts[0]!.y);
        for (let k = 1; k < screenPts.length; k++) {
          ctx.lineTo(screenPts[k]!.x, screenPts[k]!.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        for (const sp of screenPts) {
          ctx.fillStyle = '#22d3ee';
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        if (draftPoints.length === 2) {
          const preview = createBezierSegment(
            draftPoints[0]!,
            draftPoints[1]!,
            activeSnap.point,
            activeSnap.point,
            activeLayerId,
          );
          drawSegment(preview, '#f59e0b', 1.75, null, true);
        } else if (draftPoints.length === 3) {
          const preview = createBezierSegment(
            draftPoints[0]!,
            draftPoints[1]!,
            draftPoints[2]!,
            activeSnap.point,
            activeLayerId,
          );
          drawSegment(preview, '#f59e0b', 1.75, null, true);
        }
        const tip = screenPts[screenPts.length - 1]!;
        const stepLabels = ['CP1 (2/4)', 'CP2 (3/4)', 'End (4/4)'];
        drawBadge(
          ctx,
          `Bézier: click ${stepLabels[draftPoints.length - 1] ?? 'point'}`,
          tip.x,
          tip.y - 16,
          '#0f172a',
          '#38bdf8',
        );
      } else if (tool === 'spline') {
        const previewPts = [...draftPoints, activeSnap.point];
        const screenPts = previewPts.map(worldToScreen);
        ctx.save();
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.6)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(screenPts[0]!.x, screenPts[0]!.y);
        for (let k = 1; k < screenPts.length; k++) {
          ctx.lineTo(screenPts[k]!.x, screenPts[k]!.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        for (const sp of screenPts) {
          ctx.fillStyle = '#22d3ee';
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        if (previewPts.length >= 2) {
          const preview = createSplineSegment(previewPts, activeLayerId, 3, false);
          drawSegment(preview, '#f59e0b', 1.75, null, true);
        }
        const tip = screenPts[screenPts.length - 1]!;
        drawBadge(
          ctx,
          `Spline (${previewPts.length} pts · Enter/DblClick)`,
          tip.x,
          tip.y - 16,
          '#0f172a',
          '#38bdf8',
        );
      }
    }

    // 4b. Ghost preview for active parametric tool (Pocket / Generator)
    if (ghostPreview) {
      const { doc: gDoc, offset, marker } = ghostPreview;
      for (const layer of gDoc.layers) {
        if (!layer.visible) continue;
        for (const seg of layer.segments) {
          if (seg.kind === 'rapid') continue;
          drawSegment(seg, 'rgba(251, 191, 36, 0.85)', 1.6, offset, true);
        }
      }
      if (marker) {
        const ms = worldToScreen(marker);
        ctx.save();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(ms.x - 7, ms.y);
        ctx.lineTo(ms.x + 7, ms.y);
        ctx.moveTo(ms.x, ms.y - 7);
        ctx.lineTo(ms.x, ms.y + 7);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 5. Committed measurement overlay
    if (measurePts) {
      const [a, b] = measurePts;
      const sA = worldToScreen(a);
      const sB = worldToScreen(b);
      ctx.save();
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(sA.x, sA.y);
      ctx.lineTo(sB.x, sB.y);
      ctx.stroke();
      ctx.restore();

      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
      drawBadge(
        ctx,
        `L ${len.toFixed(2)} mm (ΔX ${dx.toFixed(2)}, ΔY ${dy.toFixed(2)}, ${ang.toFixed(1)}°)`,
        (sA.x + sB.x) / 2,
        (sA.y + sB.y) / 2 - 14,
        '#083344',
        '#67e8f9',
      );
    }

    // 6. Marquee box (Left->Right: blue solid Window; Right->Left: green dashed Crossing)
    if (marqueeBox) {
      const s1 = worldToScreen(marqueeBox.start);
      const s2 = worldToScreen(marqueeBox.current);
      const x = Math.min(s1.x, s2.x);
      const y = Math.min(s1.y, s2.y);
      const w = Math.abs(s2.x - s1.x);
      const h = Math.abs(s2.y - s1.y);
      const isCrossing = marqueeBox.current.x < marqueeBox.start.x;
      ctx.save();
      ctx.fillStyle = isCrossing ? 'rgba(52,211,153,0.14)' : 'rgba(56,189,248,0.14)';
      ctx.strokeStyle = isCrossing ? '#34d399' : '#38bdf8';
      ctx.lineWidth = 1.25;
      if (isCrossing) ctx.setLineDash([5, 4]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }

    // 2.55. CAM Execution Order badges (1, 2, 3...) & dashed rapid transfer lines (CAM mode)
    if (isCamMode && camOrderOverlay) {
      ctx.save();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      for (const tr of camOrderOverlay.transfers) {
        const a = worldToScreen({ x: tr.fromX, y: tr.fromY });
        const b = worldToScreen({ x: tr.toX, y: tr.toY });
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const m of camOrderOverlay.markers) {
        const sc = worldToScreen({ x: m.x, y: m.y });
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = '#0f172a';
        ctx.fill();
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = '#f59e0b';
        ctx.stroke();
        ctx.fillStyle = '#fde68a';
        ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(m.index), sc.x, sc.y + 0.5);
      }
      ctx.restore();
    }

    // 2.6. CAM Contour Lead-In / Lead-Out & Tool-Diameter live overlay (CAM mode)
    if (isCamMode && camLeadPreviews && camLeadPreviews.length > 0) {
      const drawArrowHead = (tip: Point2D, dir: Point2D, color: string) => {
        const len = Math.hypot(dir.x, dir.y);
        if (len < 1e-6) return;
        const ux = dir.x / len;
        const uy = dir.y / len;
        // Convert direction to screen space (Y is inverted!)
        const sx = ux;
        const sy = -uy;
        const tipSc = worldToScreen(tip);
        const sizePx = 7;
        ctx.save();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(tipSc.x, tipSc.y);
        ctx.lineTo(tipSc.x - sx * sizePx - sy * (sizePx * 0.5), tipSc.y - sy * sizePx + sx * (sizePx * 0.5));
        ctx.lineTo(tipSc.x - sx * sizePx + sy * (sizePx * 0.5), tipSc.y - sy * sizePx - sx * (sizePx * 0.5));
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      };

      for (const prev of camLeadPreviews) {
        const toolRpx = Math.max(3, (prev.toolDiameterMm / 2) * camera.zoom);
        const preSc = worldToScreen(prev.prePoint);
        const startSc = worldToScreen(prev.startPoint);

        // Tool-diameter circle at P_pre (approach / plunge point)
        ctx.save();
        ctx.fillStyle = 'rgba(52, 211, 153, 0.14)';
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.75)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.arc(preSc.x, preSc.y, toolRpx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();

        // Lead-in segments (emerald)
        for (const seg of prev.leadInSegments) {
          drawSegment(seg, '#34d399', 2.2, null, prev.entryPlane === 'above-part');
        }
        // Lead-out segments (rose)
        for (const seg of prev.leadOutSegments) {
          drawSegment(seg, '#fb7185', 2, null, (prev.exitPlane ?? prev.entryPlane) === 'above-part');
        }
        if (prev.leadOutSegments.length) {
          const exit = worldToScreen(prev.exitPoint);
          ctx.save();
          ctx.strokeStyle = '#fb7185';
          ctx.lineWidth = 2;
          ctx.strokeRect(exit.x - 6, exit.y - 6, 12, 12);
          ctx.restore();
        }

        // Start point marker & cut direction arrow
        ctx.save();
        ctx.fillStyle = '#fbbf24';
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(startSc.x, startSc.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();

        // Direction arrow slightly ahead of startPoint along startTangent
        const arrowDist = Math.max(2, 16 / camera.zoom);
        drawArrowHead(
          {
            x: prev.startPoint.x + prev.startTangent.x * arrowDist,
            y: prev.startPoint.y + prev.startTangent.y * arrowDist,
          },
          prev.startTangent,
          '#fbbf24',
        );

        // Pre-point dot
        ctx.save();
        ctx.fillStyle = '#34d399';
        ctx.beginPath();
        ctx.arc(preSc.x, preSc.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 7. Snap marker (hidden in CAM select mode where snapping is unused)
    if (activeSnap.kind !== 'none' && tool !== 'pan' && !(isCamMode && tool === 'select')) {
      const sp = worldToScreen(activeSnap.point);
      ctx.save();
      ctx.strokeStyle = activeSnap.kind === 'grid' ? '#94a3b8' : '#22d3ee';
      ctx.lineWidth = 1.5;
      if (activeSnap.kind === 'endpoint') {
        ctx.strokeRect(sp.x - 5, sp.y - 5, 10, 10);
      } else if (activeSnap.kind === 'intersection') {
        ctx.beginPath();
        ctx.moveTo(sp.x - 5, sp.y - 5);
        ctx.lineTo(sp.x + 5, sp.y + 5);
        ctx.moveTo(sp.x + 5, sp.y - 5);
        ctx.lineTo(sp.x - 5, sp.y + 5);
        ctx.stroke();
      } else if (activeSnap.kind === 'center') {
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
        ctx.stroke();
      } else if (activeSnap.kind === 'midpoint') {
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y - 6);
        ctx.lineTo(sp.x + 5, sp.y + 4);
        ctx.lineTo(sp.x - 5, sp.y + 4);
        ctx.closePath();
        ctx.stroke();
      } else {
        ctx.fillStyle = '#94a3b8';
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.restore();
  }, [
    doc,
    size,
    camera,
    theme,
    gridStepMm,
    machineBounds,
    layerColorMap,
    pocketOpLoops,
    highlightedIds,
    camLeadPreviews,
    camOrderOverlay,
    selectedIds,
    hoveredId,
    dragDelta,
    dragHandlePreview,
    singleSelectedCurve,
    ghostPreview,
    showDimensions,
    draftPoints,
    activeSnap,
    tool,
    polygonSides,
    slotWidth,
    typedLength,
    activeLayerId,
    measurePts,
    marqueeBox,
    screenToWorld,
    worldToScreen,
  ]);

  const activeGeneratorName =
    activeParametricTool?.kind === 'generator'
      ? (generators.find((g) => g.id === activeParametricTool.generatorId)?.name ?? 'Generator')
      : null;

  const toolHint =
    isCamMode && camPickMode === 'start'
      ? 'Click on the contour to set Start Point · Esc to cancel'
      : isCamMode && camPickMode === 'exit'
        ? 'Click in XY to set Exit Point at cutting depth · Esc to cancel'
      : isCamMode && camPickMode === 'approach'
        ? 'Click anywhere in XY to set Approach Point (P_pre) · Esc to cancel'
        : activeParametricTool
    ? `Click on canvas to set ${activeGeneratorName} insert point (with snap) · Configure & Insert in sidebar · Esc to exit`
    : tool === 'line'
      ? 'Click start → end (type length + Enter, Shift = ortho)'
      : tool === 'polyline'
        ? 'Click points continuously (type length + Enter, Esc to finish)'
        : tool === 'arc'
          ? 'Click 3 points: Start → Mid → End'
          : tool === 'circle'
            ? 'Click center → radius (or type radius + Enter)'
            : tool === 'rect'
              ? 'Click opposite corners'
              : tool === 'polygon'
                ? `Click center → vertex (${polygonSides} sides)`
                : tool === 'slot'
                  ? `Click end center A → end center B (Width ${slotWidth} mm)`
                  : tool === 'measure'
                ? 'Click point A → point B to measure'
                : tool === 'pan'
                  ? 'Drag to pan; scroll or pinch to zoom'
                  : 'Click to select · Double-click for closed contour · Drag to move · Del to delete';

  const renderToolButton = (t: (typeof TOOLS)[number]) => {
    const Icon = t.icon;
    const active = !activeParametricTool && tool === t.id;
    return (
      <button
        key={t.id}
        type="button"
        title={`${t.label} (${t.shortcut})`}
        onClick={() => {
          setOpenMenu(null);
          setDraftPoints([]);
          setCornerFirstSegId(null);
          setTypedLength('');
          onSelectParametricTool?.(null);
          setTool(t.id);
        }}
        className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] font-semibold transition ${
          active
            ? 'bg-[var(--accent-primary)] text-slate-950'
            : 'bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
        }`}
      >
        <Icon className="h-3.5 w-3.5" />
        <span className="hidden xl:inline">{t.label}</span>
      </button>
    );
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-app)]">
      {/* Top 2D CAD Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs">
        <div ref={toolbarMenuRef} className="flex flex-wrap items-center gap-1">
          {(isCamMode ? DRAW_TOOLS.filter((t) => t.id === 'select') : DRAW_TOOLS).map(
            renderToolButton,
          )}

          {!isCamMode && tool === 'polygon' && (
            <label className="ml-1 flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[11px] text-cyan-200">
              <span>Sides</span>
              <NumberInput
                step={1}
                min={3}
                max={64}
                integer
                value={polygonSides}
                onChange={setPolygonSides}
                className="w-12 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0 text-right font-mono-tabular text-[11px] text-[var(--text-primary)]"
              />
            </label>
          )}

          {!isCamMode && tool === 'slot' && (
            <label className="ml-1 flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[11px] text-cyan-200">
              <span>W</span>
              <NumberInput
                step="any"
                min={0.1}
                value={slotWidth}
                onChange={setSlotWidth}
                className="w-12 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0 text-right font-mono-tabular text-[11px] text-[var(--text-primary)]"
              />
              <span className="text-[10px] text-[var(--text-muted)]">mm</span>
            </label>
          )}

          {!isCamMode && (tool === 'fillet' || tool === 'chamfer') && (
            <label className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
              <span>{tool === 'fillet' ? 'R' : 'CHF'}</span>
              <NumberInput
                min={0.1}
                step={0.5}
                value={tool === 'fillet' ? filletRadius : chamferSize}
                onChange={(v) => {
                  if (tool === 'fillet') setFilletRadius(v);
                  else setChamferSize(v);
                }}
                className="w-14 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[11px] text-[var(--text-primary)]"
              />
              <span className="text-[10px] text-[var(--text-muted)]">
                mm · {cornerFirstSegId ? 'click 2nd seg' : 'click 1st seg'}
              </span>
            </label>
          )}

          {/* Dynamic Plugin Generators dropdown tool */}
          {!isCamMode && onSelectParametricTool && generators.length > 0 && (
            <div className="relative">
              <button
                type="button"
                title="Plugin Generators"
                onClick={() => setOpenMenu((m) => (m === 'generators' ? null : 'generators'))}
                className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] font-semibold transition ${
                  activeParametricTool?.kind === 'generator'
                    ? 'bg-[var(--accent-primary)] text-slate-950'
                    : 'bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span className="hidden xl:inline">{activeGeneratorName ?? 'Plugins'}</span>
                <ChevronDown className="h-3 w-3 opacity-75" />
              </button>
              {openMenu === 'generators' && (
                <div className="absolute left-0 top-full z-30 mt-1 max-h-80 w-56 overflow-y-auto rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] p-1 shadow-lg">
                  {groupedGenerators.map(([category, items]) => (
                    <div key={category} className="mb-1 last:mb-0">
                      <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                        {category}
                      </div>
                      {items.map((gen) => {
                        const isItemActive =
                          activeParametricTool?.kind === 'generator' &&
                          activeParametricTool.generatorId === gen.id;
                        return (
                          <button
                            key={gen.id}
                            type="button"
                            onClick={() => {
                              setDraftPoints([]);
                              setTypedLength('');
                              onSelectParametricTool({ kind: 'generator', generatorId: gen.id });
                              setOpenMenu(null);
                            }}
                            className={`flex w-full flex-col rounded px-2 py-1.5 text-left transition ${
                              isItemActive
                                ? 'bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                                : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span className="text-[11px] font-semibold">{gen.name}</span>
                            {gen.description && (
                              <span className="line-clamp-1 text-[10px] text-[var(--text-muted)]">
                                {gen.description}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                  {onOpenExternalPlugins && (
                    <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenExternalPlugins();
                        }}
                        className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-[11px] font-semibold text-[var(--accent-cyan)] hover:bg-[var(--bg-hover)]"
                      >
                        <span>Manage External Plugins…</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <span className="mx-0.5 h-4 w-px bg-[var(--border-default)]" />

          {NAV_TOOLS.map(renderToolButton)}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!isCamMode && (
            <>
              <button
                type="button"
                disabled={!canUndo}
                onClick={onUndo}
                title="Undo (Ctrl/Cmd+Z)"
                className="btn-workshop !min-h-6 !px-1.5 !text-[11px] disabled:opacity-40"
              >
                <Undo2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={onRedo}
                title="Redo (Ctrl/Cmd+Shift+Z)"
                className="btn-workshop !min-h-6 !px-1.5 !text-[11px] disabled:opacity-40"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={onDeleteSelection}
                title="Delete selected (Del)"
                className="btn-workshop !min-h-6 !px-1.5 !text-[11px] text-red-400 disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => setSnapEnabled((s) => !s)}
                title="Toggle Object & Grid Snap"
                className={`btn-workshop !min-h-6 !px-2 !text-[11px] ${
                  snapEnabled ? '!border-cyan-400/50 !bg-cyan-500/15 !text-cyan-300' : ''
                }`}
              >
                <Crosshair className="h-3.5 w-3.5" />
                Snap
              </button>

              <label className="flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                <Grid3x3 className="h-3 w-3" />
                <select
                  aria-label="Grid size"
                  value={gridStepMm}
                  onChange={(e) => setGridStepMm(Number(e.target.value))}
                  className="bg-transparent font-mono-tabular text-[11px] text-[var(--text-primary)] focus:outline-none"
                >
                  <option value={1}>1 mm</option>
                  <option value={2}>2 mm</option>
                  <option value={5}>5 mm</option>
                  <option value={10}>10 mm</option>
                  <option value={25}>25 mm</option>
                </select>
              </label>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowDimensions((d) => !d)}
            title="Show lengths on selected geometry"
            className={`btn-workshop !min-h-6 !px-2 !text-[11px] ${
              showDimensions ? '!border-amber-400/50 !bg-amber-500/15 !text-amber-300' : ''
            }`}
          >
            Dims
          </button>

          <button
            type="button"
            onClick={fitView}
            title="Fit model to view"
            className="btn-workshop !min-h-6 !px-2 !text-[11px]"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            Fit
          </button>
        </div>
      </div>

      {/* Canvas area */}
      <div ref={containerRef} className="relative min-h-0 flex-1 overflow-hidden">
        {!isCamMode && interactiveAction && (
          <div className="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-full border border-cyan-500/50 bg-slate-900/90 px-3 py-1 text-[11px] font-medium text-cyan-200 shadow-md">
            {interactiveAction.kind === 'move-2pt'
              ? actionAnchor
                ? 'Move (2-Pt): Click destination point (Esc to cancel)'
                : 'Move (2-Pt): Click base point (Esc to cancel)'
              : actionAnchor
                ? 'Mirror Line: Click 2nd axis point (Esc to cancel)'
                : 'Mirror Line: Click 1st axis point (Esc to cancel)'}
          </div>
        )}
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleDoubleClick}
          aria-label="2D CAD canvas"
          title="Middle/right-button drag to pan; scroll or pinch to zoom"
          onContextMenu={(event) => event.preventDefault()}
          className={`h-full w-full block ${
            interactiveAction || activeParametricTool || (isCamMode && camPickMode !== 'none')
              ? 'cursor-crosshair'
              : tool === 'pan'
                ? 'cursor-grab active:cursor-grabbing'
                : tool === 'select'
                  ? 'cursor-default'
                  : 'cursor-crosshair'
          }`}
        />
      </div>

      {/* Bottom status bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
        <div className="flex items-center gap-3">
          <span>
            X: <strong className="text-[var(--text-primary)]">{activeSnap.point.x.toFixed(2)}</strong>
          </span>
          <span>
            Y: <strong className="text-[var(--text-primary)]">{activeSnap.point.y.toFixed(2)}</strong>
          </span>
          {activeSnap.kind !== 'none' && (
            <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] uppercase text-cyan-300">
              snap: {activeSnap.kind}
            </span>
          )}
          {selectedIds.size > 0 && (
            <span className="text-amber-300">{selectedIds.size} selected</span>
          )}
        </div>
        <span className="truncate font-sans text-[11px] text-[var(--text-muted)]">
          {toolHint}
        </span>
      </div>
    </div>
  );
};
