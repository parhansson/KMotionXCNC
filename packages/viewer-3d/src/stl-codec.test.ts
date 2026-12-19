import { describe, expect, it } from 'vitest';
import { meshToBinaryStl, parseStlBuffer } from './stl-codec';

describe('stl-codec', () => {
  it('round-trips an indexed MeshGeometryData through binary STL', () => {
    const mesh = {
      positions: new Float32Array([
        0, 0, 0,
        10, 0, 0,
        10, 10, 0,
        0, 10, 0,
      ]),
      normals: new Float32Array([
        0, 0, 1,
        0, 0, 1,
        0, 0, 1,
        0, 0, 1,
      ]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    };

    const stlBytes = meshToBinaryStl(mesh, 'KMXCNC Test');
    expect(stlBytes.byteLength).toBe(84 + 2 * 50);

    const copy = new Uint8Array(stlBytes.byteLength);
    copy.set(stlBytes);
    const parsed = parseStlBuffer(copy.buffer);
    expect(parsed.positions.length).toBe(18);
    expect(parsed.normals.length).toBe(18);
    // Outward normal should be +Z
    expect(parsed.normals[2]).toBeCloseTo(1, 5);
    expect(parsed.positions[3]).toBeCloseTo(10, 5);
    expect(parsed.positions[7]).toBeCloseTo(10, 5);
  });

  it('parses ASCII STL files without external dependencies', () => {
    const ascii = `solid unit
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 5 0 0
    vertex 0 5 0
  endloop
endfacet
endsolid unit
`;
    const buf = new TextEncoder().encode(ascii).buffer;
    const parsed = parseStlBuffer(buf);
    expect(parsed.positions.length).toBe(9);
    expect(parsed.positions[3]).toBeCloseTo(5, 5);
    expect(parsed.positions[7]).toBeCloseTo(5, 5);
    expect(parsed.normals[2]).toBeCloseTo(1, 5);
  });
});
