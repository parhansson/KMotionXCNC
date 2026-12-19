import type {
  ArcSegment,
  IgmDocument,
  IgmProgram,
  IgmSegment,
  IgmTool,
  KmxExternalPluginSdk,
  PluginCuttingPreset,
  PluginPostProcessor,
  PostParamField,
  PostProcessorParams,
  PostProcessorResult,
} from '@kmxcnc/plugin-sdk';
import { mountLaserPpiAssistant } from './assistant.js';

const CONTIGUOUS_EPSILON_MM = 0.01;

function isSameXY(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  return (
    Math.abs(a.x - b.x) <= CONTIGUOUS_EPSILON_MM &&
    Math.abs(a.y - b.y) <= CONTIGUOUS_EPSILON_MM
  );
}

export const LASER_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'ppiMcode',
    label: 'PPI M-Code',
    type: 'string',
    defaultValue: 'M100',
    description: 'Controller M-code that sets Pulses-Per-Inch (P) and power % (Q).',
    order: 1,
  },
  {
    name: 'defaultPpi',
    label: 'Fallback PPI (P)',
    type: 'number',
    defaultValue: 1000,
    min: 1,
    max: 10000,
    step: 10,
    description: 'Used when a tool in Default.tbl does not specify laserPpi.',
    order: 2,
  },
  {
    name: 'defaultPowerPercent',
    label: 'Fallback Power % (Q)',
    type: 'number',
    defaultValue: 100,
    min: 0,
    max: 100,
    step: 5,
    description: 'Used when a tool in Default.tbl does not specify laserPowerPct.',
    order: 3,
  },
  {
    name: 'laserOnCode',
    label: 'Laser On Code',
    type: 'string',
    defaultValue: 'M3',
    order: 4,
  },
  {
    name: 'laserOffCode',
    label: 'Laser Off Code',
    type: 'string',
    defaultValue: 'M5',
    order: 5,
  },
  {
    name: 'arcFormat',
    label: 'Arc Format',
    type: 'select',
    defaultValue: 'ijk',
    options: [
      { label: 'Center Offset (I / J)', value: 'ijk' },
      { label: 'Radius (R)', value: 'r' },
    ],
    order: 6,
  },
  {
    name: 'returnHome',
    label: 'Return to X0 Y0 at End',
    type: 'boolean',
    defaultValue: true,
    order: 7,
  },
];

function formatPpiCommand(
  ppiMcode: string,
  ppi: number,
  pulseUs: number,
): string {
  const cleanP = Math.round(ppi * 100) / 100;
  const cleanQ = Math.round(pulseUs * 100) / 100;
  return `${ppiMcode} P${cleanP} Q${cleanQ}`;
}

