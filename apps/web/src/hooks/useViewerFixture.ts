import { useCallback, useEffect, useMemo, useState, type MutableRefObject } from 'react';
import {
  createDefaultViseFixture,
  type IgmDocument,
  type IgmFixture,
  type IgmLayer,
  type IgmStock,
  type IgmTool,
  type IgmViseFixture,
} from '@kmxcnc/igm';
import {
  buildFixtureMeshGeometry,
  computeAllFixtureBoxes,
  computeAllFixturePrisms,
  detectFixtureCollisionsWithMesh,
  resolveFixtureStockBounds,
  type StockSimCollision,
  type ToolpathRenderer,
} from '@kmxcnc/viewer-3d';

const STORAGE_KEY = 'kmx.viewer3d.viseFixture.v1';

interface StoredViseState {
  enabled: boolean;
  vise: IgmViseFixture;
}

function loadStoredVise(): StoredViseState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredViseState>;
      if (parsed && typeof parsed.enabled === 'boolean' && parsed.vise) {
        return {
          enabled: parsed.enabled,
          vise: createDefaultViseFixture(parsed.vise),
        };
      }
    }
  } catch {
    // Ignore storage errors
  }
  return {
    enabled: false,
    vise: createDefaultViseFixture({ enabled: true }),
  };
}

export interface UseViewerFixtureOptions {
  rendererRef: MutableRefObject<ToolpathRenderer | null>;
  rendererReady: boolean;
  doc: IgmDocument | null;
  /** Optional document-persisted fixtures (e.g. explicitly extruded 2D CAD fixtures). */
  docFixtures?: readonly IgmFixture[];
  /** Optional 2D CAD layers used to extrude `kind: 'extrude'` fixtures live. */
  cadLayers?: readonly IgmLayer[];
  stock?: IgmStock | null;
  tools?: IgmTool[];
  defaultTool?: IgmTool;
  progress?: number;
  unsupportedFrame?: boolean;
}

export interface UseViewerFixtureResult {
  viseEnabled: boolean;
  setViseEnabled: (enabled: boolean) => void;
  viseConfig: IgmViseFixture;
  updateViseConfig: (patch: Partial<IgmViseFixture>) => void;
  fixtureCollisions: StockSimCollision[];
  fixtureChecksUnavailable: boolean;
  fixtureError?: string;
}

/**
 * Manages the auto-clamping parametric machine vise fixture, live 3D mesh sync,
 * and real-time analytical tool/shank/holder-vs-vise collision detection.
 */
export function useViewerFixture(options: UseViewerFixtureOptions): UseViewerFixtureResult {
  const {
    rendererRef,
    rendererReady,
    doc,
    docFixtures,
    cadLayers,
    stock,
    tools,
    defaultTool,
    progress = 1,
    unsupportedFrame = false,
  } = options;
  const [state, setState] = useState<StoredViseState>(loadStoredVise);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore quota errors
    }
  }, [state]);

  const setViseEnabled = useCallback((enabled: boolean) => {
    setState((prev) => ({ ...prev, enabled }));
  }, []);

  const updateViseConfig = useCallback((patch: Partial<IgmViseFixture>) => {
    setState((prev) => ({
      ...prev,
      vise: { ...prev.vise, ...patch, kind: 'vise' },
    }));
  }, []);

  const activeFixtures = useMemo<IgmFixture[]>(() => {
    const list: IgmFixture[] = [];
    if (state.enabled) {
      list.push({ ...state.vise, enabled: true });
    }
    const extra = docFixtures ?? doc?.fixtures;
    if (extra && extra.length > 0) {
      for (const fx of extra) {
        if (fx.enabled !== false) list.push(fx);
      }
    }
    return list;
  }, [state.enabled, state.vise, docFixtures, doc?.fixtures]);

  const effectiveCadLayers = cadLayers ?? doc?.layers;

  const stockBounds = useMemo(
    () => (doc ? resolveFixtureStockBounds(doc, stock) : null),
    [doc, stock],
  );

  const fixtureMesh = useMemo(() => {
    if (activeFixtures.length === 0) return null;
    const boxes = stockBounds ? computeAllFixtureBoxes(activeFixtures, stockBounds) : [];
    const prisms = computeAllFixturePrisms(activeFixtures, effectiveCadLayers);
    return buildFixtureMeshGeometry(boxes, prisms);
  }, [activeFixtures, stockBounds, effectiveCadLayers]);

  const { collisions: fixtureCollisions, collisionMesh: fixtureCollisionMesh, fixtureError } = useMemo(() => {
    if (activeFixtures.length === 0 || !doc || unsupportedFrame) {
      return { collisions: [] as StockSimCollision[], collisionMesh: null };
    }
    try {
      return { ...detectFixtureCollisionsWithMesh(doc, {
        stock, fixtures: activeFixtures, cadLayers: effectiveCadLayers, tools, defaultTool, progress,
      }), fixtureError: undefined };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { collisions: [], collisionMesh: null, fixtureError: error.message };
    }
  }, [activeFixtures, doc, stock, effectiveCadLayers, tools, defaultTool, progress, unsupportedFrame]);

  useEffect(() => {
    if (!rendererReady) return;
    rendererRef.current?.setFixtureMesh?.(fixtureMesh, {
      opacity: 0.84,
      hasCollision: fixtureCollisions.length > 0,
      collisionMesh: fixtureCollisionMesh,
    });
  }, [rendererRef, rendererReady, fixtureMesh, fixtureCollisions.length, fixtureCollisionMesh]);

  return {
    viseEnabled: state.enabled,
    setViseEnabled,
    viseConfig: state.vise,
    updateViseConfig,
    fixtureCollisions,
    fixtureChecksUnavailable: unsupportedFrame && activeFixtures.length > 0,
    fixtureError,
  };
}
