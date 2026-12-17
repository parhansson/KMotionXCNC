import {
  AmbientLight,
  Box3,
  BoxGeometry,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Float32BufferAttribute,
  FrontSide,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  Sphere,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Uint32BufferAttribute,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { IgmStock, IgmTool, MoveKind, SourceRef } from '@kmxcnc/igm';
import {
  sourceRefEquals,
  type CameraPreset,
  type MachineBounds,
  type MeshGeometryData,
  type RenderLayerBuffer,
  type RenderSceneData,
  type ToolpathRenderer,
  type Vec3,
  type ViewerCoordinateSystem,
  type ViewerDatumInfo,
  type ViewerTheme,
} from './types';

interface ThemePalette {
  background: number;
  gridPrimary: number;
  gridSecondary: number;
  bounds: number;
  rapid: number;
  cut: number;
  geometry: number;
  highlight: number;
  executed: number;
  tool: number;
  toolShank: number;
  toolCrosshair: number;
  stockSolid: number;
  stockTranslucent: number;
  stockWire: number;
}

const THEME_PALETTES: Record<ViewerTheme, ThemePalette> = {
  dark: {
    background: 0x0f172a,
    gridPrimary: 0x334155,
    gridSecondary: 0x1e293b,
    bounds: 0x475569,
    rapid: 0xf59e0b,
    cut: 0x22d3ee,
    geometry: 0xa78bfa,
    highlight: 0xf43f5e,
    executed: 0x10b981,
    tool: 0x10b981,
    toolShank: 0xcbd5e1,
    toolCrosshair: 0x34d399,
    stockSolid: 0x94a3b8,
    stockTranslucent: 0x38bdf8,
    stockWire: 0x64748b,
  },
  light: {
    background: 0xf8fafc,
    gridPrimary: 0x94a3b8,
    gridSecondary: 0xe2e8f0,
    bounds: 0x64748b,
    rapid: 0xd97706,
    cut: 0x0284c7,
    geometry: 0x7c3aed,
    highlight: 0xe11d48,
    executed: 0x059669,
    tool: 0x059669,
    toolShank: 0x64748b,
    toolCrosshair: 0x10b981,
    stockSolid: 0x64748b,
    stockTranslucent: 0x0284c7,
    stockWire: 0x475569,
  },
};

const CLICK_DRAG_THRESHOLD_PX = 5;

export interface ThreeRendererBackend {
  readonly domElement: HTMLCanvasElement;
  setPixelRatio(ratio: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: Scene, camera: PerspectiveCamera): void;
  dispose(): void;
  /** Optional async initialization (required by Three.js WebGPURenderer before first render). */
  init?: () => Promise<unknown>;
}

export interface ThreeToolpathRendererOptions {
  theme?: ViewerTheme;
  antialias?: boolean;
  /** Optional custom Three.js backend factory (e.g. `WebGPURenderer` from an external renderer plugin). */
  createBackend?: (opts: { antialias: boolean }) => ThreeRendererBackend;
  /** Optional callback invoked if async backend initialization fails. */
  onBackendError?: (err: Error) => void;
}

function disposeGroupResources(group: Group): void {
  while (group.children.length > 0) {
    const child = group.children[0];
    if (!child) break;
    group.remove(child);
    if (child instanceof Group) {
      disposeGroupResources(child);
    } else if (child instanceof Sprite) {
      if (child.material.map) {
        child.material.map.dispose();
      }
      child.material.dispose();
    } else if (child instanceof Mesh || child instanceof LineSegments) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) {
        for (const mat of child.material) mat.dispose();
      } else {
        child.material.dispose();
      }
    }
  }
}

function createTextBadgeSprite(
  text: string,
  color: string,
  bgColor: string,
  borderColor: string,
  worldHeight: number,
): Sprite {
  const canvas = document.createElement('canvas');
  const dpr = 2;
  const fontPx = 28 * dpr;
  const padX = 12 * dpr;
  const padY = 6 * dpr;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return new Sprite(new SpriteMaterial({ color: 0xffffff }));
  }

  ctx.font = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  const textW = Math.ceil(ctx.measureText(text).width);
  const w = Math.max(textW + padX * 2, fontPx + padX);
  const h = fontPx + padY * 2;
  canvas.width = w;
  canvas.height = h;

  // Re-apply font after canvas resize
  ctx.font = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const r = 10 * dpr;
  ctx.beginPath();
  ctx.moveTo(r, 2);
  ctx.lineTo(w - r, 2);
  ctx.quadraticCurveTo(w - 2, 2, w - 2, r);
  ctx.lineTo(w - 2, h - r);
  ctx.quadraticCurveTo(w - 2, h - 2, w - r, h - 2);
  ctx.lineTo(r, h - 2);
  ctx.quadraticCurveTo(2, h - 2, 2, h - r);
  ctx.lineTo(2, r);
  ctx.quadraticCurveTo(2, 2, r, 2);
  ctx.closePath();

  ctx.fillStyle = bgColor;
  ctx.fill();
  ctx.lineWidth = 2.5 * dpr;
  ctx.strokeStyle = borderColor;
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.fillText(text, w / 2, h / 2 + dpr);

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;

  const mat = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new Sprite(mat);
  const aspect = w / h;
  sprite.scale.set(worldHeight * aspect, worldHeight, 1);
  sprite.userData = { aspect };
  sprite.renderOrder = 20;
  return sprite;
}

function createDatumTargetSprite(color: string, worldSize: number): Sprite {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return new Sprite(new SpriteMaterial({ color: 0xffffff }));
  }

  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.34;

  // Classic CNC datum target: alternating filled quadrants inside a circle + crosshairs
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 6;

  // Crosshairs extending slightly outside the circle
  ctx.beginPath();
  ctx.moveTo(cx - r * 1.38, cy);
  ctx.lineTo(cx + r * 1.38, cy);
  ctx.moveTo(cx, cy - r * 1.38);
  ctx.lineTo(cx, cy + r * 1.38);
  ctx.stroke();

  // Subtle dark halo behind circle for contrast
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
  ctx.fill();

  // Two opposing filled quadrants
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, r, -Math.PI / 2, 0);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, r, Math.PI / 2, Math.PI);
  ctx.closePath();
  ctx.fill();

  // Outer ring
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;

  const mat = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new Sprite(mat);
  sprite.scale.set(worldSize, worldSize, 1);
  sprite.renderOrder = 19;
  return sprite;
}

/**
 * Three.js implementation of ToolpathRenderer with Z-up CNC coordinates,
 * on-demand rendering, work-envelope wireframe, 3D stock & cut simulation mesh,
 * realistic 3D tool geometry, executed progress overlay, and bidirectional
 * SourceRef raycast picking.
 */
export class ThreeToolpathRenderer implements ToolpathRenderer {
  private container: HTMLElement | null = null;
  private renderer: ThreeRendererBackend | null = null;
  private rendererReady = true;
  private readonly createBackend?: (opts: { antialias: boolean }) => ThreeRendererBackend;
  private readonly onBackendError?: (err: Error) => void;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private controls: OrbitControls | null = null;