export function generateLaserPpiResult(
  doc: IgmDocument,
  params: PostProcessorParams = {},
  coolantByLayerId?: ReadonlyMap<string, 'off' | 'mist' | 'flood'>,
  sdk?: KmxExternalPluginSdk,
): PostProcessorResult {
  if (!sdk) {
    throw new Error('generateLaserPpiResult requires KmxExternalPluginSdk');
  }
  const { PostWriter, createFormat, getSourceLine } = sdk.cam;
  const { flattenCurves } = sdk.igm;
  const custom = params as Record<string, unknown>;
  const ppiMcode = String(custom.ppiMcode ?? 'M100').trim() || 'M100';
  const defaultPpi = Math.max(1, Number(custom.defaultPpi ?? 1000) || 1000);
  const rawDefaultPower = Number(custom.defaultPowerPercent ?? 100);
  const defaultPowerPct = Number.isFinite(rawDefaultPower)
    ? Math.max(0, Math.min(100, rawDefaultPower))
    : 100;
  const laserOn = String(custom.laserOnCode ?? 'M3').trim() || 'M3';
  const laserOff = String(custom.laserOffCode ?? 'M5').trim() || 'M5';
  const arcFormat = custom.arcFormat === 'r' ? 'r' : 'ijk';
  const returnHome = custom.returnHome !== false;
  const fallbackFeed = Math.max(1, Number(params.feedRate ?? 500) || 500);

  const coordFormat = createFormat({ decimals: 3 });
  const feedFormat = createFormat({ decimals: 1 });
  const fmtCoord = (n: number) => coordFormat.format(n);
  const fmtFeed = (n: number) => feedFormat.format(n);

  const toolsByNumber = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) {
    toolsByNumber.set(t.number, t);
  }

  const writer = new PostWriter();
  writer.writeLine(`(KMXCNC Laser PPI Postprocessor — ${doc.metadata?.name ?? 'Program'})`);
  writer.writeLine('G21 (mm)');
  writer.writeLine('G90 (absolute)');
  writer.writeLine('G17 (XY plane)');
  writer.writeLine(`${laserOff} (ensure laser off)`);

  let laserActive = false;
  let activeCoolant: 'off' | 'mist' | 'flood' = 'off';
  let activePpiCmd = '';
  let activeFeed = -1;
  let activeZ: number | null = null;
  let currentPos: { x: number; y: number } | null = null;

  const ensureCoolant = (desired: 'off' | 'mist' | 'flood', srcLine?: number) => {
    if (desired === activeCoolant) return;
    if (desired === 'mist') writer.writeLine('M7 (air assist / mist on)', srcLine);
    else if (desired === 'flood') writer.writeLine('M8 (coolant / exhaust on)', srcLine);
    else writer.writeLine('M9 (coolant / air assist off)', srcLine);
    activeCoolant = desired;
  };

  const ensureLaserOff = (srcLine?: number) => {
    if (laserActive) {
      writer.writeLine(laserOff, srcLine);
      laserActive = false;
    }
  };

  const ensureLaserOn = (srcLine?: number) => {
    if (!laserActive) {
      writer.writeLine(laserOn, srcLine);
      laserActive = true;
    }
  };

  const ensureToolPpi = (toolNumber: number | undefined, srcLine?: number) => {
    const tool = toolNumber !== undefined ? toolsByNumber.get(toolNumber) : undefined;
    const ppi =
      tool?.laserPpi !== undefined && Number.isFinite(tool.laserPpi) && tool.laserPpi > 0
        ? tool.laserPpi
        : defaultPpi;
    const powerPct =
      tool?.laserPowerPct !== undefined &&
      Number.isFinite(tool.laserPowerPct) &&
      tool.laserPowerPct >= 0
        ? Math.min(100, tool.laserPowerPct)
        : defaultPowerPct;
    const cmd = formatPpiCommand(ppiMcode, ppi, powerPct);
    if (cmd !== activePpiCmd) {
      ensureLaserOff(srcLine);
      if (tool) {
        writer.writeLine(
          `(Tool T${tool.number}: ${tool.name ?? 'Laser'} — kerf ${fmtCoord(tool.diameter)} mm)`,
          srcLine,
        );
      }
      writer.writeLine(cmd, srcLine);
      activePpiCmd = cmd;
    }
  };

  const emitArc = (seg: ArcSegment, feed: number, srcLine?: number) => {
    const gCode = seg.clockwise ? 'G2' : 'G3';
    const feedWord = feed !== activeFeed ? ` F${fmtFeed(feed)}` : '';
    const zWord =
      activeZ === null || Math.abs(seg.end.z - activeZ) > 0.001
        ? ` Z${fmtCoord(seg.end.z)}`
        : '';

    const isFullCircle =
      Math.abs(seg.start.x - seg.end.x) <= 1e-4 &&
      Math.abs(seg.start.y - seg.end.y) <= 1e-4;

    if (arcFormat === 'r' && !isFullCircle) {
      const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
      const startA = Math.atan2(seg.start.y - seg.center.y, seg.start.x - seg.center.x);
      const endA = Math.atan2(seg.end.y - seg.center.y, seg.end.x - seg.center.x);
      let sweep = seg.clockwise ? startA - endA : endA - startA;
      while (sweep <= 0) sweep += 2 * Math.PI;
      const signedR = sweep > Math.PI ? -r : r;
      writer.writeLine(
        `${gCode} X${fmtCoord(seg.end.x)} Y${fmtCoord(seg.end.y)}${zWord} R${fmtCoord(signedR)}${feedWord}`,
        srcLine,
      );
    } else {
      const i = seg.center.x - seg.start.x;
      const j = seg.center.y - seg.start.y;
      writer.writeLine(
        `${gCode} X${fmtCoord(seg.end.x)} Y${fmtCoord(seg.end.y)}${zWord} I${fmtCoord(i)} J${fmtCoord(j)}${feedWord}`,
        srcLine,
      );
    }
    activeFeed = feed;
    activeZ = seg.end.z;
    currentPos = { x: seg.end.x, y: seg.end.y };
  };

  const flatDoc = flattenCurves(doc, { toleranceMm: 0.05 });
  const visibleLayers = flatDoc.layers.filter((l) => l.visible);
  for (const layer of visibleLayers) {
    if (layer.segments.length === 0) continue;

    writer.writeLine(`(Layer: ${layer.name || layer.id})`);
    const layerCoolant =
      coolantByLayerId?.get(layer.id) ??
      (layer as { coolant?: 'off' | 'mist' | 'flood' }).coolant;
    if (layerCoolant !== undefined) {
      ensureCoolant(layerCoolant);
    }

    for (const seg of layer.segments) {
      const srcLine = getSourceLine(seg.sourceRef);

      if (seg.type === 'point') {
        ensureToolPpi(seg.toolNumber, srcLine);
        ensureLaserOff(srcLine);
        writer.writeLine(`G0 X${fmtCoord(seg.start.x)} Y${fmtCoord(seg.start.y)}`, srcLine);
        ensureLaserOn(srcLine);
        writer.writeLine('G4 P0.05 (laser mark pulse)', srcLine);
        ensureLaserOff(srcLine);
        currentPos = { x: seg.start.x, y: seg.start.y };
        continue;
      }

      if (seg.type !== 'line' && seg.type !== 'arc') continue;

      if (seg.kind === 'rapid') {
        ensureLaserOff(srcLine);
        const zWord =
          activeZ === null || Math.abs(seg.end.z - activeZ) > 0.001
            ? ` Z${fmtCoord(seg.end.z)}`
            : '';
        writer.writeLine(
          `G0 X${fmtCoord(seg.end.x)} Y${fmtCoord(seg.end.y)}${zWord}`,
          srcLine,
        );
        activeZ = seg.end.z;
        currentPos = { x: seg.end.x, y: seg.end.y };
        continue;
      }

      // Cut / etch / geometry segment
      ensureToolPpi(seg.toolNumber, srcLine);

      // Auto-rapid to segment start if disconnected
      if (!currentPos || !isSameXY(currentPos, seg.start)) {
        ensureLaserOff(srcLine);
        const startZWord =
          activeZ === null || Math.abs(seg.start.z - activeZ) > 0.001
            ? ` Z${fmtCoord(seg.start.z)}`
            : '';
        writer.writeLine(
          `G0 X${fmtCoord(seg.start.x)} Y${fmtCoord(seg.start.y)}${startZWord}`,
          srcLine,
        );
        activeZ = seg.start.z;
        currentPos = { x: seg.start.x, y: seg.start.y };
      }

      // Skip pure Z-only plunge/retract moves without firing the laser
      if (seg.type === 'line' && isSameXY(seg.start, seg.end)) {
        if (activeZ === null || Math.abs(seg.end.z - activeZ) > 0.001) {
          ensureLaserOff(srcLine);
          writer.writeLine(`G0 Z${fmtCoord(seg.end.z)}`, srcLine);
          activeZ = seg.end.z;
        }
        continue;
      }

      const feed =
        seg.feedRate !== undefined && Number.isFinite(seg.feedRate) && seg.feedRate > 0
          ? seg.feedRate
          : fallbackFeed;

      ensureLaserOn(srcLine);

      if (seg.type === 'line') {
        const feedWord = feed !== activeFeed ? ` F${fmtFeed(feed)}` : '';
        const zWord =
          activeZ === null || Math.abs(seg.end.z - activeZ) > 0.001
            ? ` Z${fmtCoord(seg.end.z)}`
            : '';
        writer.writeLine(
          `G1 X${fmtCoord(seg.end.x)} Y${fmtCoord(seg.end.y)}${zWord}${feedWord}`,
          srcLine,
        );
        activeFeed = feed;
        activeZ = seg.end.z;
        currentPos = { x: seg.end.x, y: seg.end.y };
      } else {
        emitArc(seg, feed, srcLine);
      }
    }
  }

  ensureLaserOff();
  ensureCoolant('off');
  if (returnHome) {
    writer.writeLine('G0 X0 Y0');
  }
  writer.writeLine('M30');

  return writer.build();
}

