import {
  AmbientLight,
  AxesHelper,
  Box3,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SphereGeometry,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { IgmTool, MeshGeometryData, ViewerTheme } from './types';

interface PreviewPalette {
  background: number;
  gridMajor: number;
  gridMinor: number;
  toolTip: number;
  toolShank: number;
  collet: number;
  crosshair: number;
}

const PREVIEW_PALETTES: Record<ViewerTheme, PreviewPalette> = {
  dark: {
    background: 0x0b101b,
    gridMajor: 0x334155,
    gridMinor: 0x1e293b,
    toolTip: 0xf59e0b,
    toolShank: 0x94a3b8,
    collet: 0x475569,
    crosshair: 0x38bdf8,
  },
  light: {
    background: 0xf1f5f9,
    gridMajor: 0x94a3b8,
    gridMinor: 0xcbd5e1,
    toolTip: 0xd97706,
    toolShank: 0x64748b,
    collet: 0x334155,
    crosshair: 0x0284c7,
  },
};

function disposeGroupResources(group: Group | null): void {
  if (!group) return;
  group.traverse((obj) => {
    const meshOrLine = obj as {
      geometry?: BufferGeometry;
      material?: { dispose: () => void } | Array<{ dispose: () => void }>;
    };
    meshOrLine.geometry?.dispose();
    if (Array.isArray(meshOrLine.material)) {
      for (const m of meshOrLine.material) m.dispose();
    } else {
      meshOrLine.material?.dispose();
    }
  });
}

/**
 * Lightweight standalone Three.js Z-up 3D preview for inspecting a single `IgmTool`
 * (parametric geometry or loaded `.wrl`/`.stl`/`.3mf`/`.obj` mesh) in the Settings → Tools tab.
 */
export class ToolPreviewRenderer {
  private container: HTMLElement | null = null;
  private renderer: WebGLRenderer | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private controls: OrbitControls | null = null;
  private gridHelper: GridHelper | null = null;
  private axesHelper: AxesHelper | null = null;
  private toolGroup: Group | null = null;

  private theme: ViewerTheme;
  private currentTool: IgmTool | null = null;
  private currentMesh: MeshGeometryData | null = null;
  private rafId: number | null = null;
  private mounted = false;

  constructor(options?: { theme?: ViewerTheme }) {
    this.theme = options?.theme ?? 'dark';
  }

  mount(container: HTMLElement): void {
    if (this.mounted) {
      this.unmount();
    }
    this.container = container;
    this.mounted = true;

    const palette = PREVIEW_PALETTES[this.theme];
    const width = Math.max(container.clientWidth || 320, 1);
    const height = Math.max(container.clientHeight || 260, 1);

    const scene = new Scene();
    scene.background = new Color(palette.background);
    this.scene = scene;

    const camera = new PerspectiveCamera(38, width / height, 0.05, 5000);
    camera.up.set(0, 0, 1);
    camera.position.set(45, -55, 38);
    this.camera = camera;

    const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.appendChild(renderer.domElement);
    this.renderer = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    controls.screenSpacePanning = true;
    controls.addEventListener('change', this.handleControlsChange);
    this.controls = controls;

    const ambient = new AmbientLight(0xffffff, 0.7);
    const keyLight = new DirectionalLight(0xffffff, 1.0);
    keyLight.position.set(80, -90, 140);
    const fillLight = new DirectionalLight(0xdbeafe, 0.5);
    fillLight.position.set(-80, 90, 60);
    scene.add(ambient, keyLight, fillLight);

    const axes = new AxesHelper(12);
    scene.add(axes);
    this.axesHelper = axes;

    this.rebuildGrid();
    this.rebuildTool(true);
    this.requestRender();
  }

  unmount(): void {
    if (!this.mounted) return;
    this.mounted = false;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.controls) {
      this.controls.removeEventListener('change', this.handleControlsChange);
      this.controls.dispose();
      this.controls = null;
    }

    this.disposeTool();
    this.disposeGrid();

    if (this.axesHelper) {
      this.axesHelper.geometry.dispose();
      if (Array.isArray(this.axesHelper.material)) {
        for (const m of this.axesHelper.material) m.dispose();
      } else {
        this.axesHelper.material.dispose();
      }
      this.axesHelper = null;
    }

    if (this.renderer) {
      this.renderer.dispose();
      if (this.renderer.domElement.parentNode === this.container) {
        this.container?.removeChild(this.renderer.domElement);
      }
      this.renderer = null;
    }

    this.scene = null;
    this.camera = null;
    this.container = null;
  }

  resize(width: number, height: number): void {
    if (!this.renderer || !this.camera) return;
    const w = Math.max(width, 1);
    const h = Math.max(height, 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.requestRender();
  }

  setTheme(theme: ViewerTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    if (!this.scene) return;
    this.scene.background = new Color(PREVIEW_PALETTES[theme].background);
    this.rebuildGrid();
    this.rebuildTool(false);
    this.requestRender();
  }

  setTool(tool: IgmTool | null, mesh: MeshGeometryData | null = null): void {
    this.currentTool = tool ? { ...tool } : null;
    this.currentMesh = mesh;
    if (!this.scene) return;
    this.rebuildTool(true);
    this.requestRender();
  }

  private handleControlsChange = (): void => {
    this.requestRender();
  };

  private requestRender(): void {
    if (!this.mounted || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.renderer && this.scene && this.camera) {
        this.renderer.render(this.scene, this.camera);
      }
    });
  }

  private disposeGrid(): void {
    if (this.gridHelper && this.scene) {
      this.scene.remove(this.gridHelper);
      this.gridHelper.geometry.dispose();
      if (Array.isArray(this.gridHelper.material)) {
        for (const m of this.gridHelper.material) m.dispose();
      } else {
        this.gridHelper.material.dispose();
      }
      this.gridHelper = null;
    }
  }

  private disposeTool(): void {
    if (this.toolGroup && this.scene) {
      this.scene.remove(this.toolGroup);
      disposeGroupResources(this.toolGroup);
      this.toolGroup = null;
    }
  }

  private rebuildGrid(): void {
    if (!this.scene) return;
    this.disposeGrid();
    const palette = PREVIEW_PALETTES[this.theme];
    const grid = new GridHelper(80, 16, palette.gridMajor, palette.gridMinor);
    grid.rotation.x = Math.PI / 2; // XY plane at Z=0
    this.scene.add(grid);
    this.gridHelper = grid;
  }

  private rebuildTool(fitCamera: boolean): void {
    if (!this.scene) return;
    this.disposeTool();

    const palette = PREVIEW_PALETTES[this.theme];
    const group = new Group();

    if (this.currentMesh && this.currentMesh.positions.length >= 9) {
      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(this.currentMesh.positions, 3));
      if (this.currentMesh.normals.length === this.currentMesh.positions.length) {
        geom.setAttribute('normal', new Float32BufferAttribute(this.currentMesh.normals, 3));
      } else {
        geom.computeVertexNormals();
      }
      const mat = new MeshStandardMaterial({
        color: palette.toolTip,
        roughness: 0.3,
        metalness: 0.5,
      });
      group.add(new Mesh(geom, mat));
    } else if (this.currentTool) {
      const tool = this.currentTool;
      const radius = Math.max((tool.diameter || 6) / 2, 0.3);
      const totalLen = Math.max(tool.length > 0 ? tool.length : 0, Math.max(radius * 6, 24));

      const tipMat = new MeshStandardMaterial({
        color: palette.toolTip,
        roughness: 0.28,
        metalness: 0.45,
      });
      const shankMat = new MeshStandardMaterial({
        color: palette.toolShank,
        roughness: 0.35,
        metalness: 0.68,
      });

      switch (tool.type) {
        case 'ball': {
          const hemiGeom = new SphereGeometry(radius, 32, 16, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
          hemiGeom.rotateX(Math.PI / 2);
          hemiGeom.translate(0, 0, radius);
          group.add(new Mesh(hemiGeom, tipMat));

          const shaftLen = Math.max(totalLen - radius, 1);
          const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 32);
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

          const coneGeom = new ConeGeometry(radius, tipHeight, 32);
          coneGeom.rotateX(-Math.PI / 2);
          coneGeom.translate(0, 0, tipHeight / 2);
          group.add(new Mesh(coneGeom, tipMat));

          const shaftLen = totalLen - tipHeight;
          if (shaftLen > 0.5) {
            const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 32);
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
          const beamRadius = Math.max(radius, 1.2);
          const beamGeom = new ConeGeometry(beamRadius, totalLen, 24);
          beamGeom.rotateX(-Math.PI / 2);
          beamGeom.translate(0, 0, totalLen / 2);
          const beamMat = new MeshStandardMaterial({
            color: 0xef4444,
            emissive: 0xdc2626,
            emissiveIntensity: 0.65,
            transparent: true,
            opacity: 0.65,
            roughness: 0.2,
          });
          group.add(new Mesh(beamGeom, beamMat));
          break;
        }
        case 'bullnose': {
          const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0.2), radius * 0.9);
          const bevelGeom = new CylinderGeometry(radius, Math.max(radius - cr, 0.1), cr, 32);
          bevelGeom.rotateX(Math.PI / 2);
          bevelGeom.translate(0, 0, cr / 2);
          group.add(new Mesh(bevelGeom, tipMat));

          const shaftLen = Math.max(totalLen - cr, 1);
          const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 32);
          shaftGeom.rotateX(Math.PI / 2);
          shaftGeom.translate(0, 0, cr + shaftLen / 2);
          group.add(new Mesh(shaftGeom, shankMat));
          break;
        }
        case 'flat':
        case 'custom':
        default: {
          const fluteLen = Math.min(totalLen * 0.55, Math.max(radius * 4, 8));
          const fluteGeom = new CylinderGeometry(radius, radius, fluteLen, 32);
          fluteGeom.rotateX(Math.PI / 2);
          fluteGeom.translate(0, 0, fluteLen / 2);
          group.add(new Mesh(fluteGeom, tipMat));

          const shaftLen = totalLen - fluteLen;
          if (shaftLen > 0.5) {
            const shaftGeom = new CylinderGeometry(radius, radius, shaftLen, 32);
            shaftGeom.rotateX(Math.PI / 2);
            shaftGeom.translate(0, 0, fluteLen + shaftLen / 2);
            group.add(new Mesh(shaftGeom, shankMat));
          } else {
            shankMat.dispose();
          }
          break;
        }
      }

      // Subtle tool-holder collet collar at top of tool (skip for laser beam)
      if (tool.type !== 'laser') {
        const colletHeight = Math.max(6, Math.min(totalLen * 0.25, 16));
        const colletRadius = Math.max(radius * 1.45, radius + 3);
        const colletGeom = new CylinderGeometry(colletRadius * 1.15, colletRadius, colletHeight, 24);
        colletGeom.rotateX(Math.PI / 2);
        colletGeom.translate(0, 0, totalLen + colletHeight / 2);
        const colletMat = new MeshStandardMaterial({
          color: palette.collet,
          roughness: 0.45,
          metalness: 0.75,
        });
        group.add(new Mesh(colletGeom, colletMat));
      }
    }

    // Z=0 tool-tip crosshair
    const r = Math.max((this.currentTool?.diameter ?? 6) * 0.8, 5);
    const crossGeom = new BufferGeometry();
    crossGeom.setAttribute(
      'position',
      new Float32BufferAttribute([-r, 0, 0, r, 0, 0, 0, -r, 0, 0, r, 0], 3),
    );
    group.add(new LineSegments(crossGeom, new LineBasicMaterial({ color: palette.crosshair })));

    this.scene.add(group);
    this.toolGroup = group;

    if (fitCamera && this.camera && this.controls) {
      const box = new Box3().setFromObject(group);
      const center = new Vector3();
      const size = new Vector3();
      box.getCenter(center);
      box.getSize(size);
      const maxDim = Math.max(size.x, size.y, size.z, 12);
      const dist = maxDim * 1.65;
      this.controls.target.copy(center);
      this.camera.position.set(center.x + dist * 0.65, center.y - dist * 0.8, center.z + dist * 0.45);
      this.camera.near = Math.max(0.05, dist / 200);
      this.camera.far = Math.max(1000, dist * 20);
      this.camera.updateProjectionMatrix();
      this.controls.update();
    }
  }
}