  private workRoot: Group | null = null;
  private overlayRoot: Group | null = null;
  private toolpathGroup: Group | null = null;
  private highlightLine: LineSegments | null = null;
  private executedProgressLine: LineSegments | null = null;
  private boundsLine: LineSegments | null = null;
  private gridHelper: GridHelper | null = null;
  private axesGroup: Group | null = null;
  private datumGroup: Group | null = null;
  private toolMarker: Group | null = null;
  private stockGroup: Group | null = null;
  private kinematicsLinksLine: LineSegments | null = null;

  private theme: ViewerTheme;
  private antialias: boolean;
  private currentScene: RenderSceneData | null = null;
  private currentBounds: MachineBounds | null = null;
  private currentCoordinateSystem: ViewerCoordinateSystem = {
    xDir: 1,
    yDir: 1,
    zDir: 1,
    primaryPlane: 'XY',
  };
  private currentDatumInfo: ViewerDatumInfo = {
    workLabel: 'G54',
    machineZeroInWork: { x: 0, y: 0, z: 0 },
    visible: true,
  };
  private axesVisible = true;
  private currentToolPos: Vec3 = { x: 0, y: 0, z: 0 };
  private currentToolAxis: Vec3 = { x: 0, y: 0, z: 1 };
  private currentKinematicsLinks: Array<[Vec3, Vec3]> | null = null;
  private currentHighlight: SourceRef | null = null;
  private currentStock: IgmStock | null = null;
  private currentStockMesh: MeshGeometryData | null = null;
  private currentTool: IgmTool | null = null;
  private currentToolMesh: MeshGeometryData | null = null;
  private currentExecutedProgress: number | null = null;
  private lastHovered: SourceRef | null = null;

  private readonly selectHandlers = new Set<(source: SourceRef | null) => void>();
  private readonly hoverHandlers = new Set<(source: SourceRef | null) => void>();

  private readonly raycaster = new Raycaster();
  private readonly pointerNdc = new Vector2();
  private pointerDownPos: { x: number; y: number } | null = null;

  private rafId: number | null = null;
  private mounted = false;

  constructor(options?: ThreeToolpathRendererOptions) {
    this.theme = options?.theme ?? 'dark';
    this.antialias = options?.antialias ?? true;
    this.createBackend = options?.createBackend;
    this.onBackendError = options?.onBackendError;
  }

  mount(container: HTMLElement): void {
    if (this.mounted) {
      this.unmount();
    }
    this.container = container;
    this.mounted = true;

    const palette = THEME_PALETTES[this.theme];
    const width = Math.max(container.clientWidth || 640, 1);
    const height = Math.max(container.clientHeight || 480, 1);

    const scene = new Scene();
    scene.background = new Color(palette.background);
    this.scene = scene;

    // Z-up CNC coordinate system
    const camera = new PerspectiveCamera(45, width / height, 0.1, 50000);
    camera.up.set(0, 0, 1);
    camera.position.set(200, -220, 180);
    this.camera = camera;

    const renderer: ThreeRendererBackend = this.createBackend
      ? this.createBackend({ antialias: this.antialias })
      : new WebGLRenderer({
          antialias: this.antialias,
          powerPreference: 'high-performance',
        });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.appendChild(renderer.domElement);
    this.renderer = renderer;

    if (typeof renderer.init === 'function') {
      this.rendererReady = false;
      void renderer
        .init()
        .then(() => {
          if (!this.mounted || this.renderer !== renderer) return;
          this.rendererReady = true;
          this.requestRender();
        })
        .catch((err) => {
          if (!this.mounted || this.renderer !== renderer) return;
          this.onBackendError?.(err instanceof Error ? err : new Error(String(err)));
        });
    } else {
      this.rendererReady = true;
    }

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false; // Keep on-demand rendering deterministic
    controls.screenSpacePanning = true;
    controls.target.set(0, 0, 0);
    controls.update();
    controls.addEventListener('change', this.handleControlsChange);
    this.controls = controls;

    // Ambient + key + fill directional lighting for crisp machined stock & 3D tools
    const ambient = new AmbientLight(0xffffff, 0.65);
    const keyLight = new DirectionalLight(0xffffff, 0.95);
    keyLight.position.set(180, -180, 320);
    const fillLight = new DirectionalLight(0xdbeafe, 0.45);
    fillLight.position.set(-160, 200, 120);
    scene.add(ambient, keyLight, fillLight);

    // Root group scaled by coordinate system axis directions (xDir, yDir, zDir)
    const workRoot = new Group();
    workRoot.name = 'work-root';
    workRoot.scale.set(
      this.currentCoordinateSystem.xDir,
      this.currentCoordinateSystem.yDir,
      this.currentCoordinateSystem.zDir,
    );
    scene.add(workRoot);
    this.workRoot = workRoot;

    // Unscaled overlay root for axis labels, arrowheads, and datum symbols
    const overlayRoot = new Group();
    overlayRoot.name = 'overlay-root';
    overlayRoot.visible = this.axesVisible;
    scene.add(overlayRoot);
    this.overlayRoot = overlayRoot;

    // Toolpath group
    const toolpathGroup = new Group();
    toolpathGroup.name = 'toolpaths';
    workRoot.add(toolpathGroup);
    this.toolpathGroup = toolpathGroup;

    // Build grid, bounds, labeled axes, datums, stock, tool marker, and any already-set scene data
    this.rebuildGridAndBounds();
    this.rebuildAxesAndDatums();
    this.rebuildStock();
    this.rebuildToolMarker();
    this.rebuildKinematicsLinks();
    if (this.currentScene) {
      this.rebuildToolpaths(this.currentScene);
      this.rebuildExecutedProgress();
      this.rebuildHighlight();
    }

    // Attach pointer listeners for picking
    const dom = renderer.domElement;
    dom.addEventListener('pointerdown', this.handlePointerDown);
    dom.addEventListener('pointerup', this.handlePointerUp);
    dom.addEventListener('pointermove', this.handlePointerMove);
    dom.addEventListener('pointerleave', this.handlePointerLeave);

    this.setCameraPreset('iso');
    this.requestRender();
  }

  unmount(): void {
    if (!this.mounted) return;
    this.mounted = false;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.renderer) {
      const dom = this.renderer.domElement;
      dom.removeEventListener('pointerdown', this.handlePointerDown);
      dom.removeEventListener('pointerup', this.handlePointerUp);
      dom.removeEventListener('pointermove', this.handlePointerMove);
      dom.removeEventListener('pointerleave', this.handlePointerLeave);
      if (dom.parentElement === this.container) {
        this.container?.removeChild(dom);
      }
    }

    if (this.controls) {
      this.controls.removeEventListener('change', this.handleControlsChange);
      this.controls.dispose();
      this.controls = null;
    }

    this.disposeToolpaths();
    this.disposeExecutedProgress();
    this.disposeHighlight();
    this.disposeStock();
    this.disposeBounds();
    this.disposeGrid();
    this.disposeAxesAndDatums();
    this.disposeToolMarker();
    this.disposeKinematicsLinks();

