import {
  computeBounds,
  ensureSegmentIds,
  type CamOperation,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmTool,
  type RadiusCompMode,
} from '@kmxcnc/igm';

export interface ExtractCamFromIgmOptions {
  /** Reference top-of-stock Z in mm (defaults to `doc.stock.max.z` for box stock, else `0`). */
  topZ?: number;
}

export interface ExtractedCamProject {
  /** Clean 2D CAD document (`executable: false`) with one layer per extracted feature/Z-level. */
  document: IgmDocument;
  /** Reconstructed CAM operations referencing the extracted CAD layers in execution order. */
  operations: CamOperation[];
  /** Extracted job defaults. */
  jobDefaults: {
    safeZ: number;
    cutZ: number;
    passCount: number;
    feedRate: number;
    plungeFeedRate: number;
  };
  /** Informational notes or warnings from extraction. */
  warnings: string[];
}

interface RawContourRun {
  segments: IgmSegment[];
  cutZ: number;
  toolNumber?: number;
  comp: RadiusCompMode;
  feed?: number;
  plungeFeed?: number;
  abovePartComp: boolean;
  signature: string;
}

interface RawDrillHole {
  x: number;
  y: number;
  minZ: number;
  pecks: number;
  toolNumber?: number;
  plungeFeed?: number;
}

const Z_EPS = 1e-3;
const XY_EPS = 1e-3;

function projectSegmentTo2D(seg: IgmSegment, layerId: string): IgmSegment {
  if (seg.type === 'line') {
    return {
      ...seg,
      kind: 'geometry',
      layer: layerId,
      comp: undefined,
      start: { x: seg.start.x, y: seg.start.y, z: 0 },
      end: { x: seg.end.x, y: seg.end.y, z: 0 },
    };
  }
  if (seg.type === 'arc') {
    return {
      ...seg,
      kind: 'geometry',
      layer: layerId,
      comp: undefined,
      start: { x: seg.start.x, y: seg.start.y, z: 0 },
      end: { x: seg.end.x, y: seg.end.y, z: 0 },
      center: { x: seg.center.x, y: seg.center.y },
    };
  }
  return { ...seg, kind: 'geometry', layer: layerId, comp: undefined };
}

function computeRunSignature(segs: readonly IgmSegment[]): string {
  if (segs.length === 0) return '';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.start.x, s.end.x);
    minY = Math.min(minY, s.start.y, s.end.y);
    maxX = Math.max(maxX, s.start.x, s.end.x);
    maxY = Math.max(maxY, s.start.y, s.end.y);
  }
  const r = (n: number) => Math.round(n * 20) / 20; // 0.05 mm grid
  const first = segs[0]!;
  const last = segs[segs.length - 1]!;
  return `${segs.length}:${r(minX)},${r(minY)},${r(maxX)},${r(maxY)}:${r(first.start.x)},${r(first.start.y)}:${r(last.end.x)},${r(last.end.y)}`;
}

/**
 * Extracts clean 2D CAD layers + editable 2.5D CAM operations (`Contour`, `Drill`)
 * from an executable NC `IgmDocument` (parsed from Heidenhain `.h`, RS274 `.ngc`, ProtoTRAK, etc.).
 *
 * Uses Z-height relative to `topZ` to separate air positioning / above-part comp activation
 * from actual cutting geometry, collapses identical repeated XY passes into `passCount`,
 * and creates separate layers for distinct Z-levels or tools.
 */
