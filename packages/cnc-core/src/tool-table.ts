import type { IgmTool, IgmToolType } from '@kmxcnc/igm';
import { inchesToMm, mmToInches, type LengthUnit } from './units';

interface RowToken {
  value: string;
  quoted: boolean;
}

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const SHAPE_FILE_RE = /\.(?:wrl|stl|3mf|obj|step|stp|glb|gltf|png|jpe?g|bmp|svg)$/i;

function tokenizeToolRow(line: string): RowToken[] {
  const tokens: RowToken[] = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    while (i < len && /\s/.test(line[i]!)) {
      i++;
    }
    if (i >= len) break;

    if (line[i] === '"') {
      i++; // skip opening quote
      let value = '';
      while (i < len && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < len && line[i + 1] === '"') {
          value += '"';
          i += 2;
        } else {
          value += line[i]!;
          i++;
        }
      }
      if (i < len && line[i] === '"') {
        i++; // skip closing quote
      }
      tokens.push({ value, quoted: true });
    } else {
      let value = '';
      while (i < len && !/\s/.test(line[i]!) && line[i] !== '"') {
        value += line[i]!;
        i++;
      }
      tokens.push({ value, quoted: false });
    }
  }

  return tokens;
}

const LASER_TAG_RE = /\s*\[(?:M100\s+)?(?:P(\d+(?:\.\d+)?))?\s*(?:Q(\d+(?:\.\d+)?))?\]\s*$/i;

function extractLaserParams(rawComment: string): {
  name: string;
  laserPpi?: number;
  laserPowerPct?: number;
} {
  const m = rawComment.match(LASER_TAG_RE);
  if (!m || (!m[1] && !m[2])) {
    return { name: rawComment };
  }
  const laserPpi = m[1] !== undefined ? Number(m[1]) : undefined;
  const laserPowerPct = m[2] !== undefined ? Number(m[2]) : undefined;
  const name = rawComment.slice(0, m.index).trim();
  return {
    name,
    ...(laserPpi !== undefined && Number.isFinite(laserPpi) ? { laserPpi } : {}),
    ...(laserPowerPct !== undefined && Number.isFinite(laserPowerPct) ? { laserPowerPct } : {}),
  };
}

function formatToolComment(tool: IgmTool): string {
  const baseName = (tool.name ?? '').replace(LASER_TAG_RE, '').trim();
  const hasPpi = tool.laserPpi !== undefined && Number.isFinite(tool.laserPpi) && tool.laserPpi > 0;
  const hasPower =
    tool.laserPowerPct !== undefined &&
    Number.isFinite(tool.laserPowerPct) &&
    tool.laserPowerPct >= 0;
  if (tool.type !== 'laser' && !hasPpi && !hasPower) {
    return baseName;
  }
  const parts: string[] = [];
  if (hasPpi) parts.push(`P${Math.round(tool.laserPpi! * 100) / 100}`);
  if (hasPower) parts.push(`Q${Math.round(Math.min(100, Math.max(0, tool.laserPowerPct!)) * 100) / 100}`);
  const display = baseName || 'Laser';
  return parts.length > 0 ? `${display} [${parts.join(' ')}]` : display;
}

function inferToolType(comment: string): IgmToolType {
  const lower = comment.toLowerCase();
  if (lower.includes('ball')) return 'ball';
  if (lower.includes('bull')) return 'bullnose';
  if (/v-?bit/.test(lower)) return 'vbit';
  if (lower.includes('drill')) return 'drill';
  if (lower.includes('laser')) return 'laser';
  return 'flat';
}

function toCanonicalMm(value: number, units: LengthUnit): number {
  return units === 'in' ? inchesToMm(value) : value;
}

function fromCanonicalMm(valueMm: number, units: LengthUnit): number {
  return units === 'in' ? mmToInches(valueMm) : valueMm;
}