    if (this.workRoot) {
      this.scene?.remove(this.workRoot);
      this.workRoot = null;
    }
    if (this.overlayRoot) {
      this.scene?.remove(this.overlayRoot);
      this.overlayRoot = null;
    }

    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = null;
    }

    this.scene = null;
    this.camera = null;
    this.toolpathGroup = null;
    this.container = null;
    this.lastHovered = null;
  }

  resize(width: number, height: number): void {
    const safeW = Math.max(Math.floor(width), 1);
    const safeH = Math.max(Math.floor(height), 1);
    if (this.camera) {
      this.camera.aspect = safeW / safeH;
      this.camera.updateProjectionMatrix();
    }
    if (this.renderer) {
      this.renderer.setSize(safeW, safeH, false);
    }
    this.requestRender();
  }

  setScene(data: RenderSceneData): void {
    this.currentScene = data;
    if (this.mounted) {
      this.rebuildToolpaths(data);
      this.rebuildExecutedProgress();
      this.rebuildHighlight();
      this.requestRender();
    }
  }

  setMachineBounds(bounds: MachineBounds): void {
    this.currentBounds = bounds;
    if (this.mounted) {
      this.rebuildGridAndBounds();
      this.rebuildAxesAndDatums();
      this.requestRender();
    }
  }

  setCoordinateSystem(cs: ViewerCoordinateSystem): void {
    const prev = this.currentCoordinateSystem;
    const changed =
      prev.xDir !== cs.xDir ||
      prev.yDir !== cs.yDir ||
      prev.zDir !== cs.zDir ||
      prev.primaryPlane !== cs.primaryPlane;
    if (!changed) return;
    this.currentCoordinateSystem = { ...cs };
    if (this.mounted && this.workRoot) {
      this.workRoot.scale.set(cs.xDir, cs.yDir, cs.zDir);
      this.rebuildGridAndBounds();
      this.rebuildAxesAndDatums();
      this.rebuildStock();
      this.rebuildToolMarker();
      this.setCameraPreset(cs.primaryPlane === 'XZ' ? 'front' : 'iso');
      this.requestRender();
    }
  }

  setDatumInfo(datum: ViewerDatumInfo): void {
    const prev = this.currentDatumInfo;
    const samePos =
      Math.abs(prev.machineZeroInWork.x - datum.machineZeroInWork.x) < 1e-4 &&
      Math.abs(prev.machineZeroInWork.y - datum.machineZeroInWork.y) < 1e-4 &&
      Math.abs(prev.machineZeroInWork.z - datum.machineZeroInWork.z) < 1e-4;
    if (
      samePos &&
      prev.workLabel === datum.workLabel &&
      (prev.visible ?? true) === (datum.visible ?? true)
    ) {
      return;
    }
    this.currentDatumInfo = {
      workLabel: datum.workLabel,
      machineZeroInWork: { ...datum.machineZeroInWork },
      visible: datum.visible ?? true,
    };
    if (this.mounted) {
      this.rebuildGridAndBounds();
      this.rebuildAxesAndDatums();
      this.requestRender();
    }
  }

  setAxesVisible(visible: boolean): void {
    if (this.axesVisible === visible) return;
    this.axesVisible = visible;
    if (this.overlayRoot) {
      this.overlayRoot.visible = visible;
      this.requestRender();
    }
  }

  setToolPosition(pos: Vec3): void {
    this.currentToolPos = { x: pos.x, y: pos.y, z: pos.z };
    if (this.toolMarker) {
      this.toolMarker.position.set(pos.x, pos.y, pos.z);
      this.requestRender();
    }
  }

  setHighlight(source: SourceRef | null): void {
    if (sourceRefEquals(this.currentHighlight, source)) return;
    this.currentHighlight = source;
    if (this.mounted) {
      this.rebuildHighlight();
      this.requestRender();
    }
  }

  setStock(stock: IgmStock | null, mesh?: MeshGeometryData | null): void {
    this.currentStock = stock;
    this.currentStockMesh = mesh ?? null;
    if (this.mounted) {
      this.rebuildStock();
      this.requestRender();
    }
  }

  setTool(tool: IgmTool | null, mesh?: MeshGeometryData | null): void {
    this.currentTool = tool;
    this.currentToolMesh = mesh ?? null;
    if (this.mounted) {
      this.rebuildToolMarker();
      this.requestRender();
    }
  }

  setToolAxis(axis: Vec3 | null): void {
    const next = axis ?? { x: 0, y: 0, z: 1 };
    const len = Math.hypot(next.x, next.y, next.z);
    this.currentToolAxis =
      len > 1e-6
        ? { x: next.x / len, y: next.y / len, z: next.z / len }
        : { x: 0, y: 0, z: 1 };
    if (this.toolMarker) {
      this.applyToolOrientation(this.toolMarker);
      this.requestRender();
    }
  }

  setKinematicsLinks(segments: Array<[Vec3, Vec3]> | null): void {
    this.currentKinematicsLinks = segments;
    if (this.mounted) {
      this.rebuildKinematicsLinks();
      this.requestRender();
    }
  }

  setExecutedProgress(completedSegmentCount: number | null): void {
    if (this.currentExecutedProgress === completedSegmentCount) return;
    this.currentExecutedProgress = completedSegmentCount;
    if (this.mounted) {
      this.rebuildExecutedProgress();
      this.requestRender();
    }
  }

  setTheme(theme: ViewerTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    if (!this.mounted || !this.scene) return;

    const palette = THEME_PALETTES[theme];
    this.scene.background = new Color(palette.background);
    this.rebuildGridAndBounds();
    this.rebuildAxesAndDatums();
    this.rebuildStock();
    this.rebuildToolMarker();
    if (this.currentScene) {
      this.rebuildToolpaths(this.currentScene);
      this.rebuildExecutedProgress();
      this.rebuildHighlight();
    }
    this.requestRender();
  }

  setCameraPreset(preset: CameraPreset): void {
    if (!this.camera || !this.controls) return;

    const { center, radius } = this.computeFocusSphere();
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = Math.max((radius / Math.sin(fovRad / 2)) * 1.15, 25);

    this.controls.target.copy(center);
    const isLatheXZ = this.currentCoordinateSystem.primaryPlane === 'XZ';

    switch (preset) {
      case 'top':
        if (isLatheXZ) {
          // Lathe XZ plane view: look from -Y toward +Y with +X up
          this.camera.up.set(1, 0, 0);
          this.camera.position.set(center.x, center.y - dist, center.z);
        } else {
          this.camera.up.set(0, 0, 1);
          // Tiny negative Y offset avoids gimbal lock with Z-up camera
          this.camera.position.set(center.x, center.y - dist * 0.0005, center.z + dist);
        }
        break;
      case 'front':
        if (isLatheXZ) {
          this.camera.up.set(1, 0, 0);
          this.camera.position.set(center.x, center.y - dist, center.z);
        } else {
          this.camera.up.set(0, 0, 1);
          this.camera.position.set(center.x, center.y - dist, center.z);
        }
        break;
      case 'iso': {
        this.camera.up.set(0, 0, 1);
        const dir = new Vector3(0.65, -0.75, 0.65).normalize();
        this.camera.position.copy(center).addScaledVector(dir, dist);
        break;
      }
      case 'fit': {
        const dir = this.camera.position.clone().sub(this.controls.target);
        if (dir.lengthSq() < 1e-6) {
          dir.set(0.65, -0.75, 0.65);
        }
        dir.normalize();
        this.camera.position.copy(center).addScaledVector(dir, dist);
        break;
      }
    }

    this.camera.near = Math.max(dist * 0.001, 0.05);
    this.camera.far = Math.max(dist * 20, 10000);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  onSelect(handler: (source: SourceRef | null) => void): () => void {
    this.selectHandlers.add(handler);
    return () => {
      this.selectHandlers.delete(handler);
    };
  }

  onHover(handler: (source: SourceRef | null) => void): () => void {
    this.hoverHandlers.add(handler);
    return () => {
      this.hoverHandlers.delete(handler);
    };
  }

  // --- Internal rendering ---

  private requestRender(): void {
    if (!this.mounted || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderFrame();
    });
  }

  private renderFrame(): void {
    if (!this.mounted || !this.renderer || !this.rendererReady || !this.scene || !this.camera) return;
    this.updateOverlayScreenScale();
    this.renderer.render(this.scene, this.camera);
  }

  private updateOverlayScreenScale(): void {
    if (!this.axesVisible || !this.camera || !this.renderer) return;
    const viewportH = Math.max(this.renderer.domElement.clientHeight || 480, 1);
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const tanHalfFov = Math.tan(fovRad / 2);

    const worldPerPixelAt = (pos: Vector3): number => {
      const dist = Math.max(this.camera!.position.distanceTo(pos), 0.1);
      return (2 * dist * tanHalfFov) / viewportH;
    };

    // Keep the axes triad at a compact, constant ~48px arm length regardless of zoom
    if (this.axesGroup) {
      const originWpp = worldPerPixelAt(this.axesGroup.position);
      const triadScale = originWpp * 48;
      this.axesGroup.scale.setScalar(triadScale);
    }

    // Keep datum targets and badges at constant compact screen pixel sizes
    if (this.datumGroup) {
      for (const child of this.datumGroup.children) {
        if (!(child instanceof Sprite)) continue;
        const meta = child.userData as {
          anchor?: Vector3;
          offsetDir?: Vector3;
          offsetPx?: number;
          heightPx?: number;
          aspect?: number;
        };
        if (!meta.anchor || !meta.heightPx) continue;
        const wpp = worldPerPixelAt(meta.anchor);
        const h = meta.heightPx * wpp;
        const aspect = meta.aspect ?? 1;
        child.scale.set(h * aspect, h, 1);
        if (meta.offsetDir && meta.offsetPx) {
          child.position.copy(meta.anchor).addScaledVector(meta.offsetDir, meta.offsetPx * wpp);
        } else {
          child.position.copy(meta.anchor);
        }
      }
    }
  }

  private readonly handleControlsChange = (): void => {
    this.requestRender();
  };

  // --- Scene construction ---

  private isLeftHanded(): boolean {
    const { xDir, yDir, zDir } = this.currentCoordinateSystem;
    return xDir * yDir * zDir < 0;
  }

  private toDisplayVec3(v: Vec3): Vector3 {
    const { xDir, yDir, zDir } = this.currentCoordinateSystem;
    return new Vector3(v.x * xDir, v.y * yDir, v.z * zDir);
  }

  private computeFocusSphere(): { center: Vector3; radius: number } {
    const { xDir, yDir, zDir } = this.currentCoordinateSystem;
    const setWorkBox = (
      box: Box3,
      minX: number,
      minY: number,
      minZ: number,
      maxX: number,
      maxY: number,
      maxZ: number,
    ) => {
      const x1 = minX * xDir;
      const x2 = maxX * xDir;
      const y1 = minY * yDir;
      const y2 = maxY * yDir;
      const z1 = minZ * zDir;
      const z2 = maxZ * zDir;
      box.min.set(Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2));
      box.max.set(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
    };

    const box = new Box3();
    if (this.currentScene && this.currentScene.totalSegments > 0) {
      const { min, max } = this.currentScene.bounds;
      setWorkBox(box, min.x, min.y, min.z, max.x, max.y, max.z);
    } else if (this.stockGroup && this.stockGroup.children.length > 0) {
      box.setFromObject(this.stockGroup);
    } else if (this.currentBounds) {
      const b = this.currentBounds;
      const m0 = this.currentDatumInfo.machineZeroInWork;
      setWorkBox(
        box,
        b.minX + m0.x,
        b.minY + m0.y,
        b.minZ + m0.z,
        b.maxX + m0.x,
        b.maxY + m0.y,
        b.maxZ + m0.z,
      );
    } else {
      box.min.set(-100, -100, 0);
      box.max.set(100, 100, 50);
    }

    const sphere = new Sphere();
    box.getBoundingSphere(sphere);
    return {
      center: sphere.center,
      radius: Math.max(sphere.radius, 10),
    };
  }

  private rebuildGridAndBounds(): void {
    if (!this.workRoot) return;
    this.disposeGrid();
    this.disposeBounds();

    const palette = THEME_PALETTES[this.theme];
    const bounds = this.currentBounds;
    const m0 = this.currentDatumInfo.machineZeroInWork;
    const isLatheXZ = this.currentCoordinateSystem.primaryPlane === 'XZ';

    let gridSize = 400;
    let centerX = 0;
    let centerY = 0;
    let centerZ = 0;

    if (bounds) {
      const sizeX = Math.max(bounds.maxX - bounds.minX, 1);
      const sizeY = Math.max(bounds.maxY - bounds.minY, 1);
      const sizeZ = Math.max(bounds.maxZ - bounds.minZ, 1);
      centerX = (bounds.minX + bounds.maxX) / 2 + m0.x;
      centerY = (bounds.minY + bounds.maxY) / 2 + m0.y;
      centerZ = (bounds.minZ + bounds.maxZ) / 2 + m0.z;

      gridSize = Math.ceil(Math.max(sizeX, isLatheXZ ? sizeZ : sizeY) / 50) * 50 + 100;

      const boxGeom = new BoxGeometry(sizeX, sizeY, sizeZ);
      const edgesGeom = new EdgesGeometry(boxGeom);
      boxGeom.dispose();

      const boundsMat = new LineBasicMaterial({
        color: palette.bounds,
        transparent: true,
        opacity: 0.6,
      });
      const boundsLine = new LineSegments(edgesGeom, boundsMat);
      boundsLine.position.set(centerX, centerY, centerZ);
      this.workRoot.add(boundsLine);
      this.boundsLine = boundsLine;
    }

    const divisions = Math.max(10, Math.min(80, Math.round(gridSize / 10)));
    const grid = new GridHelper(gridSize, divisions, palette.gridPrimary, palette.gridSecondary);
    if (isLatheXZ) {
      // GridHelper natively lies in XZ plane
      grid.position.set(centerX, 0, centerZ);
    } else {
      // Rotate XZ grid onto XY plane (Z-up)
      grid.rotation.x = Math.PI / 2;
      grid.position.set(centerX, centerY, 0);
    }
    this.workRoot.add(grid);
    this.gridHelper = grid;
  }

  private rebuildAxesAndDatums(): void {
    if (!this.overlayRoot) return;
    this.disposeAxesAndDatums();

    const { xDir, yDir, zDir } = this.currentCoordinateSystem;
    const isDark = this.theme === 'dark';
    const bgBadge = isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(248, 250, 252, 0.92)';

    // Build axes triad in normalized unit scale (scaled in renderFrame to constant ~48px on screen)
    const posLen = 1.0;
    const negLen = 0.42;
    const coneLen = 0.18;
    const coneRad = 0.055;
    const labelH = 0.27;

    const axesGroup = new Group();
    axesGroup.name = 'labeled-axes';

    const axisDefs: Array<{
      name: 'X' | 'Y' | 'Z';
      dir: Vector3;
      hex: number;
      css: string;
      negCss: string;
    }> = [
      {
        name: 'X',
        dir: new Vector3(xDir, 0, 0),
        hex: 0xef4444,
        css: '#f87171',
        negCss: '#fca5a5',
      },
      {
        name: 'Y',
        dir: new Vector3(0, yDir, 0),
        hex: 0x22c55e,
        css: '#4ade80',
        negCss: '#86efac',
      },
      {
        name: 'Z',
        dir: new Vector3(0, 0, zDir),
        hex: 0x3b82f6,
        css: '#60a5fa',
        negCss: '#93c5fd',
      },
    ];

    const upY = new Vector3(0, 1, 0);

    for (const ax of axisDefs) {
      // Positive solid line from origin to posLen
      const posEnd = ax.dir.clone().multiplyScalar(posLen);
      const posGeom = new BufferGeometry();
      posGeom.setAttribute(
        'position',
        new Float32BufferAttribute([0, 0, 0, posEnd.x, posEnd.y, posEnd.z], 3),
      );
      const posMat = new LineBasicMaterial({ color: ax.hex, depthTest: false });
      const posLine = new LineSegments(posGeom, posMat);
      posLine.renderOrder = 18;
      axesGroup.add(posLine);

      // Arrowhead cone at positive tip
      const coneGeom = new ConeGeometry(coneRad, coneLen, 12);
      const coneMat = new MeshStandardMaterial({
        color: ax.hex,
        roughness: 0.35,
        metalness: 0.15,
        depthTest: false,
      });
      const cone = new Mesh(coneGeom, coneMat);
      cone.quaternion.setFromUnitVectors(upY, ax.dir);
      cone.position.copy(ax.dir).multiplyScalar(posLen + coneLen * 0.45);
      cone.renderOrder = 18;
      axesGroup.add(cone);

      // +X / +Y / +Z badge
      const posLabel = createTextBadgeSprite(
        `+${ax.name}`,
        ax.css,
        bgBadge,
        ax.css,
        labelH,
      );
      posLabel.position.copy(ax.dir).multiplyScalar(posLen + coneLen + labelH * 0.65);
      axesGroup.add(posLabel);

      // Negative dashed line from origin to -negLen
      const negEnd = ax.dir.clone().multiplyScalar(-negLen);
      const negGeom = new BufferGeometry();
      negGeom.setAttribute(
        'position',
        new Float32BufferAttribute([0, 0, 0, negEnd.x, negEnd.y, negEnd.z], 3),
      );
      const negMat = new LineDashedMaterial({
        color: ax.hex,
        dashSize: 0.08,
        gapSize: 0.06,
        transparent: true,
        opacity: 0.55,
        depthTest: false,
      });
      const negLine = new LineSegments(negGeom, negMat);
      negLine.computeLineDistances();
      negLine.renderOrder = 17;
      axesGroup.add(negLine);

      // -X / -Y / -Z badge
      const negLabel = createTextBadgeSprite(
        `-${ax.name}`,
        ax.negCss,
        bgBadge,
        'rgba(148, 163, 184, 0.45)',
        labelH * 0.82,
      );
      negLabel.position.copy(ax.dir).multiplyScalar(-(negLen + labelH * 0.6));
      axesGroup.add(negLabel);
    }

    this.overlayRoot.add(axesGroup);
    this.axesGroup = axesGroup;

    // Datum markers: Machine Zero (G53) and Active Work Coordinate System Zero (e.g. G54)
    if (this.currentDatumInfo.visible !== false) {
      const datumGroup = new Group();
      datumGroup.name = 'datum-markers';

      const m0Disp = this.toDisplayVec3(this.currentDatumInfo.machineZeroInWork);
      const workDisp = new Vector3(0, 0, 0);
      const sepDist = m0Disp.distanceTo(workDisp);
      const isCoincident = sepDist < 0.5;
      const workLabelText = this.currentDatumInfo.workLabel || 'G54';

      const machineColor = isDark ? '#fbbf24' : '#d97706';
      const workColor = isDark ? '#34d399' : '#059669';

      const attachScreenMeta = (
        sprite: Sprite,
        anchor: Vector3,
        heightPx: number,
        offsetDir?: Vector3,
        offsetPx?: number,
      ) => {
        const aspect = (sprite.userData?.aspect as number | undefined) ?? 1;
        sprite.userData = { anchor: anchor.clone(), heightPx, aspect, offsetDir, offsetPx };
        sprite.position.copy(anchor);
      };

      if (isCoincident) {
        // Combined marker at origin so G53 and G54 labels never collide
        const workTarget = createDatumTargetSprite(workColor, 1);
        attachScreenMeta(workTarget, workDisp, 18);
        datumGroup.add(workTarget);

        const combinedBadge = createTextBadgeSprite(
          `G53 / ${workLabelText}`,
          workColor,
          bgBadge,
          machineColor,
          1,
        );
        attachScreenMeta(
          combinedBadge,
          workDisp,
          14,
          new Vector3(-xDir, -yDir, zDir * 0.7).normalize(),
          24,
        );
        datumGroup.add(combinedBadge);
      } else {
        // Dashed offset vector line connecting Machine Zero (G53) -> Work Zero (G54)
        const linkGeom = new BufferGeometry();
        linkGeom.setAttribute(
          'position',
          new Float32BufferAttribute(
            [m0Disp.x, m0Disp.y, m0Disp.z, workDisp.x, workDisp.y, workDisp.z],
            3,
          ),
        );
        const linkMat = new LineDashedMaterial({
          color: 0xf59e0b,
          dashSize: Math.max(3, sepDist * 0.03),
          gapSize: Math.max(2, sepDist * 0.02),
          transparent: true,
          opacity: 0.6,
          depthTest: false,
        });
        const linkLine = new LineSegments(linkGeom, linkMat);
        linkLine.computeLineDistances();
        linkLine.renderOrder = 15;
        datumGroup.add(linkLine);

        // Machine Zero (G53) datum target (Amber)
        const m0Target = createDatumTargetSprite(machineColor, 1);
        attachScreenMeta(m0Target, m0Disp, 18);
        datumGroup.add(m0Target);

        const m0Badge = createTextBadgeSprite(
          'G53 (M0)',
          machineColor,
          bgBadge,
          machineColor,
          1,
        );
        attachScreenMeta(m0Badge, m0Disp, 14, new Vector3(0, 0, zDir), 18);
        datumGroup.add(m0Badge);

        // Active Work Zero (G54..G59) datum target (Emerald)
        const w0Target = createDatumTargetSprite(workColor, 1);
        attachScreenMeta(w0Target, workDisp, 18);
        datumGroup.add(w0Target);

        const w0Badge = createTextBadgeSprite(
          workLabelText,
          workColor,
          bgBadge,
          workColor,
          1,
        );
        attachScreenMeta(
          w0Badge,
          workDisp,
          14,
          new Vector3(-xDir, -yDir, zDir * 0.7).normalize(),
          22,
        );
        datumGroup.add(w0Badge);
      }

      this.overlayRoot.add(datumGroup);
      this.datumGroup = datumGroup;
    }
  }

  private rebuildStock(): void {
    if (!this.workRoot) return;
    this.disposeStock();

    const stock = this.currentStock;
    const meshData = this.currentStockMesh;
    if (!stock && !meshData) return;

    const palette = THEME_PALETTES[this.theme];
    const meshSide = this.isLeftHanded() ? DoubleSide : FrontSide;
    const group = new Group();
    group.name = 'stock';

    if (meshData && meshData.positions.length > 0) {
      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(meshData.positions, 3));
      if (meshData.normals.length === meshData.positions.length) {
        geom.setAttribute('normal', new Float32BufferAttribute(meshData.normals, 3));
      } else {
        geom.computeVertexNormals();
      }
      if (meshData.indices && meshData.indices.length > 0) {
        geom.setIndex(new Uint32BufferAttribute(meshData.indices, 1));
      }

      const mat = new MeshStandardMaterial({
        color: palette.stockSolid,
        metalness: 0.45,
        roughness: 0.42,
        side: meshSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const mesh = new Mesh(geom, mat);
      if (stock?.type === 'mesh' && stock.offset) {
        mesh.position.set(stock.offset.x, stock.offset.y, stock.offset.z);
      }
      group.add(mesh);

      // Subtle wireframe outline for box stock when rendering carved mesh
      if (stock?.type === 'box') {
        const sizeX = Math.max(Math.abs(stock.max.x - stock.min.x), 0.1);
        const sizeY = Math.max(Math.abs(stock.max.y - stock.min.y), 0.1);
        const sizeZ = Math.max(Math.abs(stock.max.z - stock.min.z), 0.1);
        const boxGeom = new BoxGeometry(sizeX, sizeY, sizeZ);
        const edgesGeom = new EdgesGeometry(boxGeom);
        boxGeom.dispose();
        const wireMat = new LineBasicMaterial({
          color: palette.stockWire,
          transparent: true,
          opacity: 0.45,
        });
        const wire = new LineSegments(edgesGeom, wireMat);
        wire.position.set(
          (stock.min.x + stock.max.x) / 2,
          (stock.min.y + stock.max.y) / 2,
          (stock.min.z + stock.max.z) / 2,
        );
        group.add(wire);
      }
    } else if (stock?.type === 'box') {
      const sizeX = Math.max(Math.abs(stock.max.x - stock.min.x), 0.1);
      const sizeY = Math.max(Math.abs(stock.max.y - stock.min.y), 0.1);
      const sizeZ = Math.max(Math.abs(stock.max.z - stock.min.z), 0.1);
      const cx = (stock.min.x + stock.max.x) / 2;
      const cy = (stock.min.y + stock.max.y) / 2;
      const cz = (stock.min.z + stock.max.z) / 2;

      const boxGeom = new BoxGeometry(sizeX, sizeY, sizeZ);
      const boxMat = new MeshStandardMaterial({
        color: palette.stockTranslucent,
        transparent: true,
        opacity: 0.18,
        roughness: 0.5,
        metalness: 0.2,
        side: meshSide,
        depthWrite: false,
      });
      const solidBox = new Mesh(boxGeom, boxMat);
      solidBox.position.set(cx, cy, cz);
      group.add(solidBox);

      const edgesGeom = new EdgesGeometry(boxGeom);
      const wireMat = new LineBasicMaterial({
        color: palette.stockTranslucent,
        transparent: true,
        opacity: 0.85,
      });
      const wire = new LineSegments(edgesGeom, wireMat);
      wire.position.set(cx, cy, cz);
      group.add(wire);
    } else if (stock?.type === 'cylinder') {
      const radius = Math.max(stock.radius, 0.5);
      const height = Math.max(stock.height, 0.5);
      const cylGeom = new CylinderGeometry(radius, radius, height, 36);
      if (stock.axis === 'Z') {
        cylGeom.rotateX(Math.PI / 2);
      } else if (stock.axis === 'X') {
        cylGeom.rotateZ(Math.PI / 2);
      }

      const cylMat = new MeshStandardMaterial({
        color: palette.stockTranslucent,
        transparent: true,
        opacity: 0.18,
        roughness: 0.5,
        metalness: 0.2,
        side: meshSide,
        depthWrite: false,
      });
      const solidCyl = new Mesh(cylGeom, cylMat);
      solidCyl.position.set(stock.center.x, stock.center.y, stock.center.z);
      group.add(solidCyl);

      const edgesGeom = new EdgesGeometry(cylGeom);
      const wireMat = new LineBasicMaterial({
        color: palette.stockTranslucent,
        transparent: true,
        opacity: 0.8,
      });
      const wire = new LineSegments(edgesGeom, wireMat);
      wire.position.set(stock.center.x, stock.center.y, stock.center.z);
      group.add(wire);
    }

    if (group.children.length > 0) {
      this.workRoot.add(group);
      this.stockGroup = group;
    }
  }

  private rebuildToolMarker(): void {
    if (!this.workRoot) return;
    this.disposeToolMarker();

    const palette = THEME_PALETTES[this.theme];
    const meshSide = this.isLeftHanded() ? DoubleSide : FrontSide;
    const group = new Group();
    group.name = 'tool-marker';

    if (this.currentToolMesh && this.currentToolMesh.positions.length > 0) {
      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(this.currentToolMesh.positions, 3));
      if (this.currentToolMesh.normals.length === this.currentToolMesh.positions.length) {
        geom.setAttribute('normal', new Float32BufferAttribute(this.currentToolMesh.normals, 3));
      } else {
        geom.computeVertexNormals();
      }
      const mat = new MeshStandardMaterial({
        color: palette.tool,
        roughness: 0.3,
        metalness: 0.5,
        side: meshSide,
      });
      group.add(new Mesh(geom, mat));
    } else if (this.currentTool) {
      const tool = this.currentTool;
      const radius = Math.max(tool.diameter / 2, 0.5);
      const totalLen = Math.max(tool.length, Math.max(tool.diameter * 2, 16));

      const tipMat = new MeshStandardMaterial({
        color: palette.tool,
        roughness: 0.3,
        metalness: 0.45,
        side: meshSide,
      });
      const shankMat = new MeshStandardMaterial({
        color: palette.toolShank,
        roughness: 0.35,
        metalness: 0.65,
        side: meshSide,
      });

      switch (tool.type) {
        case 'ball': {
          // Bottom hemisphere: tip at z=0, equator at z=radius
          const hemiGeom = new SphereGeometry(radius, 24, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
          hemiGeom.rotateX(Math.PI / 2);
          hemiGeom.translate(0, 0, radius);
          group.add(new Mesh(hemiGeom, tipMat));

          const shaftLen = Math.max(totalLen - radius, 1);
          const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 24);
          shaftGeom.rotateX(Math.PI / 2);
          shaftGeom.translate(0, 0, radius + shaftLen / 2);
          group.add(new Mesh(shaftGeom, shankMat));
          break;
        }

        case 'drill':
        case 'vbit': {
          const defaultAngle = tool.type === 'drill' ? 118 : 90;
          const angleDeg = Math.max(10, Math.min(170, tool.tipAngleDeg ?? defaultAngle));
          const halfRad = (angleDeg * Math.PI) / 360;
          const tipHeight = Math.min(totalLen, Math.max(0.5, radius / Math.tan(halfRad)));

          const coneGeom = new ConeGeometry(radius, tipHeight, 24);
          coneGeom.rotateX(-Math.PI / 2);
          coneGeom.translate(0, 0, tipHeight / 2);
          group.add(new Mesh(coneGeom, tipMat));

          const shaftLen = totalLen - tipHeight;
          if (shaftLen > 0.5) {
            const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 24);
            shaftGeom.rotateX(Math.PI / 2);
            shaftGeom.translate(0, 0, tipHeight + shaftLen / 2);
            group.add(new Mesh(shaftGeom, shankMat));
          } else {
            shankMat.dispose();
          }
          break;
        }

        case 'laser': {
          tipMat.dispose();
          shankMat.dispose();
          const beamRadius = Math.max(radius, 1.5);
          const beamGeom = new ConeGeometry(beamRadius, totalLen, 20);
          beamGeom.rotateX(-Math.PI / 2);
          beamGeom.translate(0, 0, totalLen / 2);
          const beamMat = new MeshStandardMaterial({
            color: 0xef4444,
            emissive: 0xdc2626,
            emissiveIntensity: 0.6,
            transparent: true,
            opacity: 0.6,
            roughness: 0.2,
          });
          group.add(new Mesh(beamGeom, beamMat));
          break;
        }

        case 'bullnose': {
          const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0.2), radius * 0.9);
          const bevelGeom = new CylinderGeometry(radius, Math.max(radius - cr, 0.1), cr, 24);
          bevelGeom.rotateX(Math.PI / 2);
          bevelGeom.translate(0, 0, cr / 2);
          group.add(new Mesh(bevelGeom, tipMat));

          const shaftLen = Math.max(totalLen - cr, 1);
          const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 24);
          shaftGeom.rotateX(Math.PI / 2);
          shaftGeom.translate(0, 0, cr + shaftLen / 2);
          group.add(new Mesh(shaftGeom, shankMat));
          break;
        }

        case 'flat':
        case 'custom':
        default: {
          const fluteLen = Math.min(totalLen * 0.55, Math.max(radius * 4, 8));
          const fluteGeom = new CylinderGeometry(radius, radius, fluteLen, 24);
          fluteGeom.rotateX(Math.PI / 2);
          fluteGeom.translate(0, 0, fluteLen / 2);
          group.add(new Mesh(fluteGeom, tipMat));

          const shaftLen = totalLen - fluteLen;
          if (shaftLen > 0.5) {
            const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 24);
            shaftGeom.rotateX(Math.PI / 2);
            shaftGeom.translate(0, 0, fluteLen + shaftLen / 2);
            group.add(new Mesh(shaftGeom, shankMat));
          } else {
            shankMat.dispose();
          }
          break;
        }
      }
    } else {
      // Default inverted cone: tip at (0,0,0), base at z = +coneHeight
      const coneHeight = 14;
      const coneRadius = 3.5;
      const coneGeom = new ConeGeometry(coneRadius, coneHeight, 16);
      coneGeom.rotateX(-Math.PI / 2);
      coneGeom.translate(0, 0, coneHeight / 2);
      const coneMat = new MeshStandardMaterial({
        color: palette.tool,
        roughness: 0.35,
        metalness: 0.3,
        side: meshSide,
      });
      group.add(new Mesh(coneGeom, coneMat));
    }

    // Crosshair at tool tip
    const r = 6;
    const crossGeom = new BufferGeometry();
    crossGeom.setAttribute(
      'position',
      new Float32BufferAttribute(
        [-r, 0, 0, r, 0, 0, 0, -r, 0, 0, r, 0],
        3,
      ),
    );
    const crossMat = new LineBasicMaterial({ color: palette.toolCrosshair });
    const cross = new LineSegments(crossGeom, crossMat);
    group.add(cross);

    group.position.set(this.currentToolPos.x, this.currentToolPos.y, this.currentToolPos.z);
    this.applyToolOrientation(group);
    this.workRoot.add(group);
    this.toolMarker = group;
  }

  private applyToolOrientation(group: Group): void {
    const zUp = new Vector3(0, 0, 1);
    const target = new Vector3(
      this.currentToolAxis.x,
      this.currentToolAxis.y,
      this.currentToolAxis.z,
    ).normalize();
    const q = new Quaternion().setFromUnitVectors(zUp, target);
    group.quaternion.copy(q);
  }

  private disposeKinematicsLinks(): void {
    if (this.kinematicsLinksLine && this.workRoot) {
      this.workRoot.remove(this.kinematicsLinksLine);
      this.kinematicsLinksLine.geometry.dispose();
      if (Array.isArray(this.kinematicsLinksLine.material)) {
        for (const m of this.kinematicsLinksLine.material) m.dispose();
      } else {
        this.kinematicsLinksLine.material.dispose();
      }
      this.kinematicsLinksLine = null;
    }
  }

  private rebuildKinematicsLinks(): void {
    if (!this.workRoot) return;
    this.disposeKinematicsLinks();
    const links = this.currentKinematicsLinks;
    if (!links || links.length === 0) return;

    const positions = new Float32Array(links.length * 6);
    for (let i = 0; i < links.length; i++) {
      const [a, b] = links[i]!;
      const base = i * 6;
      positions[base] = a.x;
      positions[base + 1] = a.y;
      positions[base + 2] = a.z;
      positions[base + 3] = b.x;
      positions[base + 4] = b.y;
      positions[base + 5] = b.z;
    }

    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute(positions, 3));
    const mat = new LineBasicMaterial({
      color: this.theme === 'dark' ? 0x38bdf8 : 0x0284c7,
    });
    const line = new LineSegments(geom, mat);
    line.renderOrder = 9;
    this.workRoot.add(line);
    this.kinematicsLinksLine = line;
  }

  private rebuildToolpaths(data: RenderSceneData): void {
    if (!this.toolpathGroup) return;
    this.disposeToolpaths();

    const palette = THEME_PALETTES[this.theme];

    for (const layer of data.layers) {
      if (layer.segmentCount === 0 || layer.positions.length === 0) continue;

      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(layer.positions, 3));

      const mat = this.createLayerMaterial(layer.kind, palette);
      const line = new LineSegments(geom, mat);
      line.userData = { layerBuffer: layer };

      if (layer.kind === 'rapid') {
        line.computeLineDistances();
      }

      this.toolpathGroup.add(line);
    }
  }

  private rebuildExecutedProgress(): void {
    if (!this.workRoot) return;
    this.disposeExecutedProgress();

    const completed = this.currentExecutedProgress;
    const data = this.currentScene;
    if (completed === null || completed <= 0 || !data) return;

    let remaining = Math.floor(completed);
    const chunks: Float32Array[] = [];
    let totalFloats = 0;

    for (const layer of data.layers) {
      if (layer.kind !== 'cut' && layer.kind !== 'rapid') continue;
      if (remaining <= 0) break;

      const take = Math.min(layer.segmentCount, remaining);
      if (take > 0) {
        const floatCount = take * 6;
        chunks.push(layer.positions.subarray(0, floatCount));
        totalFloats += floatCount;
        remaining -= take;
      }
    }

    if (totalFloats === 0) return;

    const merged = new Float32Array(totalFloats);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    const palette = THEME_PALETTES[this.theme];
    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute(merged, 3));
    const mat = new LineBasicMaterial({
      color: palette.executed,
      depthTest: false,
    });
    const line = new LineSegments(geom, mat);
    line.renderOrder = 8;
    this.workRoot.add(line);
    this.executedProgressLine = line;
  }

  private createLayerMaterial(
    kind: MoveKind,
    palette: ThemePalette,
  ): LineBasicMaterial | LineDashedMaterial {
    switch (kind) {
      case 'rapid':
        return new LineDashedMaterial({
          color: palette.rapid,
          dashSize: 3,
          gapSize: 2,
          transparent: true,
          opacity: 0.75,
        });
      case 'cut':
        return new LineBasicMaterial({
          color: palette.cut,
        });
      case 'geometry':
        return new LineBasicMaterial({
          color: palette.geometry,
        });
    }
  }

  private rebuildHighlight(): void {
    if (!this.workRoot) return;
    this.disposeHighlight();

    const target = this.currentHighlight;
    const data = this.currentScene;
    if (!target || !data) return;

    const coords: number[] = [];
    for (const layer of data.layers) {
      const refs = layer.sourceRefs;
      const pos = layer.positions;
      for (let i = 0; i < refs.length; i++) {
        if (sourceRefEquals(refs[i], target)) {
          const base = i * 6;
          coords.push(
            pos[base]!,
            pos[base + 1]!,
            pos[base + 2]!,
            pos[base + 3]!,
            pos[base + 4]!,
            pos[base + 5]!,
          );
        }
      }
    }

    if (coords.length === 0) return;

    const palette = THEME_PALETTES[this.theme];
    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute(new Float32Array(coords), 3));
    const mat = new LineBasicMaterial({
      color: palette.highlight,
      depthTest: false,
    });
    const line = new LineSegments(geom, mat);
    line.renderOrder = 10;
    this.workRoot.add(line);
    this.highlightLine = line;
  }

  // --- Picking / Raycasting ---

  private pickSourceAt(clientX: number, clientY: number): SourceRef | null {
    if (!this.renderer || !this.camera || !this.toolpathGroup) return null;
    if (this.toolpathGroup.children.length === 0) return null;

    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;

    const target = this.controls?.target ?? new Vector3();
    const dist = this.camera.position.distanceTo(target);
    this.raycaster.params.Line.threshold = Math.max(0.5, dist * 0.015);
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);

    const hits = this.raycaster.intersectObjects(this.toolpathGroup.children, false);
    for (const hit of hits) {
      const layerBuffer = hit.object.userData?.layerBuffer as RenderLayerBuffer | undefined;
      if (!layerBuffer || hit.index === undefined) continue;
      const segIdx = Math.floor(hit.index / 2);
      const ref = layerBuffer.sourceRefs[segIdx] ?? null;
      if (ref) return ref;
    }
    return null;
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.pointerDownPos = { x: event.clientX, y: event.clientY };
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (event.button !== 0 || !this.pointerDownPos) return;
    const dx = event.clientX - this.pointerDownPos.x;
    const dy = event.clientY - this.pointerDownPos.y;
    this.pointerDownPos = null;

    if (Math.hypot(dx, dy) > CLICK_DRAG_THRESHOLD_PX) return;
    if (this.selectHandlers.size === 0) return;

    const picked = this.pickSourceAt(event.clientX, event.clientY);
    for (const handler of this.selectHandlers) {
      handler(picked);
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.hoverHandlers.size === 0) return;
    // Skip hover picking while dragging the camera
    if (event.buttons !== 0) return;

    const picked = this.pickSourceAt(event.clientX, event.clientY);
    if (!sourceRefEquals(picked, this.lastHovered)) {
      this.lastHovered = picked;
      for (const handler of this.hoverHandlers) {
        handler(picked);
      }
    }
  };

  private readonly handlePointerLeave = (): void => {
    this.pointerDownPos = null;
    if (this.lastHovered !== null) {
      this.lastHovered = null;
      for (const handler of this.hoverHandlers) {
        handler(null);
      }
    }
  };

  // --- Resource disposal ---

  private disposeToolpaths(): void {
    if (!this.toolpathGroup) return;
    disposeGroupResources(this.toolpathGroup);
  }

  private disposeExecutedProgress(): void {
    if (!this.executedProgressLine) return;
    this.workRoot?.remove(this.executedProgressLine);
    this.executedProgressLine.geometry.dispose();
    if (Array.isArray(this.executedProgressLine.material)) {
      for (const mat of this.executedProgressLine.material) mat.dispose();
    } else {
      this.executedProgressLine.material.dispose();
    }
    this.executedProgressLine = null;
  }

  private disposeHighlight(): void {
    if (!this.highlightLine) return;
    this.workRoot?.remove(this.highlightLine);
    this.highlightLine.geometry.dispose();
    if (Array.isArray(this.highlightLine.material)) {
      for (const mat of this.highlightLine.material) mat.dispose();
    } else {
      this.highlightLine.material.dispose();
    }
    this.highlightLine = null;
  }

  private disposeStock(): void {
    if (!this.stockGroup) return;
    this.workRoot?.remove(this.stockGroup);
    disposeGroupResources(this.stockGroup);
    this.stockGroup = null;
  }

  private disposeBounds(): void {
    if (!this.boundsLine) return;
    this.workRoot?.remove(this.boundsLine);
    this.boundsLine.geometry.dispose();
    if (Array.isArray(this.boundsLine.material)) {
      for (const mat of this.boundsLine.material) mat.dispose();
    } else {
      this.boundsLine.material.dispose();
    }
    this.boundsLine = null;
  }

  private disposeGrid(): void {
    if (!this.gridHelper) return;
    this.workRoot?.remove(this.gridHelper);
    this.gridHelper.geometry.dispose();
    if (Array.isArray(this.gridHelper.material)) {
      for (const mat of this.gridHelper.material) mat.dispose();
    } else {
      this.gridHelper.material.dispose();
    }
    this.gridHelper = null;
  }

  private disposeAxesAndDatums(): void {
    if (this.axesGroup) {
      this.overlayRoot?.remove(this.axesGroup);
      disposeGroupResources(this.axesGroup);
      this.axesGroup = null;
    }
    if (this.datumGroup) {
      this.overlayRoot?.remove(this.datumGroup);
      disposeGroupResources(this.datumGroup);
      this.datumGroup = null;
    }
  }

  private disposeToolMarker(): void {
    if (!this.toolMarker) return;
    this.workRoot?.remove(this.toolMarker);
    disposeGroupResources(this.toolMarker);
    this.toolMarker = null;
  }
}