export function extractCamFromIgm(
  doc: IgmDocument,
  options: ExtractCamFromIgmOptions = {},
): ExtractedCamProject {
  const warnings: string[] = [];
  const topZ =
    options.topZ !== undefined
      ? options.topZ
      : doc.stock?.type === 'box'
        ? doc.stock.max.z
        : 0;

  const toolByNum = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) {
    toolByNum.set(t.number, t);
  }

  const allSegs = doc.layers
    .filter((l) => l.visible && l.role !== 'reference')
    .flatMap((l) => l.segments);

  if (allSegs.length === 0) {
    warnings.push('No visible toolpath segments found to extract.');
    return {
      document: { ...doc, executable: false, layers: [] },
      operations: [],
      jobDefaults: { safeZ: 5, cutZ: -1, passCount: 1, feedRate: 400, plungeFeedRate: 120 },
      warnings,
    };
  }

  // Global stats
  let maxAirZ = topZ + 5;
  let foundAirZ = false;
  const cutFeeds: number[] = [];
  const plungeFeeds: number[] = [];

  for (const seg of allSegs) {
    const dxy = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    if (seg.kind === 'rapid' || seg.end.z > topZ + Z_EPS) {
      if (!foundAirZ || seg.end.z > maxAirZ) {
        maxAirZ = seg.end.z;
        foundAirZ = true;
      }
    }
    if (seg.kind === 'cut' && seg.feedRate && seg.feedRate > 0) {
      if (dxy <= XY_EPS && seg.end.z < seg.start.z - Z_EPS) {
        plungeFeeds.push(seg.feedRate);
      } else if (dxy > XY_EPS && Math.min(seg.start.z, seg.end.z) < topZ - Z_EPS) {
        cutFeeds.push(seg.feedRate);
      }
    }
  }

  const safeZ = Math.round(Math.max(topZ + 2, Math.min(maxAirZ, topZ + 100)) * 100) / 100;
  const defaultFeed = cutFeeds[0] ?? 400;
  const defaultPlungeFeed = plungeFeeds[0] ?? Math.min(150, defaultFeed);

  // Segment stream -> ordered sequence of contour runs & drill holes
  type ExtractedItem =
    | { kind: 'contour'; run: RawContourRun }
    | { kind: 'drill'; hole: RawDrillHole };

  const items: ExtractedItem[] = [];
  let curRun: RawContourRun | null = null;
  let pendingPlunge: {
    x: number;
    y: number;
    z: number;
    toolNumber?: number;
    feed?: number;
  } | null = null;
  let abovePartCompActive = false;

  const flushRun = () => {
    if (curRun && curRun.segments.length > 0) {
      curRun.signature = computeRunSignature(curRun.segments);
      items.push({ kind: 'contour', run: curRun });
    }
    curRun = null;
  };

  const recordDrillPlunge = (p: NonNullable<typeof pendingPlunge>) => {
    // Merge consecutive pecks at the same XY hole
    const prev = items[items.length - 1];
    if (
      prev &&
      prev.kind === 'drill' &&
      prev.hole.toolNumber === p.toolNumber &&
      Math.hypot(prev.hole.x - p.x, prev.hole.y - p.y) <= 0.05
    ) {
      prev.hole.minZ = Math.min(prev.hole.minZ, p.z);
      prev.hole.pecks += 1;
      if (p.feed && !prev.hole.plungeFeed) prev.hole.plungeFeed = p.feed;
    } else {
      items.push({
        kind: 'drill',
        hole: {
          x: p.x,
          y: p.y,
          minZ: p.z,
          pecks: 1,
          toolNumber: p.toolNumber,
          plungeFeed: p.feed,
        },
      });
    }
  };

  for (const seg of allSegs) {
    const dxy = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    const isAir =
      seg.kind === 'rapid' ||
      (seg.start.z >= topZ - Z_EPS && seg.end.z >= topZ - Z_EPS);

    if (isAir) {
      if (pendingPlunge) {
        recordDrillPlunge(pendingPlunge);
        pendingPlunge = null;
      }
      flushRun();
      if (seg.comp && seg.comp !== 'none') {
        abovePartCompActive = true;
      } else if (seg.comp === 'none') {
        abovePartCompActive = false;
      }
      continue;
    }

    // Pure vertical move
    if (dxy <= XY_EPS) {
      if (seg.end.z < seg.start.z - Z_EPS && seg.end.z < topZ - Z_EPS) {
        // Plunge down into material
        flushRun();
        pendingPlunge = {
          x: seg.end.x,
          y: seg.end.y,
          z: seg.end.z,
          toolNumber: seg.toolNumber,
          feed: seg.feedRate,
        };
      } else if (seg.end.z > seg.start.z + Z_EPS) {
        // Retract upward
        if (pendingPlunge) {
          recordDrillPlunge(pendingPlunge);
          pendingPlunge = null;
        }
        flushRun();
      }
      continue;
    }

    // Horizontal XY cutting move below topZ
    const segZ = Math.round(Math.min(seg.start.z, seg.end.z) * 100) / 100;
    const segComp: RadiusCompMode = seg.comp ?? 'none';
    const plungeFeedForRun = pendingPlunge?.feed;
    pendingPlunge = null; // XY cut started, so the plunge was a contour entry, not a drill hole

    const canAppend =
      curRun !== null &&
      curRun.toolNumber === seg.toolNumber &&
      curRun.comp === segComp &&
      Math.abs(curRun.cutZ - segZ) <= 0.02 &&
      Math.hypot(
        seg.start.x - curRun.segments[curRun.segments.length - 1]!.end.x,
        seg.start.y - curRun.segments[curRun.segments.length - 1]!.end.y,
      ) <= 0.1;

    if (!canAppend) {
      flushRun();
      curRun = {
        segments: [seg],
        cutZ: segZ,
        toolNumber: seg.toolNumber,
        comp: segComp,
        feed: seg.feedRate,
        plungeFeed: plungeFeedForRun,
        abovePartComp: abovePartCompActive && segComp !== 'none',
        signature: '',
      };
    } else {
      curRun!.segments.push(seg);
      if (!curRun!.feed && seg.feedRate) curRun!.feed = seg.feedRate;
    }
  }

  if (pendingPlunge) {
    recordDrillPlunge(pendingPlunge);
  }
  flushRun();

  // Build clean 2D CAD layers + CAM operations, collapsing multipass contour runs and grouping drill holes
  const outLayers: IgmLayer[] = [];
  const operations: CamOperation[] = [];
  let contourCounter = 0;
  let drillCounter = 0;
  let globalMinCutZ = topZ - 1;
  let foundCutZ = false;

  let i = 0;
  while (i < items.length) {
    const item = items[i]!;

    if (item.kind === 'drill') {
      // Group consecutive drill holes with same toolNumber and similar depth
      const group: RawDrillHole[] = [item.hole];
      while (
        i + 1 < items.length &&
        items[i + 1]!.kind === 'drill' &&
        (items[i + 1] as { kind: 'drill'; hole: RawDrillHole }).hole.toolNumber ===
          item.hole.toolNumber &&
        Math.abs(
          (items[i + 1] as { kind: 'drill'; hole: RawDrillHole }).hole.minZ - item.hole.minZ,
        ) <= 0.05
      ) {
        i += 1;
        group.push((items[i] as { kind: 'drill'; hole: RawDrillHole }).hole);
      }

      drillCounter += 1;
      const layerId = `extracted-drill-${drillCounter}`;
      const tool = item.hole.toolNumber ? toolByNum.get(item.hole.toolNumber) : undefined;
      const holeDia = tool && tool.diameter > 0 ? tool.diameter : 6;
      const r = holeDia / 2;
      const depth = Math.max(0.1, Math.round((topZ - item.hole.minZ) * 100) / 100);
      const maxPecks = Math.max(...group.map((h) => h.pecks));

      outLayers.push({
        id: layerId,
        name: `Drill Holes ${drillCounter} (Z${item.hole.minZ})`,
        visible: true,
        segments: group.map((h) => ({
          type: 'arc',
          kind: 'geometry',
          start: { x: h.x + r, y: h.y, z: 0 },
          end: { x: h.x + r, y: h.y, z: 0 },
          center: { x: h.x, y: h.y },
          clockwise: false,
          plane: 'XY',
          layer: layerId,
        })),
      });

      operations.push({
        id: `op-extracted-drill-${drillCounter}`,
        name: `Drill ${drillCounter} (${group.length} hole${group.length === 1 ? '' : 's'})`,
        enabled: true,
        kind: 'drill',
        target: { type: 'layer', layerId },
        drill: {
          ...(item.hole.toolNumber !== undefined ? { toolNumber: item.hole.toolNumber } : {}),
          toolDiameter: holeDia,
          surfaceZ: topZ,
          depth,
          retractZ: safeZ,
          cycle: maxPecks > 1 ? 'peck' : 'simple',
          ...(maxPecks > 1 ? { peckDepth: Math.round((depth / maxPecks) * 100) / 100 } : {}),
          plungeFeed: item.hole.plungeFeed ?? defaultPlungeFeed,
        },
      });

      if (!foundCutZ || item.hole.minZ < globalMinCutZ) {
        globalMinCutZ = item.hole.minZ;
        foundCutZ = true;
      }
      i += 1;
      continue;
    }

    // Contour run — collapse consecutive multipass runs with identical XY signature, tool, and comp
    const firstRun = item.run;
    let passCount = 1;
    let deepestZ = firstRun.cutZ;
    let bestFeed = firstRun.feed;
    let bestPlunge = firstRun.plungeFeed;

    while (i + 1 < items.length && items[i + 1]!.kind === 'contour') {
      const nextRun = (items[i + 1] as { kind: 'contour'; run: RawContourRun }).run;
      if (
        nextRun.signature === firstRun.signature &&
        nextRun.toolNumber === firstRun.toolNumber &&
        nextRun.comp === firstRun.comp &&
        nextRun.cutZ < deepestZ - 0.02
      ) {
        passCount += 1;
        deepestZ = nextRun.cutZ;
        if (!bestFeed && nextRun.feed) bestFeed = nextRun.feed;
        if (!bestPlunge && nextRun.plungeFeed) bestPlunge = nextRun.plungeFeed;
        i += 1;
      } else {
        break;
      }
    }

    contourCounter += 1;
    const layerId = `extracted-contour-${contourCounter}`;
    const tool = firstRun.toolNumber ? toolByNum.get(firstRun.toolNumber) : undefined;
    const projectedSegs = firstRun.segments.map((s) => projectSegmentTo2D(s, layerId));

    outLayers.push({
      id: layerId,
      name: `Contour ${contourCounter} (Z${deepestZ})`,
      visible: true,
      segments: projectedSegs,
    });

    const ctrlCutSide =
      firstRun.comp === 'left' || firstRun.comp === 'right' ? firstRun.comp : null;
    operations.push({
      id: `op-extracted-contour-${contourCounter}`,
      name: `Contour ${contourCounter} (Z${deepestZ})`,
      enabled: true,
      kind: 'contour',
      target: { type: 'layer', layerId },
      contour: {
        cutSide: ctrlCutSide ?? 'on',
        compMode: ctrlCutSide ? 'controller' : 'cam',
        ...(firstRun.toolNumber !== undefined ? { toolNumber: firstRun.toolNumber } : {}),
        ...(tool && tool.diameter > 0 ? { toolDiameter: tool.diameter } : {}),
        topZ,
        cutZ: deepestZ,
        clearanceZ: safeZ,
        passCount,
        ...(bestFeed ? { feed: bestFeed } : {}),
        ...(bestPlunge ? { plungeFeed: bestPlunge } : {}),
        ...(ctrlCutSide && firstRun.abovePartComp ? { entryPlane: 'above-part' } : {}),
      },
    });

    if (!foundCutZ || deepestZ < globalMinCutZ) {
      globalMinCutZ = deepestZ;
      foundCutZ = true;
    }

    i += 1;
  }

  // Preserve any visible reference layers from the input document
  for (const refLayer of doc.layers) {
    if (refLayer.visible && refLayer.role === 'reference') {
      outLayers.push({ ...refLayer });
    }
  }

  const nextDoc: IgmDocument = ensureSegmentIds({
    ...doc,
    executable: false,
    layers: outLayers,
    bounds: computeBounds(outLayers),
  });

  return {
    document: nextDoc,
    operations,
    jobDefaults: {
      safeZ,
      cutZ: foundCutZ ? globalMinCutZ : -1,
      passCount: 1,
      feedRate: defaultFeed,
      plungeFeedRate: defaultPlungeFeed,
    },
    warnings,
  };
}
