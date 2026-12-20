import { useCallback, useEffect, useMemo, useState, type MutableRefObject } from 'react';
import { createDefaultViseFixture, type IgmDocument, type IgmStock, type IgmTool, type IgmViseFixture } from '@kmxcnc/igm';
import {
  buildFixtureMeshGeometry,
  computeAllFixtureBoxes,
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
  stock?: IgmStock | null;
  tools?: IgmTool[];
  defaultTool?: IgmTool;
  progress?: number;
}

export interface UseViewerFixtureResult {
  viseEnabled: boolean;
  setViseEnabled: (enabled: boolean) => void;
  viseConfig: IgmViseFixture;
  updateViseConfig: (patch: Partial<IgmViseFixture>) => void;
  fixtureCollisions: StockSimCollision[];
}

/**
 * Manages the auto-clamping parametric machine vise fixture, live 3D mesh sync,
 * and real-time analytical tool/shank/holder-vs-vise collision detection.
 */
export function useViewerFixture(options: UseViewerFixtureOptions): UseViewerFixtureResult {
  const { rendererRef, rendererReady, doc, stock, tools, defaultTool, progress = 1 } = options;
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

  const activeFixtures = useMemo(
    () => (state.enabled ? [{ ...state.vise, enabled: true }] : []),
    [state.enabled, state.vise],
  );

  const stockBounds = useMemo(
    () => (doc ? resolveFixtureStockBounds(doc, stock) : null),
    [doc, stock],
  );

  const fixtureMesh = useMemo(() => {
    if (!state.enabled || !stockBounds) return null;
    const boxes = computeAllFixtureBoxes(activeFixtures, stockBounds);
    return buildFixtureMeshGeometry(boxes);
  }, [state.enabled, activeFixtures, stockBounds]);

  const { collisions: fixtureCollisions, collisionMesh: fixtureCollisionMesh } = useMemo(() => {
    if (!state.enabled || !doc) return { collisions: [] as StockSimCollision[], collisionMesh: null };
    return detectFixtureCollisionsWithMesh(doc, {
      stock,
      fixtures: activeFixtures,
      tools,
      defaultTool,
      progress,
    });
  }, [state.enabled, doc, stock, activeFixtures, tools, defaultTool, progress]);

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
  };
}
