import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import * as opentype from 'opentype.js';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PDF_OPS as OPS, operatorListToIgm, parsePdfToIgm, type PdfOperatorListLike } from './pdf-to-igm';

const require = createRequire(import.meta.url);
// PDF.js' Node factory expects an absolute filesystem path, including the trailing separator.
const standardFontDataUrl = join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') + sep;
const PT_TO_MM = 25.4 / 72;
const STANDARD_FONTS = [
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
];

/** Builds a minimal valid single-page PDF containing a 72x72 pt (1x1 in = 25.4x25.4 mm) stroked box + text. */
function buildMinimalPdf(streamContent: string, baseFont = 'Helvetica'): Uint8Array {
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /${baseFont} >>\nendobj\n`,
    `5 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Deliberately different outlines make a wrong cmap choice observable without mocking font APIs. */
function buildMappingFont(): opentype.Font {
  const rectangle = (width: number, height: number) => {
    const path = new opentype.Path();
    path.moveTo(0, 0);
    path.lineTo(width, 0);
    path.lineTo(width, height);
    path.lineTo(0, height);
    path.close();
    return path;
  };
  return new opentype.Font({
    familyName: 'PdfMappingTest',
    styleName: 'Regular',
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyphs: [
      new opentype.Glyph({ name: '.notdef', advanceWidth: 1000, path: new opentype.Path() }),
      new opentype.Glyph({ name: 'A', unicode: 65, advanceWidth: 1000, path: rectangle(200, 700) }),
      new opentype.Glyph({ name: 'Z', unicode: 90, advanceWidth: 1000, path: rectangle(800, 300) }),
      new opentype.Glyph({ name: 'pdfMapped', unicode: 0xe001, advanceWidth: 1000, path: rectangle(400, 600) }),
    ],
  });
}

function textOperators(glyph: { unicode: string; fontChar?: string; isSpace?: boolean; width?: number }): PdfOperatorListLike {
  return {
    fnArray: [OPS.beginText, OPS.setFont, OPS.setTextMatrix, OPS.showText, OPS.endText],
    argsArray: [[], ['test-font', 20], [1, 0, 0, 1, 10, 20], [[{ width: 1000, ...glyph }]], []],
  };
}

/** Binary-safe PDF writer: offsets and stream lengths are bytes, not UTF-8 string lengths. */
function buildEmbeddedSubsetPdf(font: opentype.Font): Uint8Array {
  const fontData = Array.from(new Uint8Array(font.toArrayBuffer()), (byte) => String.fromCharCode(byte)).join('');
  const content = 'BT /F1 20 Tf 1 0 0 1 10 20 Tm (A) Tj ET';
  // The text extraction value is Z, while encoded A must retain A's narrow, tall outline.
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Test def /CMapType 2 def',
    '1 begincodespacerange <00> <FF> endcodespacerange',
    '1 beginbfchar <41> <005A> endbfchar',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n');
  const stream = (data: string, extra = '') => `<< /Length ${data.length} ${extra} >>\nstream\n${data}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+PdfMappingTest /FirstChar 65 /LastChar 65 /Widths [1000] /Encoding << /Type /Encoding /Differences [65 /A] >> /FontDescriptor 6 0 R /ToUnicode 8 0 R >>',
    stream(content),
    '<< /Type /FontDescriptor /FontName /ABCDEF+PdfMappingTest /Flags 32 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile3 7 0 R >>',
    stream(fontData, '/Subtype /OpenType'),
    stream(cmap),
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(pdf, (char) => char.charCodeAt(0));
}

/** Builds a minimal valid PDF 1.5 with two Optional Content Groups: "Cut" (ON) and "Dimensions" (OFF). */
function buildLayeredPdf(streamContent: string): Uint8Array {
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R 7 0 R] /D << /ON [6 0 R] /OFF [7 0 R] >> >> >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties << /MC0 6 0 R /MC1 7 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '6 0 obj\n<< /Type /OCG /Name (Cut) >>\nendobj\n',
    '7 0 obj\n<< /Type /OCG /Name (Dimensions) >>\nendobj\n',
  ];

  let pdf = '%PDF-1.5\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

describe('pdf-to-igm', () => {
  it.each(STANDARD_FONTS)('extracts actual %s standard-font outlines in mm', async (baseFont) => {
    const result = await parsePdfToIgm(
      buildMinimalPdf('BT /F1 24 Tf 1 0 0 1 10 20 Tm (ABC) Tj ET', baseFont),
      { standardFontDataUrl },
    );

    expect(result.textGlyphCount).toBe(3);
    expect(result.doc.units).toBe('mm');
    expect(result.doc.layers).toHaveLength(1);
    expect(result.doc.layers[0]!.id).toBe('pdf-text');
    expect(result.doc.layers[0]!.segments.length).toBeGreaterThan(10);
    expect(result.warnings.some((warning) => /stroke font/i.test(warning))).toBe(false);
    const { min, max } = result.doc.bounds;
    for (const value of [min.x, min.y, max.x, max.y]) expect(Number.isFinite(value)).toBe(true);
    expect(min.x).toBeGreaterThan(2);
    expect(min.y).toBeGreaterThan(3);
    expect(max.x - min.x).toBeGreaterThan(5);
    expect(max.x - min.x).toBeLessThan(30);
    expect(max.y - min.y).toBeGreaterThan(2);
    expect(max.y - min.y).toBeLessThan(12);
  });

  it('uses ZapfDingbats fontChar mappings rather than its extracted Unicode symbols', async () => {
    // Code 0x21 is a scissors symbol; PDF.js maps it into its generated font cmap,
    // not necessarily U+2701. Looking up extracted Unicode silently yields .notdef.
    const result = await parsePdfToIgm(
      buildMinimalPdf('BT /F1 24 Tf 1 0 0 1 10 20 Tm (!) Tj ET', 'ZapfDingbats'),
      { standardFontDataUrl },
    );
    expect(result.textGlyphCount).toBe(1);
    expect(result.doc.layers.find((layer) => layer.id === 'pdf-text')!.segments.length).toBeGreaterThan(20);
    expect(result.doc.bounds.max.x - result.doc.bounds.min.x).toBeGreaterThan(3);
    expect(result.doc.bounds.max.y - result.doc.bounds.min.y).toBeGreaterThan(3);
    expect(result.warnings.some((warning) => /stroke font/i.test(warning))).toBe(false);
  });

  it.each([false, true])('selects fontChar only for PDF.js parsed fonts (pdfJs=%s)', (pdfJs) => {
    const result = operatorListToIgm({
      operatorList: textOperators({ unicode: 'A', fontChar: '\ue001' }),
      parsedFonts: new Map([['test-font', buildMappingFont()]]),
      pdfJsFontNames: pdfJs ? new Set(['test-font']) : new Set(),
    });
    expect(result.textGlyphCount).toBe(1);
    const segments = result.doc.layers[0]!.segments;
    expect(segments).toHaveLength(4);
    expect(segments[segments.length - 1]!.end).toEqual(segments[0]!.start);
    expect(result.doc.bounds.max.x - result.doc.bounds.min.x).toBeCloseTo((pdfJs ? 8 : 4) * PT_TO_MM, 5);
    expect(result.doc.bounds.max.y - result.doc.bounds.min.y).toBeCloseTo((pdfJs ? 12 : 14) * PT_TO_MM, 5);
    expect(result.warnings).toEqual([]);
  });

  it('accepts PDF.js nested typed-array text matrices and preserves closed outlines', () => {
    const operatorList = textOperators({ unicode: 'A' });
    operatorList.argsArray[2] = [new Float32Array([1, 0, 0, 1, 10, 20])];
    const result = operatorListToIgm({
      operatorList,
      parsedFonts: new Map([['test-font', buildMappingFont()]]),
    });

    const segments = result.doc.layers[0]!.segments;
    expect(segments).toHaveLength(4);
    expect(segments[segments.length - 1]!.end).toEqual(segments[0]!.start);
    expect(result.doc.bounds.min.x).toBeCloseTo(10 * PT_TO_MM, 5);
    expect(result.doc.bounds.min.y).toBeCloseTo(20 * PT_TO_MM, 5);
    expect(result.doc.bounds.max.x).toBeCloseTo(14 * PT_TO_MM, 5);
    expect(result.doc.bounds.max.y).toBeCloseTo(34 * PT_TO_MM, 5);
  });

  it('keeps caller-supplied fallback fonts on Unicode even for a missing PDF.js font', () => {
    const result = operatorListToIgm({
      operatorList: textOperators({ unicode: 'A', fontChar: '\ue001' }),
      fallbackFont: buildMappingFont(),
      pdfJsFontNames: new Set(['test-font']),
    });
    expect(result.doc.bounds.max.x - result.doc.bounds.min.x).toBeCloseTo(4 * PT_TO_MM, 5);
    expect(result.doc.bounds.max.y - result.doc.bounds.min.y).toBeCloseTo(14 * PT_TO_MM, 5);
    expect(result.warnings).toEqual([]);
  });

  it.each([' ', '\t', '\u00a0'])('retains a non-space PDF glyph whose extracted Unicode is whitespace %j', (unicode) => {
    const result = operatorListToIgm({
      operatorList: textOperators({ unicode, fontChar: '\ue001', isSpace: false }),
      parsedFonts: new Map([['test-font', buildMappingFont()]]),
      pdfJsFontNames: new Set(['test-font']),
    });
    expect(result.textGlyphCount).toBe(1);
    const segments = result.doc.layers[0]!.segments;
    expect(segments).toHaveLength(4);
    expect(segments[segments.length - 1]!.end).toEqual(segments[0]!.start);
    expect(result.doc.bounds.max.x - result.doc.bounds.min.x).toBeCloseTo(8 * PT_TO_MM, 5);
  });

  it('skips explicit PDF space glyphs even when fontChar has an outline', () => {
    const result = operatorListToIgm({
      operatorList: textOperators({ unicode: ' ', fontChar: '\ue001', isSpace: true }),
      parsedFonts: new Map([['test-font', buildMappingFont()]]),
      pdfJsFontNames: new Set(['test-font']),
    });
    expect(result.textGlyphCount).toBe(0);
    expect(result.doc.layers).toHaveLength(0);
  });

  it('preserves Unicode stroke fallback and a warning when standard font assets are missing', async () => {
    const result = await parsePdfToIgm(
      buildMinimalPdf('BT /F1 20 Tf 1 0 0 1 10 20 Tm (A) Tj ET'),
      { standardFontDataUrl: join(standardFontDataUrl, 'missing-assets') + sep },
    );
    expect(result.textGlyphCount).toBe(1);
    expect(result.doc.layers.find((layer) => layer.id === 'pdf-text')!.segments).toHaveLength(3);
    expect(result.warnings.some((warning) => /stroke font/i.test(warning))).toBe(true);
  });

  it('extracts an embedded subset outline independently of its ToUnicode mapping', async () => {
    const result = await parsePdfToIgm(buildEmbeddedSubsetPdf(buildMappingFont()));
    expect(result.textGlyphCount).toBe(1);
    const segments = result.doc.layers[0]!.segments;
    expect(segments).toHaveLength(4);
    expect(segments[segments.length - 1]!.end).toEqual(segments[0]!.start);
    expect(result.doc.bounds.max.x - result.doc.bounds.min.x).toBeCloseTo(4 * PT_TO_MM, 4);
    expect(result.doc.bounds.max.y - result.doc.bounds.min.y).toBeCloseTo(14 * PT_TO_MM, 4);
    expect(result.warnings.some((warning) => /stroke font/i.test(warning))).toBe(false);
  });

  it('converts PDF constructPath rectangles and colors directly to mm IGM layers', () => {
    // 72 pt x 36 pt = 25.4 mm x 12.7 mm
    const opList = {
      fnArray: [
        OPS.setStrokeRGBColor,
        OPS.constructPath,
        OPS.stroke,
        OPS.setStrokeRGBColor,
        OPS.constructPath,
        OPS.endPath, // Clipping path — must be discarded
      ],
      argsArray: [
        [255, 0, 0],
        [[OPS.rectangle], [0, 0, 72, 36]],
        [],
        [0, 0, 255],
        [[OPS.rectangle], [0, 0, 200, 200]],
        [],
      ],
    };

    const { doc } = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
    });

    expect(doc.layers).toHaveLength(1);
    expect(doc.layers[0]!.id).toBe('pdf-stroke-#ff0000');
    expect(doc.layers[0]!.segments).toHaveLength(4);
    expect(doc.bounds.min.x).toBeCloseTo(0, 4);
    expect(doc.bounds.min.y).toBeCloseTo(0, 4);
    expect(doc.bounds.max.x).toBeCloseTo(25.4, 3);
    expect(doc.bounds.max.y).toBeCloseTo(12.7, 3);
  });

  it('flattens cubic Bezier curves and respects CTM save/restore transforms', () => {
    const opList = {
      fnArray: [
        OPS.save,
        OPS.transform,
        OPS.constructPath,
        OPS.stroke,
        OPS.restore,
      ],
      argsArray: [
        [],
        [1, 0, 0, 1, 72, 0], // translate +72pt (+25.4mm) in X
        [[OPS.moveTo, OPS.curveTo], [0, 0, 0, 72, 72, 72, 72, 0]],
        [],
        [],
      ],
    };

    const { doc } = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
      options: { curveToleranceMm: 0.2 },
    });

    expect(doc.layers).toHaveLength(1);
    expect(doc.layers[0]!.segments.length).toBeGreaterThan(4);
    expect(doc.bounds.min.x).toBeCloseTo(25.4, 2);
    expect(doc.bounds.max.x).toBeCloseTo(50.8, 2);
    expect(doc.bounds.max.y).toBeGreaterThan(10);
  });

  it('places OPS.showText in a separate optional pdf-text layer', () => {
    const opList = {
      fnArray: [
        OPS.constructPath,
        OPS.stroke,
        OPS.beginText,
        OPS.setFont,
        OPS.setTextMatrix,
        OPS.showText,
        OPS.endText,
      ],
      argsArray: [
        [[OPS.rectangle], [0, 0, 72, 72]],
        [],
        [],
        ['Helvetica', 24],
        [1, 0, 0, 1, 10, 20],
        [[{ unicode: 'K', width: 667 }, { unicode: 'M', width: 833 }, { unicode: 'X', width: 667 }]],
        [],
      ],
    };

    const withText = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
      options: { includeText: true, textLayerVisible: false },
    });

    expect(withText.textGlyphCount).toBe(3);
    const textLayer = withText.doc.layers.find((l) => l.id === 'pdf-text');
    expect(textLayer).toBeDefined();
    expect(textLayer!.visible).toBe(false);
    expect(textLayer!.segments.length).toBeGreaterThan(4);
    expect(withText.warnings.some((w) => w.includes('stroke font'))).toBe(true);

    const withoutText = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
      options: { includeText: false },
    });

    expect(withoutText.textGlyphCount).toBe(3);
    expect(withoutText.doc.layers.find((l) => l.id === 'pdf-text')).toBeUndefined();
    expect(withoutText.warnings.some((w) => w.includes('Skipped 3 text glyph'))).toBe(true);
  });

  it('parses a real PDF binary end-to-end via pdfjs-dist opcodes', async () => {
    const stream = [
      '1 0 0 RG',
      '0 0 72 72 re S',
      'BT',
      '/F1 18 Tf',
      '1 0 0 1 10 100 Tm',
      '(CNC) Tj',
      'ET',
    ].join('\n');

    const pdfBytes = buildMinimalPdf(stream);
    const result = await parsePdfToIgm(pdfBytes, { includeText: true });

    expect(result.pageCount).toBe(1);
    expect(result.pageNumber).toBe(1);
    expect(result.textGlyphCount).toBe(3);

    const strokeLayer = result.doc.layers.find((l) => l.id === 'pdf-stroke-#ff0000');
    const textLayer = result.doc.layers.find((l) => l.id === 'pdf-text');
    expect(strokeLayer).toBeDefined();
    expect(strokeLayer!.segments).toHaveLength(4);
    expect(textLayer).toBeDefined();
    expect(textLayer!.segments.length).toBeGreaterThan(0);
  });

  it('throws a clear error for legacy PostScript/EPS .ai files without PDF data', async () => {
    const legacyAi = new TextEncoder().encode(
      '%!PS-Adobe-3.0\n%%Creator: Adobe Illustrator(R) 8.0\n%%EOF\n',
    );
    await expect(parsePdfToIgm(legacyAi)).rejects.toThrow(/Create PDF Compatible File/i);
  });

  it('maps PDF Optional Content Groups (OCG) to named IGM layers with visibility', () => {
    const ocGroups = new Map([
      ['6R', { id: '6R', name: 'Cut', visible: true }],
      ['7R', { id: '7R', name: 'Dimensions', visible: false }],
    ]);

    const opList = {
      fnArray: [
        OPS.beginMarkedContentProps,
        OPS.setStrokeRGBColor,
        OPS.constructPath,
        OPS.stroke,
        OPS.endMarkedContent,
        OPS.beginMarkedContentProps,
        OPS.setStrokeRGBColor,
        OPS.constructPath,
        OPS.stroke,
        OPS.endMarkedContent,
        // Path outside any OCG falls back to color-based layer
        OPS.setStrokeRGBColor,
        OPS.constructPath,
        OPS.stroke,
      ],
      argsArray: [
        ['OC', { type: 'OCG', id: '6R' }],
        [255, 0, 0],
        [[OPS.rectangle], [0, 0, 72, 72]],
        [],
        [],
        ['OC', { type: 'OCG', id: '7R' }],
        [0, 128, 0],
        [[OPS.rectangle], [10, 10, 36, 36]],
        [],
        [],
        [0, 0, 255],
        [[OPS.rectangle], [5, 5, 18, 18]],
        [],
      ],
    };

    const { doc } = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
      optionalContentGroups: ocGroups,
    });

    expect(doc.layers).toHaveLength(3);
    const cut = doc.layers.find((l) => l.name === 'Cut');
    const dims = doc.layers.find((l) => l.name === 'Dimensions');
    const fallback = doc.layers.find((l) => l.id === 'pdf-stroke-#0000ff');

    expect(cut).toBeDefined();
    expect(cut!.visible).toBe(true);
    expect(cut!.color).toBe('#ff0000');
    expect(cut!.segments).toHaveLength(4);

    expect(dims).toBeDefined();
    expect(dims!.visible).toBe(false);
    expect(dims!.color).toBe('#008000');
    expect(dims!.segments).toHaveLength(4);

    expect(fallback).toBeDefined();
    expect(fallback!.segments).toHaveLength(4);

    // When disabled, falls back to color-based layers for all paths
    const colorOnly = operatorListToIgm({
      operatorList: opList,
      viewBox: [0, 0, 200, 200],
      optionalContentGroups: ocGroups,
      options: { useOptionalContentLayers: false },
    });
    expect(colorOnly.doc.layers.map((l) => l.id)).toEqual([
      'pdf-stroke-#ff0000',
      'pdf-stroke-#008000',
      'pdf-stroke-#0000ff',
    ]);
  });

  it('extracts real PDF/Illustrator OCG layers end-to-end via pdfjs-dist', async () => {
    const stream = [
      '/OC /MC0 BDC',
      '1 0 0 RG',
      '0 0 72 72 re S',
      'EMC',
      '/OC /MC1 BDC',
      '0 0 1 RG',
      '10 10 36 36 re S',
      'EMC',
    ].join('\n');

    const pdfBytes = buildLayeredPdf(stream);
    const result = await parsePdfToIgm(pdfBytes);

    const cutLayer = result.doc.layers.find((l) => l.name === 'Cut');
    const dimsLayer = result.doc.layers.find((l) => l.name === 'Dimensions');

    expect(cutLayer).toBeDefined();
    expect(cutLayer!.visible).toBe(true);
    expect(cutLayer!.color).toBe('#ff0000');
    expect(cutLayer!.segments).toHaveLength(4);

    expect(dimsLayer).toBeDefined();
    expect(dimsLayer!.visible).toBe(false);
    expect(dimsLayer!.color).toBe('#0000ff');
    expect(dimsLayer!.segments).toHaveLength(4);
  });
});
