import type { IgmDocument, IgmLayer, IgmProgram, RadiusCompMode } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
  PostWriter,
  createFormat,
  evalIgmExpr,
  linearizeArc,
  walkIgmDocument,
} from '@kmxcnc/cam-engine';
import { emitPrototrakFromProgram } from './program-bridge';

export const PROTOTRAK_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'toolNumber',
    label: 'Default Tool Number',
    type: 'number',
    defaultValue: 1,
    min: 1,
    step: 1,
    description: 'Default tool number (T<n>) emitted on ProtoTRAK MX3 events.',
    order: 1,
  },
  {
    name: 'unit',
    label: 'Output Units',
    type: 'select',
    defaultValue: 'mm',
    options: [
      { value: 'mm', label: 'Millimeters (G21)' },
      { value: 'in', label: 'Inches (G20)' },
    ],
    order: 2,
  },
] as const;

function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return '100';
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const noExt = base.replace(/\.[^.]+$/, '');
  const cleaned = noExt
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 16);
  return cleaned || '100';
}

function resolveProgramName(doc: IgmDocument, params: PostProcessorParams): string {
  const fromCustom = params.custom?.programName;
  if (typeof fromCustom === 'string' && fromCustom.trim().length > 0) {
    return sanitizeProgramName(fromCustom);
  }
  const fromMetaName = doc.metadata?.programName;
  if (typeof fromMetaName === 'string' && fromMetaName.trim().length > 0) {
    return sanitizeProgramName(fromMetaName);
  }
  const fromSourceFile = doc.metadata?.sourceFile;
  if (typeof fromSourceFile === 'string' && fromSourceFile.trim().length > 0) {
    return sanitizeProgramName(fromSourceFile);
  }
  return '100';
}

function resolveToolNumber(params: PostProcessorParams): number {
  const fromCustom = params.custom?.toolNumber;
  if (typeof fromCustom === 'number' && Number.isFinite(fromCustom) && fromCustom > 0) {
    return Math.floor(fromCustom);
  }
  const fromTop = (params as Record<string, unknown>).toolNumber;
  if (typeof fromTop === 'number' && Number.isFinite(fromTop) && fromTop > 0) {
    return Math.floor(fromTop);
  }
  return 1;
}

function compToTc(comp: RadiusCompMode | undefined): string {
  if (comp === 'left') return 'TC1';
  if (comp === 'right') return 'TC2';
  return 'TC0';
}

export class PrototrakPostProcessor {
  readonly id = 'prototrak';
  readonly name = 'ProtoTRAK MX3 (.mx3)';
  readonly description =
    'Southwestern Industries ProtoTRAK MX3 (.mx3) postprocessor supporting G101 mill, G102/G103 arcs, tool numbers, and multipass Z';
  readonly dialect = 'prototrak' as const;
  readonly processType = 'mill' as const;
  readonly fileExtension = '.mx3';
  readonly paramsSchema: readonly PostParamField[] = PROTOTRAK_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const unit = params.unit ?? 'mm';
    const unitCode = unit === 'in' ? 'G20' : 'G21';
    const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
    const decimals = params.fractionalDigits ?? (unit === 'in' ? 4 : 3);

    const coordFmt = createFormat({ decimals, scale, trimZeros: false });
    const feedFmt = createFormat({ decimals: 1, scale, trimZeros: true });

    const programName = resolveProgramName(doc, params);
    let activeTool = resolveToolNumber(params);
    let eventNum = 1;
    let curX = 0;
    let curY = 0;
    let curZ = params.safeZ ?? 5;
    let rapidZ = params.safeZ ?? 5;
    let activeComp: RadiusCompMode = 'none';

    const isNativeCycleLayer = (layer: IgmLayer): boolean =>
      Boolean(
        layer.visible &&
          layer.semanticCycle &&
          (layer.semanticCycle.kind === 'rect_pocket' ||
            layer.semanticCycle.kind === 'circ_pocket' ||
            ((layer.semanticCycle.kind === 'drill' || layer.semanticCycle.kind === 'peck_drill') &&
              (layer.semanticCyclePositions?.length ?? 0) > 0)),
      );