export const LASER_DEFAULT_TOOLS: readonly IgmTool[] = [
  {
    number: 10,
    type: 'laser',
    diameter: 0.15,
    length: 50,
    name: 'Laser Cut',
    laserPpi: 1000,
    laserPowerPct: 100,
  },
  {
    number: 11,
    type: 'laser',
    diameter: 0.12,
    length: 50,
    name: 'Laser Score',
    laserPpi: 400,
    laserPowerPct: 50,
  },
  {
    number: 12,
    type: 'laser',
    diameter: 0.2,
    length: 50,
    name: 'Laser Etch Fill',
    laserPpi: 300,
    laserPowerPct: 35,
  },
];

export const LASER_DEFAULT_PRESETS: readonly PluginCuttingPreset[] = [
  {
    id: 'laser-polystyrene-2mm',
    name: 'Cut 2mm polysterene',
    material: 'Polystyrene',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 250,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 2,
    stepOverPct: 50,
    laserPpi: 900,
    laserPowerPct: 100,
    passes: 1,
    thickness: 2,
  },
  {
    id: 'laser-acrylic-3mm',
    name: 'Cut 3mm acrylic',
    material: 'Acrylic',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 200,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 3,
    stepOverPct: 50,
    laserPpi: 1000,
    laserPowerPct: 100,
    passes: 1,
    thickness: 3,
  },
  {
    id: 'laser-acrylic-6mm',
    name: 'Cut 6mm acrylic',
    material: 'Acrylic',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 90,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 6,
    stepOverPct: 50,
    laserPpi: 2200,
    laserPowerPct: 100,
    passes: 1,
    thickness: 6,
  },
  {
    id: 'laser-plywood-4mm',
    name: 'Cut 4mm plywood',
    material: 'Plywood',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 250,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 4,
    stepOverPct: 50,
    laserPpi: 300,
    laserPowerPct: 100,
    passes: 1,
    thickness: 4,
  },
  {
    id: 'laser-pine-10mm',
    name: 'Cut 10mm pine P900 down to P600',
    material: 'Pine',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 50,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 10,
    stepOverPct: 50,
    laserPpi: 900,
    laserPowerPct: 100,
    passes: 1,
    thickness: 10,
    notes: 'P900 down to P600',
  },
  {
    id: 'laser-hobby-plywood-3mm',
    name: 'Cut 3mm expensive hobby plywood many layers',
    material: 'Hobby Plywood',
    processType: 'laser',
    toolDiameter: 0.15,
    feedRate: 150,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 1,
    stepOverPct: 50,
    laserPpi: 700,
    laserPowerPct: 100,
    passes: 3,
    thickness: 3,
  },
  {
    id: 'laser-paper-220g',
    name: 'Cut paper 220-240g',
    material: 'Paper 220-240g',
    processType: 'laser',
    toolDiameter: 0.12,
    feedRate: 1000,
    spindleSpeed: 0,
    plungeFeed: 120,
    stepDown: 0.1,
    stepOverPct: 50,
    laserPpi: 400,
    laserPowerPct: 100,
    passes: 1,
    thickness: 0.1,
  },
];