function quoteToolField(value: string | undefined): string {
  const safe = (value ?? '').replace(/"/g, '\\"');
  return `"${safe}"`;
}

/**
 * Parses KMotionX `data/Default.tbl` whitespace-delimited tool table rows:
 * `SLOT ID LENGTH DIAMETER [XOFFSET YOFFSET [FEEDTIME FEEDDIST]] [COMMENT] [IMAGE]`
 *
 * Converts linear dimensions (`length`, `diameter`, `xOffset`, `yOffset`) from
 * `units` (default `'in'`) to canonical millimeters (`mm`), infers `IgmToolType`
 * from the comment, and preserves `id`, `feedTime`, `feedDist`, and `shapeFile`.
 */
export function parseToolTable(content: string, units: LengthUnit = 'in'): IgmTool[] {
  const tools: IgmTool[] = [];
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) {
      continue;
    }

    const tokens = tokenizeToolRow(trimmed);
    if (tokens.length < 4) continue;

    // Skip header row (e.g. "SLOT ID LENGTH DIAMETER ...") or non-numeric rows
    if (
      tokens[0]!.quoted ||
      !NUMERIC_TOKEN_RE.test(tokens[0]!.value) ||
      !NUMERIC_TOKEN_RE.test(tokens[1]!.value) ||
      !NUMERIC_TOKEN_RE.test(tokens[2]!.value) ||
      !NUMERIC_TOKEN_RE.test(tokens[3]!.value)
    ) {
      continue;
    }

    const slot = Number.parseInt(tokens[0]!.value, 10);
    const id = Number.parseInt(tokens[1]!.value, 10);
    const rawLength = Number.parseFloat(tokens[2]!.value);
    const rawDiameter = Number.parseFloat(tokens[3]!.value);

    if (!Number.isFinite(slot) || !Number.isFinite(rawLength) || !Number.isFinite(rawDiameter)) {
      continue;
    }

    // Parse up to 4 optional numeric columns: XOFFSET, YOFFSET, FEEDTIME, FEEDDIST
    let idx = 4;
    const optionalNums: number[] = [];
    while (
      idx < tokens.length &&
      optionalNums.length < 4 &&
      !tokens[idx]!.quoted &&
      NUMERIC_TOKEN_RE.test(tokens[idx]!.value)
    ) {
      optionalNums.push(Number.parseFloat(tokens[idx]!.value));
      idx++;
    }

    const rawXOffset = optionalNums[0];
    const rawYOffset = optionalNums[1];
    const rawFeedTime = optionalNums[2];
    const rawFeedDist = optionalNums[3];

    const rest = tokens.slice(idx);
    let comment = '';
    let shapeFile = '';

    if (rest.length === 1) {
      const only = rest[0]!.value.trim();
      if (SHAPE_FILE_RE.test(only)) {
        shapeFile = only;
      } else {
        comment = only;
      }
    } else if (rest.length >= 2) {
      if (rest[0]!.quoted) {
        comment = rest[0]!.value.trim();
        shapeFile = rest[1]!.value.trim();
      } else {
        const last = rest[rest.length - 1]!;
        if (last.quoted || SHAPE_FILE_RE.test(last.value) || /[\\/]/.test(last.value)) {
          shapeFile = last.value.trim();
          comment = rest
            .slice(0, -1)
            .map((t) => t.value.trim())
            .filter(Boolean)
            .join(' ');
        } else {
          comment = rest
            .map((t) => t.value.trim())
            .filter(Boolean)
            .join(' ');
        }
      }
    }

    const toolNumber = slot > 0 ? slot : id;
    const { name: cleanName, laserPpi, laserPowerPct } = extractLaserParams(comment);
    const inferredType =
      laserPpi !== undefined || laserPowerPct !== undefined ? 'laser' : inferToolType(cleanName);
    const tool: IgmTool = {
      number: toolNumber,
      ...(Number.isFinite(id) ? { id } : {}),
      type: inferredType,
      diameter: toCanonicalMm(rawDiameter, units),
      length: toCanonicalMm(rawLength, units),
      ...(rawXOffset !== undefined && Number.isFinite(rawXOffset)
        ? { xOffset: toCanonicalMm(rawXOffset, units) }
        : {}),
      ...(rawYOffset !== undefined && Number.isFinite(rawYOffset)
        ? { yOffset: toCanonicalMm(rawYOffset, units) }
        : {}),
      ...(rawFeedTime !== undefined && Number.isFinite(rawFeedTime)
        ? { feedTime: rawFeedTime }
        : {}),
      ...(rawFeedDist !== undefined && Number.isFinite(rawFeedDist)
        ? { feedDist: rawFeedDist }
        : {}),
      ...(laserPpi !== undefined ? { laserPpi } : {}),
      ...(laserPowerPct !== undefined ? { laserPowerPct } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(shapeFile ? { shapeFile } : {}),
    };

    tools.push(tool);
  }

  return tools;
}

const TOOL_TABLE_HEADER =
  'SLOT    ID        LENGTH         DIAMETER        XOFFSET        YOFFSET        FEEDTIME        FEEDDIST   COMMENT     IMAGE';

/**
 * Serializes `IgmTool[]` back to KMotionX `data/Default.tbl` format without
 * disturbing KMotionX's column layout or losing `XOFFSET`/`YOFFSET`/`FEEDTIME`/`FEEDDIST`.
 */
export function serializeToolTable(
  tools: readonly IgmTool[],
  units: LengthUnit = 'in',
): string {
  const lines: string[] = [TOOL_TABLE_HEADER, ''];
  const sorted = [...tools].sort((a, b) => a.number - b.number);

  for (const tool of sorted) {
    const slot = Math.max(0, Math.round(tool.number));
    const id = tool.id !== undefined && Number.isFinite(tool.id) ? Math.round(tool.id) : 1000 + slot;
    const length = fromCanonicalMm(Number.isFinite(tool.length) ? tool.length : 0, units);
    const diameter = fromCanonicalMm(Number.isFinite(tool.diameter) ? tool.diameter : 0, units);
    const xOffset = fromCanonicalMm(tool.xOffset ?? 0, units);
    const yOffset = fromCanonicalMm(tool.yOffset ?? 0, units);
    const feedTime = Number.isFinite(tool.feedTime) ? tool.feedTime! : 0;
    const feedDist = Number.isFinite(tool.feedDist) ? tool.feedDist! : 0;

    const row = [
      String(slot).padStart(3),
      String(id).padStart(6),
      length.toFixed(6).padStart(15),
      diameter.toFixed(6).padStart(15),
      xOffset.toFixed(6).padStart(15),
      yOffset.toFixed(6).padStart(15),
      feedTime.toFixed(1).padStart(15),
      feedDist.toFixed(1).padStart(15),
      quoteToolField(formatToolComment(tool)),
      quoteToolField(tool.shapeFile),
    ].join(' ');

    lines.push(row);
  }

  return `${lines.join('\n')}\n`;
}
