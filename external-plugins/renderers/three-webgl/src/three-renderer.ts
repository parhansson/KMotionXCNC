import {
  AlwaysStencilFunc,
  AmbientLight,
  BackSide,
  Box3,
  BoxGeometry,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DecrementWrapStencilOp,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Float32BufferAttribute,
  FrontSide,
  Group,
  IncrementWrapStencilOp,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NotEqualStencilFunc,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  Quaternion,
  Raycaster,
  Scene,
  Sphere,
  SphereGeometry,
  Sprite,
  Uint32BufferAttribute,
  Vector2,
  Vector3,
  WebGLRenderer,
  ZeroStencilOp,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import type {
  IgmStock,
  IgmTool,
  KmxExternalPluginSdk,
  MoveKind,
  SourceRef,
} from '@kmxcnc/plugin-sdk';
import type {
  CameraPreset,
  CameraViewState,
  MachineBounds,
  MeshGeometryData,
  RenderLayerBuffer,
  RenderSceneData,
  ScreenPoint,
  ToolpathRenderer,
  Vec3,
  ViewerClipPlane,
  ViewerCoordinateSystem,
  ViewerDatumInfo,
  ViewerFixtureRenderOptions,
  ViewerReferenceModelOptions,
  ViewerTheme,
} from '@kmxcnc/viewer-3d';
import type {
  ToolMeshPart,
  ViewerAppearanceConfig,
  ViewerGridSpec,
  ViewerLightingConfig,
  ViewerLineStyle,
  ViewerThemePalette,
} from '@kmxcnc/viewer-3d/theme';

type ThemePalette = ViewerThemePalette;

const CLICK_DRAG_THRESHOLD_PX = 5;

export interface ThreeRendererBackend {
  readonly domElement: HTMLCanvasElement;
  setPixelRatio(ratio: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  localClippingEnabled?: boolean;
  render(scene: Scene, camera: PerspectiveCamera): void;
  dispose(): void;
  /** Optional async initialization (required by Three.js WebGPURenderer before first render). */
  init?: () => Promise<unknown>;
}

export interface ThreeToolpathRendererOptions {
  theme?: ViewerTheme;
  /** Optional host-injected color palette (defaults to `VIEWER_THEME_PALETTES[theme]`). */
  palette?: ViewerThemePalette;
  /** Optional host-injected workshop lighting & PBR material config. */
  lighting?: ViewerLightingConfig;
  /** Optional host-injected toolpath line style. */
  lineStyle?: ViewerLineStyle;
  antialias?: boolean;
  /** Optional custom Three.js backend factory (e.g. `WebGPURenderer` from an external renderer plugin). */
  createBackend?: (opts: { antialias: boolean }) => ThreeRendererBackend;
  /** Optional callback invoked if async backend initialization fails. */
  onBackendError?: (err: Error) => void;
  /** Host-injected external plugin SDK providing theme/grid/tool helpers without bundling core. */
  sdk?: KmxExternalPluginSdk;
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

/**
 * Three.js implementation of ToolpathRenderer with Z-up CNC coordinates,
 * on-demand rendering, work-envelope wireframe, 3D stock & cut simulation mesh,
 * realistic 3D tool geometry, executed progress overlay, and bidirectional
 * SourceRef raycast picking.
 */
export class ThreeToolpathRenderer implements ToolpathRenderer {
  readonly supportsCadEdges = true;
  readonly supportsCadWireframe = true;
  private referenceLinesOnly = false;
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
  private gridGroup: Group | null = null;
  private axesGroup: Group | null = null;
  private datumGroup: Group | null = null;
  private toolMarker: Group | null = null;
  private stockGroup: Group | null = null;
  private referenceGroup: Group | null = null;
  private fixtureGroup: Group | null = null;
  private kinematicsLinksLine: LineSegments | null = null;

  private theme: ViewerTheme;
  private readonly sdk?: KmxExternalPluginSdk;
  private paletteOverride: ViewerThemePalette | null;
  private lightingConfig: ViewerLightingConfig;
  private lineStyleConfig: ViewerLineStyle;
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
  private currentReferenceMesh: MeshGeometryData | null = null;
  private currentEdgeLines?: ViewerReferenceModelOptions['edgeLines'];
  private currentReferenceOpacity = 0.45;
  private currentFixtureMesh: MeshGeometryData | null = null;
  private currentFixtureCollisionMesh: MeshGeometryData | null = null;
  private currentFixtureOpacity = 0.84;
  private currentFixtureHasCollision = false;
  private currentSelectedFaceId: number | null = null;
  private currentStockOpacity: number | null = null;
  private currentClipPlane: ViewerClipPlane | null = null;
  private threeClipPlane: Plane | null = null;
  private clipCapMesh: Mesh | null = null;
  private clipStencilBackMesh: Mesh | null = null;
  private clipStencilFrontMesh: Mesh | null = null;
  private currentTool: IgmTool | null = null;
  private currentToolMesh: MeshGeometryData | null = null;
  private currentExecutedProgress: number | null = null;
  private lastHovered: SourceRef | null = null;

  private readonly selectHandlers = new Set<(source: SourceRef | null) => void>();
  private readonly selectFaceHandlers = new Set<(faceId: number | null) => void>();
  private readonly hoverHandlers = new Set<(source: SourceRef | null) => void>();
  private readonly cameraChangeHandlers = new Set<() => void>();

  private readonly raycaster = new Raycaster();
  private readonly pointerNdc = new Vector2();
  private pointerDownPos: { x: number; y: number } | null = null;

  private rafId: number | null = null;
  private mounted = false;

  constructor(options?: ThreeToolpathRendererOptions) {
    this.sdk = options?.sdk;
    this.theme = options?.theme ?? 'dark';
    this.paletteOverride = options?.palette ?? null;
    this.lightingConfig =
      options?.lighting ??
      (this.sdk?.viewer3d?.lighting as ViewerLightingConfig | undefined) ?? {
        ambient: { color: 0xffffff, intensity: 0.65 },
        keyLight: { color: 0xffffff, intensity: 0.95, position: [180, -180, 320] as const },
        fillLight: { color: 0xdbeafe, intensity: 0.45, position: [-160, 200, 120] as const },
        stockSolidMaterial: { metalness: 0.45, roughness: 0.42 },
        stockPreviewMaterial: { metalness: 0.2, roughness: 0.5, opacity: 0.18 },
        toolMaterial: { metalness: 0.5, roughness: 0.3 },
      };
    this.lineStyleConfig =
      options?.lineStyle ??
      (this.sdk?.viewer3d?.lineStyle as ViewerLineStyle | undefined) ?? {
        rapidOpacity: 0.75,
        rapidWidthPx: 0.6,
        cutWidthPx: 0.75,
        geometryWidthPx: 0.75,
        highlightWidthPx: 1.6,
        rapidDashPx: 6,
      };
    this.antialias = options?.antialias ?? true;
    this.createBackend = options?.createBackend;
    this.onBackendError = options?.onBackendError;
  }

  private isSameSourceRef(a: SourceRef | null | undefined, b: SourceRef | null | undefined): boolean {
    if (this.sdk?.igm?.sourceRefEquals) {
      return this.sdk.igm.sourceRefEquals(a, b);
    }
    if (a === b) return true;
    if (!a || !b) return false;
    return a.line === b.line && a.key === b.key && a.source === b.source;
  }

  private getActivePalette(): ThemePalette {
    if (this.paletteOverride) return this.paletteOverride;
    const palettes = this.sdk?.viewer3d?.themePalettes as
      | Record<ViewerTheme, ViewerThemePalette>
      | undefined;
    if (palettes?.[this.theme]) return palettes[this.theme];
    return {
      background: 0x0f172a,
      gridPrimary: 0x334155,
      gridSecondary: 0x1e293b,
      bounds: 0x475569,
      rapid: 0xf59e0b,
      cut: 0x22d3ee,
      geometry: 0xa78bfa,
      highlight: 0xf43f5e,
      cadEdge: 0x0f172a,
      executed: 0x10b981,
      tool: 0x10b981,
      toolShank: 0xcbd5e1,
      toolCrosshair: 0x34d399,
      stockSolid: 0x94a3b8,
      stockTranslucent: 0x38bdf8,
      stockWire: 0x64748b,
      stockCollision: 0xfa292e,
      referenceModel: 0x22c55e,
    };
  }

  mount(container: HTMLElement): void {
    if (this.mounted) {
      this.unmount();
    }
    this.container = container;
    this.mounted = true;

    const palette = this.getActivePalette();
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
          stencil: true,
          powerPreference: 'high-performance',
        });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.localClippingEnabled = true;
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

    // Shared ambient + key + fill directional lighting for crisp machined stock & 3D tools
    const ambient = new AmbientLight(
      this.lightingConfig.ambient.color,
      this.lightingConfig.ambient.intensity,
    );
    const keyLight = new DirectionalLight(
      this.lightingConfig.keyLight.color,
      this.lightingConfig.keyLight.intensity,
    );
    keyLight.position.set(...this.lightingConfig.keyLight.position);
    const fillLight = new DirectionalLight(
      this.lightingConfig.fillLight.color,
      this.lightingConfig.fillLight.intensity,
    );
    fillLight.position.set(...this.lightingConfig.fillLight.position);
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
    this.rebuildReferenceModel();
    this.rebuildFixtureModel();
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
    this.disposeReferenceModel();
    this.disposeFixtureModel();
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
      this.syncThreeClipPlane();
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
    if (this.isSameSourceRef(this.currentHighlight, source)) return;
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

  setReferenceModel(
    mesh: MeshGeometryData | null,
    options?: ViewerReferenceModelOptions,
  ): void {
    this.currentReferenceMesh = mesh;
    this.currentEdgeLines = options?.edgeLines;
    this.referenceLinesOnly = options?.linesOnly === true;
    if (options?.opacity !== undefined) {
      this.currentReferenceOpacity = Math.max(0.05, Math.min(1, options.opacity));
    }
    this.currentSelectedFaceId =
      options?.selectedFaceId !== undefined ? options.selectedFaceId : null;
    if (this.mounted) {
      this.rebuildReferenceModel();
      this.requestRender();
    }
  }

  setFixtureMesh(
    mesh: MeshGeometryData | null,
    options?: ViewerFixtureRenderOptions,
  ): void {
    this.currentFixtureMesh = mesh;
    this.currentFixtureCollisionMesh = options?.collisionMesh ?? null;
    if (options?.opacity !== undefined) {
      this.currentFixtureOpacity = Math.max(0.1, Math.min(1, options.opacity));
    }
    this.currentFixtureHasCollision = Boolean(options?.hasCollision);
    if (this.mounted) {
      this.rebuildFixtureModel();
      this.requestRender();
    }
  }

  setStockOpacity(opacity: number): void {
    this.currentStockOpacity = Math.max(0.1, Math.min(1, opacity));
    if (this.mounted) {
      this.rebuildStock();
      this.requestRender();
    }
  }

  setClipPlane(plane: ViewerClipPlane | null): void {
    this.currentClipPlane = plane ? { ...plane } : null;
    this.syncThreeClipPlane();
    this.applyClipPlaneToStock();
    this.requestRender();
  }

  private syncThreeClipPlane(): void {
    const plane = this.currentClipPlane;
    if (!plane) {
      this.threeClipPlane = null;
      return;
    }
    const sign = plane.flip ? 1 : -1;
    const nx = plane.axis === 'X' ? sign * this.currentCoordinateSystem.xDir : 0;
    const ny = plane.axis === 'Y' ? sign * this.currentCoordinateSystem.yDir : 0;
    const nz = plane.axis === 'Z' ? sign * this.currentCoordinateSystem.zDir : 0;
    const constant = -sign * plane.positionMm;
    if (!this.threeClipPlane) {
      this.threeClipPlane = new Plane(new Vector3(nx, ny, nz), constant);
    } else {
      this.threeClipPlane.normal.set(nx, ny, nz);
      this.threeClipPlane.constant = constant;
    }
  }

  private positionClipCapMesh(capMesh: Mesh): void {
    const plane = this.currentClipPlane;
    if (!plane) return;
    const sign = plane.flip ? 1 : -1;
    const localNormal = new Vector3(
      plane.axis === 'X' ? sign : 0,
      plane.axis === 'Y' ? sign : 0,
      plane.axis === 'Z' ? sign : 0,
    );
    capMesh.position.set(
      plane.axis === 'X' ? plane.positionMm : 0,
      plane.axis === 'Y' ? plane.positionMm : 0,
      plane.axis === 'Z' ? plane.positionMm : 0,
    );
    capMesh.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), localNormal);
  }

  private applyClipPlaneToStock(): void {
    const planes = this.threeClipPlane ? [this.threeClipPlane] : [];
    const active = Boolean(this.threeClipPlane);
    if (this.referenceGroup) {
      this.referenceGroup.traverse((obj) => {
        if (obj instanceof Mesh && (obj.material instanceof MeshStandardMaterial || obj.material instanceof LineMaterial)) {
          obj.material.clippingPlanes = planes;
          obj.material.needsUpdate = true;
        }
      });
    }
    if (!this.stockGroup) return;
    this.stockGroup.traverse((obj) => {
      if (obj === this.clipCapMesh || obj === this.clipStencilBackMesh || obj === this.clipStencilFrontMesh) {
        return;
      }
      if (obj instanceof Mesh && obj.material instanceof MeshStandardMaterial) {
        obj.material.clippingPlanes = planes;
        obj.material.needsUpdate = true;
      }
    });
    if (this.clipStencilBackMesh && this.clipStencilFrontMesh && this.clipCapMesh) {
      this.clipStencilBackMesh.visible = active;
      this.clipStencilFrontMesh.visible = active;
      this.clipCapMesh.visible = active;
      const bm = this.clipStencilBackMesh.material as MeshBasicMaterial;
      const fm = this.clipStencilFrontMesh.material as MeshBasicMaterial;
      bm.clippingPlanes = planes;
      bm.needsUpdate = true;
      fm.clippingPlanes = planes;
      fm.needsUpdate = true;
      if (active) {
        this.positionClipCapMesh(this.clipCapMesh);
      }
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

  setTheme(theme: ViewerTheme, palette?: ViewerThemePalette): void {
    const nextPalette = palette ?? null;
    if (this.theme === theme && this.paletteOverride === nextPalette) return;
    this.theme = theme;
    this.paletteOverride = nextPalette;
    this.applyThemeToScene();
  }

  setAppearance(appearance: Partial<ViewerAppearanceConfig>): void {
    if (appearance.palette) this.paletteOverride = appearance.palette;
    if (appearance.lighting) this.lightingConfig = appearance.lighting;
    if (appearance.lineStyle) this.lineStyleConfig = appearance.lineStyle;
    this.applyThemeToScene();
  }

  private applyThemeToScene(): void {
    if (!this.mounted || !this.scene) return;
    const palette = this.getActivePalette();
    this.scene.background = new Color(palette.background);
    this.rebuildGridAndBounds();
    this.rebuildAxesAndDatums();
    this.rebuildStock();
    this.rebuildReferenceModel();
    this.rebuildFixtureModel();
    this.rebuildToolMarker();
    if (this.currentScene) {
      this.rebuildToolpaths(this.currentScene);
      this.rebuildExecutedProgress();
      this.rebuildHighlight();
    }
    this.requestRender();
  }

  getCameraState(): CameraViewState | null {
    if (!this.camera || !this.controls) return null;
    return {
      position: {
        x: this.camera.position.x,
        y: this.camera.position.y,
        z: this.camera.position.z,
      },
      target: {
        x: this.controls.target.x,
        y: this.controls.target.y,
        z: this.controls.target.z,
      },
    };
  }

  setCameraState(state: CameraViewState): void {
    if (!this.camera || !this.controls) return;
    this.camera.position.set(state.position.x, state.position.y, state.position.z);
    this.controls.target.set(state.target.x, state.target.y, state.target.z);
    this.controls.update();
    this.requestRender();
  }

  projectToScreen(pos: Vec3): ScreenPoint | null {
    if (!this.camera || !this.renderer) return null;
    const width = this.renderer.domElement.clientWidth || 0;
    const height = this.renderer.domElement.clientHeight || 0;
    if (width <= 0 || height <= 0) return null;
    const v = new Vector3(
      pos.x * this.currentCoordinateSystem.xDir,
      pos.y * this.currentCoordinateSystem.yDir,
      pos.z * this.currentCoordinateSystem.zDir,
    );
    v.project(this.camera);
    return {
      x: (v.x * 0.5 + 0.5) * width,
      y: (-v.y * 0.5 + 0.5) * height,
      visible: v.z >= -1 && v.z <= 1,
    };
  }

  onCameraChange(handler: () => void): () => void {
    this.cameraChangeHandlers.add(handler);
    return () => {
      this.cameraChangeHandlers.delete(handler);
    };
  }

  onSelectFace(handler: (faceId: number | null) => void): () => void {
    this.selectFaceHandlers.add(handler);
    return () => {
      this.selectFaceHandlers.delete(handler);
    };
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
    for (const handler of this.cameraChangeHandlers) {
      handler();
    }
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

    const palette = this.getActivePalette();
    const bounds = this.currentBounds;
    const m0 = this.currentDatumInfo.machineZeroInWork;
    if (bounds) {
      const sizeX = Math.max(bounds.maxX - bounds.minX, 1);
      const sizeY = Math.max(bounds.maxY - bounds.minY, 1);
      const sizeZ = Math.max(bounds.maxZ - bounds.minZ, 1);
      const bCenterX = (bounds.minX + bounds.maxX) / 2 + m0.x;
      const bCenterY = (bounds.minY + bounds.maxY) / 2 + m0.y;
      const bCenterZ = (bounds.minZ + bounds.maxZ) / 2 + m0.z;

      const boxGeom = new BoxGeometry(sizeX, sizeY, sizeZ);
      const edgesGeom = new EdgesGeometry(boxGeom);
      boxGeom.dispose();

      const boundsMat = new LineBasicMaterial({
        color: palette.bounds,
        transparent: true,
        opacity: 0.6,
      });
      const boundsLine = new LineSegments(edgesGeom, boundsMat);
      boundsLine.position.set(bCenterX, bCenterY, bCenterZ);
      this.workRoot.add(boundsLine);
      this.boundsLine = boundsLine;
    }

    const spec: ViewerGridSpec = this.sdk?.viewer3d?.computeViewerGridSpec
      ? (this.sdk.viewer3d.computeViewerGridSpec(
          bounds,
          this.currentDatumInfo,
          this.currentCoordinateSystem,
        ) as ViewerGridSpec)
      : {
          plane: this.currentCoordinateSystem.primaryPlane === 'XZ' ? 'XZ' : 'XY',
          centerX: 0,
          centerY: 0,
          centerZ: 0,
          halfExtent: 200,
          step: 10,
          majorStep: 50,
        };
    const majorCoords: number[] = [];
    const minorCoords: number[] = [];
    const c1 = spec.centerX;
    const c2 = spec.plane === 'XZ' ? spec.centerZ : spec.centerY;
    const min1 = c1 - spec.halfExtent;
    const max1 = c1 + spec.halfExtent;
    const min2 = c2 - spec.halfExtent;
    const max2 = c2 + spec.halfExtent;

    const pushSeg = (target: number[], a1: number, a2: number, b1: number, b2: number) => {
      if (spec.plane === 'XZ') {
        target.push(a1, 0, a2, b1, 0, b2);
      } else {
        target.push(a1, a2, 0, b1, b2, 0);
      }
    };

    for (let v = min1; v <= max1 + 1e-6; v += spec.step) {
      const rounded = Math.round(v);
      const target = Math.abs(rounded % spec.majorStep) < 1e-6 ? majorCoords : minorCoords;
      pushSeg(target, rounded, min2, rounded, max2);
    }
    for (let v = min2; v <= max2 + 1e-6; v += spec.step) {
      const rounded = Math.round(v);
      const target = Math.abs(rounded % spec.majorStep) < 1e-6 ? majorCoords : minorCoords;
      pushSeg(target, min1, rounded, max1, rounded);
    }

    const gridGroup = new Group();
    gridGroup.name = 'grid';
    if (minorCoords.length > 0) {
      const minorGeom = new BufferGeometry();
      minorGeom.setAttribute('position', new Float32BufferAttribute(minorCoords, 3));
      const minorMat = new LineBasicMaterial({
        color: palette.gridSecondary,
        transparent: true,
        opacity: 0.65,
      });
      gridGroup.add(new LineSegments(minorGeom, minorMat));
    }
    if (majorCoords.length > 0) {
      const majorGeom = new BufferGeometry();
      majorGeom.setAttribute('position', new Float32BufferAttribute(majorCoords, 3));
      const majorMat = new LineBasicMaterial({
        color: palette.gridPrimary,
        transparent: true,
        opacity: 0.8,
      });
      gridGroup.add(new LineSegments(majorGeom, majorMat));
    }
    this.workRoot.add(gridGroup);
    this.gridGroup = gridGroup;
  }

  private rebuildAxesAndDatums(): void {
    if (!this.overlayRoot) return;
    this.disposeAxesAndDatums();

    const { xDir, yDir, zDir } = this.currentCoordinateSystem;

    // Build axes triad in normalized unit scale (scaled in renderFrame to constant ~48px on screen)
    const posLen = 1.0;
    const negLen = 0.42;
    const coneLen = 0.18;
    const coneRad = 0.055;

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
    }

    this.overlayRoot.add(axesGroup);
    this.axesGroup = axesGroup;

    // Dashed offset vector line connecting Machine Zero (G53) -> Work Zero (G54)
    // (Crisp text badges & datum reticles are rendered by the shared host HTML overlay)
    if (this.currentDatumInfo.visible !== false) {
      const m0Disp = this.toDisplayVec3(this.currentDatumInfo.machineZeroInWork);
      const workDisp = new Vector3(0, 0, 0);
      const sepDist = m0Disp.distanceTo(workDisp);
      if (sepDist >= 0.5) {
        const datumGroup = new Group();
        datumGroup.name = 'datum-markers';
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
        this.overlayRoot.add(datumGroup);
        this.datumGroup = datumGroup;
      }
    }
  }

  private rebuildStock(): void {
    if (!this.workRoot) return;
    this.disposeStock();

    this.clipCapMesh = null;
    this.clipStencilBackMesh = null;
    this.clipStencilFrontMesh = null;

    const stock = this.currentStock;
    const meshData = this.currentStockMesh;
    if (!stock && !meshData) return;

    const palette = this.getActivePalette();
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

      const solidOpacity = this.currentStockOpacity ?? 1;
      const isTransparent = solidOpacity < 0.99;
      const mat = new MeshStandardMaterial({
        color: palette.stockSolid,
        metalness: this.lightingConfig.stockSolidMaterial.metalness,
        roughness: this.lightingConfig.stockSolidMaterial.roughness,
        transparent: isTransparent,
        opacity: solidOpacity,
        depthWrite: !isTransparent,
        side: meshSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const mesh = new Mesh(geom, mat);
      if (this.threeClipPlane) {
        mat.clippingPlanes = [this.threeClipPlane];
      }
      if (stock?.type === 'mesh' && stock.offset) {
        mesh.position.set(stock.offset.x, stock.offset.y, stock.offset.z);
      }
      group.add(mesh);

      // Stencil solid cross-section cap meshes (shared BufferGeometry, 0 extra geometry memory!)
      const activePlanes = this.threeClipPlane ? [this.threeClipPlane] : [];
      const backStencilMat = new MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: false,
        side: BackSide,
        clippingPlanes: activePlanes,
        stencilWrite: true,
        stencilFunc: AlwaysStencilFunc,
        stencilFail: IncrementWrapStencilOp,
        stencilZFail: IncrementWrapStencilOp,
        stencilZPass: IncrementWrapStencilOp,
      });
      const frontStencilMat = new MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: false,
        side: FrontSide,
        clippingPlanes: activePlanes,
        stencilWrite: true,
        stencilFunc: AlwaysStencilFunc,
        stencilFail: DecrementWrapStencilOp,
        stencilZFail: DecrementWrapStencilOp,
        stencilZPass: DecrementWrapStencilOp,
      });
      const backStencil = new Mesh(geom, backStencilMat);
      const frontStencil = new Mesh(geom, frontStencilMat);
      backStencil.position.copy(mesh.position);
      frontStencil.position.copy(mesh.position);
      backStencil.renderOrder = 1;
      frontStencil.renderOrder = 1;
      backStencil.visible = Boolean(this.threeClipPlane);
      frontStencil.visible = Boolean(this.threeClipPlane);
      group.add(backStencil);
      group.add(frontStencil);
      this.clipStencilBackMesh = backStencil;
      this.clipStencilFrontMesh = frontStencil;

      const capGeom = new PlaneGeometry(4000, 4000);
      const capMat = new MeshStandardMaterial({
        color: new Color(palette.stockSolid).multiplyScalar(0.82),
        roughness: 0.5,
        metalness: 0.35,
        transparent: isTransparent,
        opacity: solidOpacity,
        depthWrite: !isTransparent,
        side: DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: NotEqualStencilFunc,
        stencilFail: ZeroStencilOp,
        stencilZFail: ZeroStencilOp,
        stencilZPass: ZeroStencilOp,
      });
      const capMesh = new Mesh(capGeom, capMat);
      capMesh.renderOrder = 2;
      capMesh.visible = Boolean(this.threeClipPlane);
      if (this.threeClipPlane) {
        this.positionClipCapMesh(capMesh);
      }
      group.add(capMesh);
      this.clipCapMesh = capMesh;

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

      const previewOpacity = this.currentStockOpacity ?? 0.18;
      const boxGeom = new BoxGeometry(sizeX, sizeY, sizeZ);
      const boxMat = new MeshStandardMaterial({
        color: palette.stockTranslucent,
        transparent: previewOpacity < 0.99,
        opacity: previewOpacity,
        roughness: 0.5,
        metalness: 0.2,
        side: meshSide,
        depthWrite: previewOpacity >= 0.99,
      });
      const solidBox = new Mesh(boxGeom, boxMat);
      if (this.threeClipPlane) {
        boxMat.clippingPlanes = [this.threeClipPlane];
      }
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

      const cylPreviewOpacity = this.currentStockOpacity ?? 0.18;
      const cylMat = new MeshStandardMaterial({
        color: palette.stockTranslucent,
        transparent: cylPreviewOpacity < 0.99,
        opacity: cylPreviewOpacity,
        roughness: 0.5,
        metalness: 0.2,
        side: meshSide,
        depthWrite: cylPreviewOpacity >= 0.99,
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

  private disposeReferenceModel(): void {
    if (!this.referenceGroup) return;
    disposeGroupResources(this.referenceGroup);
    this.workRoot?.remove(this.referenceGroup);
    this.referenceGroup = null;
  }

  private rebuildReferenceModel(): void {
    if (!this.workRoot) return;
    this.disposeReferenceModel();
    this.disposeFixtureModel();

    const meshData = this.currentReferenceMesh;
    if (!meshData || meshData.positions.length === 0) return;

    const palette = this.getActivePalette();
    const meshSide = this.isLeftHanded() ? DoubleSide : FrontSide;
    const group = new Group();
    group.name = 'reference-model';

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

    const opacity = this.currentReferenceOpacity;
    const isTransparent = !this.referenceLinesOnly && opacity < 0.99;
    const mat = new MeshStandardMaterial({
      colorWrite: !this.referenceLinesOnly,
      color: palette.referenceModel,
      metalness: 0.25,
      roughness: 0.45,
      transparent: isTransparent,
      opacity,
      depthWrite: !isTransparent,
      side: meshSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    if (this.threeClipPlane) {
      mat.clippingPlanes = [this.threeClipPlane];
    }

    const mesh = new Mesh(geom, mat);
    group.add(mesh);

    // Optional highlighted B-Rep face overlay
    const submesh = !this.referenceLinesOnly && this.sdk?.viewer3d?.extractFaceSubmesh
      ? (this.sdk.viewer3d.extractFaceSubmesh(
          meshData,
          this.currentSelectedFaceId,
        ) as MeshGeometryData | null)
      : null;
    if (submesh && submesh.positions.length >= 9) {
      const selGeom = new BufferGeometry();
      selGeom.setAttribute('position', new Float32BufferAttribute(submesh.positions, 3));
      if (submesh.normals.length === submesh.positions.length) {
        selGeom.setAttribute('normal', new Float32BufferAttribute(submesh.normals, 3));
      } else {
        selGeom.computeVertexNormals();
      }
      const selMat = new MeshStandardMaterial({
        color: palette.highlight,
        metalness: 0.15,
        roughness: 0.35,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
        side: DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      if (this.threeClipPlane) {
        selMat.clippingPlanes = [this.threeClipPlane];
      }
      group.add(new Mesh(selGeom, selMat));
    }

    // After translucent surfaces, populate depth for hidden-line removal.
    if (isTransparent && this.currentEdgeLines) {
      const depth = mat.clone();
      depth.colorWrite = false;
      depth.depthWrite = true;
      const occluder = new Mesh(geom, depth);
      occluder.renderOrder = 1;
      group.add(occluder);
    }

    // Wide lines use screen-space triangles (WebGL lineWidth is often fixed
    // at 1). Keep depth testing, including against other solids and fixtures.
    for (const kind of ['normal', 'selected'] as const) {
      const positions = this.currentEdgeLines?.[kind];
      if (!positions?.length) continue;
      const selected = kind === 'selected';
      const lines = new LineSegments2(new LineSegmentsGeometry().setPositions(positions), new LineMaterial({
        color: selected ? palette.highlight : this.referenceLinesOnly ? palette.geometry : palette.cadEdge,
        ...(this.sdk?.viewer3d?.cadEdgeWidthPx && { linewidth: this.sdk.viewer3d.cadEdgeWidthPx[kind] }),
        transparent: true,
        opacity,
        depthTest: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -3,
        clippingPlanes: this.threeClipPlane ? [this.threeClipPlane] : [],
      }));
      lines.renderOrder = selected ? 3 : 2;
      group.add(lines);
    }

    this.workRoot.add(group);
    this.referenceGroup = group;
  }

  private disposeFixtureModel(): void {
    if (!this.fixtureGroup) return;
    disposeGroupResources(this.fixtureGroup);
    this.workRoot?.remove(this.fixtureGroup);
    this.fixtureGroup = null;
  }

  private rebuildFixtureModel(): void {
    if (!this.workRoot) return;
    this.disposeFixtureModel();
    const meshData = this.currentFixtureMesh;
    if (!meshData || meshData.positions.length < 9) return;

    const group = new Group();
    group.name = 'fixture-model';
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
    const hasLocalizedOverlay =
      this.currentFixtureCollisionMesh !== null &&
      this.currentFixtureCollisionMesh.positions.length >= 9;
    const mat = new MeshStandardMaterial({
      color: this.currentFixtureHasCollision && !hasLocalizedOverlay ? 0xdc2626 : 0x475569,
      metalness: 0.45,
      roughness: 0.55,
      transparent: this.currentFixtureOpacity < 0.99,
      opacity: this.currentFixtureOpacity,
      side: this.isLeftHanded() ? DoubleSide : FrontSide,
    });
    group.add(new Mesh(geom, mat));

    if (hasLocalizedOverlay && this.currentFixtureCollisionMesh) {
      const colData = this.currentFixtureCollisionMesh;
      const colGeom = new BufferGeometry();
      colGeom.setAttribute('position', new Float32BufferAttribute(colData.positions, 3));
      if (colData.normals.length === colData.positions.length) {
        colGeom.setAttribute('normal', new Float32BufferAttribute(colData.normals, 3));
      } else {
        colGeom.computeVertexNormals();
      }
      if (colData.indices && colData.indices.length > 0) {
        colGeom.setIndex(new Uint32BufferAttribute(colData.indices, 1));
      }
      const colMat = new MeshStandardMaterial({
        color: 0xef4444,
        metalness: 0.15,
        roughness: 0.38,
        transparent: true,
        opacity: 0.94,
        side: this.isLeftHanded() ? DoubleSide : FrontSide,
      });
      group.add(new Mesh(colGeom, colMat));
    }
    this.workRoot.add(group);
    this.fixtureGroup = group;
  }

  private rebuildToolMarker(): void {
    if (!this.workRoot) return;
    this.disposeToolMarker();

    const palette = this.getActivePalette();
    const meshSide = this.isLeftHanded() ? DoubleSide : FrontSide;
    const group = new Group();
    group.name = 'tool-marker';

    const parts: ToolMeshPart[] = this.sdk?.viewer3d?.buildToolRenderParts
      ? (this.sdk.viewer3d.buildToolRenderParts(
          this.currentTool,
          this.currentToolMesh,
        ) as ToolMeshPart[])
      : [];
    for (const part of parts) {
      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(part.mesh.positions, 3));
      if (part.mesh.normals.length === part.mesh.positions.length) {
        geom.setAttribute('normal', new Float32BufferAttribute(part.mesh.normals, 3));
      } else {
        geom.computeVertexNormals();
      }
      if (part.mesh.indices && part.mesh.indices.length > 0) {
        geom.setIndex(new Uint32BufferAttribute(part.mesh.indices, 1));
      }

      const mat =
        part.role === 'laser'
          ? new MeshStandardMaterial({
              color: 0xef4444,
              emissive: 0xdc2626,
              emissiveIntensity: 0.6,
              transparent: true,
              opacity: 0.6,
              roughness: 0.2,
              side: meshSide,
            })
          : part.role === 'holder'
            ? new MeshStandardMaterial({
                color: 0x334155,
                roughness: 0.32,
                metalness: 0.78,
                side: meshSide,
              })
            : part.role === 'shank'
              ? new MeshStandardMaterial({
                  color: palette.toolShank,
                  roughness: 0.35,
                  metalness: 0.65,
                  side: meshSide,
                })
              : new MeshStandardMaterial({
                  color: palette.tool,
                  roughness: this.lightingConfig.toolMaterial.roughness,
                  metalness: this.lightingConfig.toolMaterial.metalness,
                  side: meshSide,
                });

      group.add(new Mesh(geom, mat));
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

    const palette = this.getActivePalette();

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
        if (layer.kind === 'cut') {
          const floatCount = take * 6;
          chunks.push(layer.positions.subarray(0, floatCount));
          totalFloats += floatCount;
        }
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

    const palette = this.getActivePalette();
    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute(merged, 3));
    const mat = new LineBasicMaterial({
      color: palette.executed,
      depthTest: true,
      depthWrite: false,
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
          opacity: this.lineStyleConfig.rapidOpacity,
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
        if (this.isSameSourceRef(refs[i], target)) {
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

    const palette = this.getActivePalette();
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

  private pickFaceAt(clientX: number, clientY: number): number | null {
    const picker = this.sdk?.viewer3d?.pickReferenceMeshFace;
    if (!picker || !this.renderer || !this.camera || !this.currentReferenceMesh?.faceIds) {
      return null;
    }
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);

    const { xDir, yDir, zDir } = this.currentCoordinateSystem;
    const o = this.raycaster.ray.origin;
    const d = this.raycaster.ray.direction;
    const hit = picker(
      this.currentReferenceMesh,
      { x: o.x * xDir, y: o.y * yDir, z: o.z * zDir },
      { x: d.x * xDir, y: d.y * yDir, z: d.z * zDir },
    );
    return hit ? hit.faceId : null;
  }

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (event.button !== 0 || !this.pointerDownPos) return;
    const dx = event.clientX - this.pointerDownPos.x;
    const dy = event.clientY - this.pointerDownPos.y;
    this.pointerDownPos = null;

    if (Math.hypot(dx, dy) > CLICK_DRAG_THRESHOLD_PX) return;

    if (this.selectFaceHandlers.size > 0 && this.currentReferenceMesh?.faceIds) {
      const pickedFace = this.pickFaceAt(event.clientX, event.clientY);
      for (const handler of this.selectFaceHandlers) {
        handler(pickedFace);
      }
    }

    if (this.selectHandlers.size > 0) {
      const picked = this.pickSourceAt(event.clientX, event.clientY);
      for (const handler of this.selectHandlers) {
        handler(picked);
      }
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.hoverHandlers.size === 0) return;
    // Skip hover picking while dragging the camera
    if (event.buttons !== 0) return;

    const picked = this.pickSourceAt(event.clientX, event.clientY);
    if (!this.isSameSourceRef(picked, this.lastHovered)) {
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
    if (!this.gridGroup) return;
    this.workRoot?.remove(this.gridGroup);
    disposeGroupResources(this.gridGroup);
    this.gridGroup = null;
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