export function createLaserPostProcessor(sdk: KmxExternalPluginSdk): PluginPostProcessor {
  return {
    id: 'laser-ppi',
    name: 'KMotion Laser PPI (.ngc)',
    description:
      'Tool-driven RS274 G-code for KFLOP/KMotionX PPI laser cutters (M100 P<ppi> Q<power%>, M3/M5).',
    dialect: 'rs274',
    processType: 'laser',
    fileExtension: '.ngc',
    paramsSchema: LASER_POSTPROCESSOR_FIELDS,
    defaultTools: LASER_DEFAULT_TOOLS,
    defaultPresets: LASER_DEFAULT_PRESETS,
    process(doc: IgmDocument, params?: Record<string, unknown>): string {
      return generateLaserPpiResult(doc, params as PostProcessorParams, undefined, sdk).code;
    },
    generate(doc: IgmDocument, params?: Record<string, unknown>): string {
      return generateLaserPpiResult(doc, params as PostProcessorParams, undefined, sdk).code;
    },
    generateFromProgram(program: IgmProgram, params?: Record<string, unknown>) {
      const evalRes = sdk.cam.evaluateIgmProgram(program);
      const coolantByLayerId = new Map<string, 'off' | 'mist' | 'flood'>();
      let currentOpLayerId: string | null = null;
      for (const op of program.main) {
        if (op.type === 'operation_marker') {
          currentOpLayerId = op.operationId;
        } else if (op.type === 'coolant' && currentOpLayerId) {
          coolantByLayerId.set(currentOpLayerId, op.mode);
        }
      }
      const res = generateLaserPpiResult(
        evalRes.document,
        params as PostProcessorParams,
        coolantByLayerId,
        sdk,
      );
      return {
        code: res.code,
        lineMap: res.lineMap,
        warnings: [...evalRes.warnings, ...res.warnings],
      };
    },
    mountAssistant: mountLaserPpiAssistant,
  };
}