    const writer = new PostWriter();

    walkIgmDocument(doc, params, {
      onOpen() {
        writer.writeLine(`PN${programName} ${unitCode};`);
        if (params.initCode) {
          for (const line of params.initCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }
      },

      onLayerStart(event) {
        if (!isNativeCycleLayer(event.layer)) return;
        if (event.passIndex > 0) return false;

        const layerTool = event.layer.segments.find(
          (s) => s.toolNumber !== undefined && s.toolNumber > 0,
        )?.toolNumber;
        if (layerTool !== undefined) {
          activeTool = layerTool;
        }

        const c = event.layer.semanticCycle!;
        if (
          (c.kind === 'drill' || c.kind === 'peck_drill') &&
          event.layer.semanticCyclePositions &&
          event.layer.semanticCyclePositions.length > 0
        ) {
          const zr = evalIgmExpr(c.retractZ, {});
          const surf = evalIgmExpr(c.surfaceZ, {});
          const depthVal = evalIgmExpr(c.depth, {});
          const ze = depthVal <= 0 ? surf + depthVal : surf - depthVal;
          const zc = c.kind === 'peck_drill' ? Math.abs(evalIgmExpr(c.peckDepth, {})) : undefined;
          const fz = Math.abs(evalIgmExpr(c.feed, {})) || (params.plungeFeedRate ?? 120);
          for (const h of event.layer.semanticCyclePositions) {
            const parts = [
              `N${eventNum++}`,
              'G100',
              `XA${coordFmt.format(h.x)}`,
              `YA${coordFmt.format(h.y)}`,
              `ZR${coordFmt.format(zr)}`,
              `ZE${coordFmt.format(ze)}`,
              zc !== undefined && zc > 0 ? `ZC${coordFmt.format(zc)}` : false,
              `FZ${feedFmt.format(fz)}`,
              activeTool > 0 ? `T${activeTool}` : false,
            ];
            writer.writeLine(`${parts.filter(Boolean).join(' ')};`);
          }
          return false;
        }
        if (c.kind === 'rect_pocket') {
          const cx = evalIgmExpr(c.centerX, {});
          const cy = evalIgmExpr(c.centerY, {});
          const lx = Math.abs(evalIgmExpr(c.lengthX, {}));
          const wy = Math.abs(evalIgmExpr(c.widthY, {}));
          const xb = cx - lx / 2;
          const yb = cy - wy / 2;
          const xe = cx + lx / 2;
          const ye = cy + wy / 2;
          const zr = evalIgmExpr(c.retractZ, {});
          const surf = evalIgmExpr(c.surfaceZ, {});
          const depthVal = evalIgmExpr(c.depth, {});
          const ze = depthVal <= 0 ? surf + depthVal : surf - depthVal;
          const zc = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : undefined;
          const cr = c.cornerRadius ? Math.max(0, evalIgmExpr(c.cornerRadius, {})) : 0;
          const fin = c.finishAllowance ? Math.max(0, evalIgmExpr(c.finishAllowance, {})) : 0;
          const dir = c.clockwise ? 'D1' : 'D2';
          const f = Math.abs(evalIgmExpr(c.feed, {})) || (params.feedRate ?? 600);
          const fz = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) : undefined;
          const parts = [
            `N${eventNum++}`,
            'G105',
            `XB${coordFmt.format(xb)}`,
            `YB${coordFmt.format(yb)}`,
            `XE${coordFmt.format(xe)}`,
            `YE${coordFmt.format(ye)}`,
            `ZR${coordFmt.format(zr)}`,
            `ZE${coordFmt.format(ze)}`,
            ...(zc ? [`ZC${coordFmt.format(zc)}`] : []),
            ...(cr > 0 ? [`CR${coordFmt.format(cr)}`] : []),
            ...(fin > 0 ? [`FC${coordFmt.format(fin)}`] : []),
            dir,
            `F${feedFmt.format(f)}`,
            ...(fz ? [`FZ${feedFmt.format(fz)}`] : []),
            `T${activeTool};`,
          ];
          writer.writeLine(parts.join(' '));
          curX = cx;
          curY = cy;
          curZ = zr;
        } else if (c.kind === 'circ_pocket') {
          const cx = evalIgmExpr(c.centerX, {});
          const cy = evalIgmExpr(c.centerY, {});
          const r = Math.abs(evalIgmExpr(c.radius, {}));
          const zr = evalIgmExpr(c.retractZ, {});
          const surf = evalIgmExpr(c.surfaceZ, {});
          const depthVal = evalIgmExpr(c.depth, {});
          const ze = depthVal <= 0 ? surf + depthVal : surf - depthVal;
          const zc = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : undefined;
          const fin = c.finishAllowance ? Math.max(0, evalIgmExpr(c.finishAllowance, {})) : 0;
          const dir = c.clockwise ? 'D1' : 'D2';
          const f = Math.abs(evalIgmExpr(c.feed, {})) || (params.feedRate ?? 600);
          const fz = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) : undefined;
          const parts = [
            `N${eventNum++}`,
            'G106',
            `XC${coordFmt.format(cx)}`,
            `YC${coordFmt.format(cy)}`,
            `R${coordFmt.format(r)}`,
            `ZR${coordFmt.format(zr)}`,
            `ZE${coordFmt.format(ze)}`,
            ...(zc ? [`ZC${coordFmt.format(zc)}`] : []),
            ...(fin > 0 ? [`FC${coordFmt.format(fin)}`] : []),
            dir,
            `F${feedFmt.format(f)}`,
            ...(fz ? [`FZ${feedFmt.format(fz)}`] : []),
            `T${activeTool};`,
          ];
          writer.writeLine(parts.join(' '));
          curX = cx;
          curY = cy;
          curZ = zr;
        }
        return false;
      },

      onToolChange(event) {
        if (event.toolNumber > 0) {
          activeTool = event.toolNumber;
        }
      },

      onRapid(event) {
        if (event.to.z > curZ) {
          rapidZ = event.to.z;
        }
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onLinear(event) {
        const xyChanged =
          Math.abs(event.to.x - curX) > 1e-4 || Math.abs(event.to.y - curY) > 1e-4;
        if (event.segment?.comp !== undefined) activeComp = event.segment.comp;

        if (!xyChanged) {
          curZ = event.to.z;
          return;
        }

        const feed = event.feedRate ?? params.feedRate ?? 600;
        writer.writeLine(
          `N${eventNum++} G101 XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} ZB${coordFmt.format(curZ)} XE${coordFmt.format(event.to.x)} YE${coordFmt.format(event.to.y)} ZE${coordFmt.format(event.to.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
          event.sourceLine,
        );
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onCircular(event) {
        if (event.segment.comp !== undefined) activeComp = event.segment.comp;
        const feed = event.feedRate ?? params.feedRate ?? 600;
        if (event.plane !== 'XY' || params.supportArcs === false) {
          const pts = linearizeArc(event.segment);
          for (const pt of pts) {
            writer.writeLine(
              `N${eventNum++} G101 XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} ZB${coordFmt.format(curZ)} XE${coordFmt.format(pt.x)} YE${coordFmt.format(pt.y)} ZE${coordFmt.format(pt.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
              event.sourceLine,
            );
            curX = pt.x;
            curY = pt.y;
            curZ = pt.z;
          }
          return;
        }

        const gCode = event.clockwise ? 'G102' : 'G103';
        writer.writeLine(
          `N${eventNum++} ${gCode} XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} XE${coordFmt.format(event.to.x)} YE${coordFmt.format(event.to.y)} XC${coordFmt.format(event.center.x)} YC${coordFmt.format(event.center.y)} ZE${coordFmt.format(event.to.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
          event.sourceLine,
        );
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onClose() {
        if (params.endCode) {
          for (const line of params.endCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }
        writer.writeLine(`N${eventNum} M02;`);
        writer.writeLine('%');
      },
    });

    return writer.build();
  }

  generate(doc: IgmDocument, params?: PostProcessorParams): string {
    return this.generateResult(doc, params).code;
  }

  generateFromProgram(
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    return emitPrototrakFromProgram(program, params);
  }
}
