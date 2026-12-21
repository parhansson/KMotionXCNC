import { describe, expect, it } from 'vitest';
import {
  KINEMATICS_MODELS,
  getKinematicsLinkSegments,
  getKinematicsToolPose,
  parseKinematicsTxt,
  serializeKinematicsTxt,
} from './kinematics';

describe('KMotionX Kinematics (data/Kinematics.txt & 5-axis/robot poses)', () => {
  it.each([
    ['5AxisTableAC', [1, 0, 0]],
    ['Kinematics5AxisTableAB', [0, 1, 0]],
    ['5AxisTableBC', [0, 1, 0]],
    ['Kinematics5AxisTableAGimbalB', [1, 0, 0]],
    ['5AxisGimbalAB', [1, 0, 0]],
    ['5AxisGimbalCB', [0, 1, 0]],
  ] as const)('locks combined rotation order for %s in workpiece coordinates', (type, expected) => {
    const pose = getKinematicsToolPose({ type, params: {} }, { x: 7, y: -8, z: 9, a: 90, b: 90, c: 90 });
    expect(pose.tip).toEqual({ x: 7, y: -8, z: 9 });
    [pose.axis.x, pose.axis.y, pose.axis.z].forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 10));
  });

  it('distinguishes table, head and hybrid with intermediate rather than end angles', () => {
    const p = { x: 0, y: 0, z: 0, a: 30, b: 60 };
    const pose = (type: '5AxisGimbalAB' | 'Kinematics5AxisTableAGimbalB' | 'Kinematics5AxisTableAB') =>
      getKinematicsToolPose({ type, params: {} }, p).axis;
    expect(pose('5AxisGimbalAB').y).toBeCloseTo(-0.25);
    expect(pose('Kinematics5AxisTableAGimbalB').y).toBeCloseTo(0.25);
    expect(pose('Kinematics5AxisTableAB').x).toBeCloseTo(-0.75);
  });

  it('keeps the fixed-axis models vertical even with programmed rotary coordinates', () => {
    const fixed = KINEMATICS_MODELS.filter(m => !m.category.startsWith('5axis-'));
    expect(fixed).toHaveLength(7);
    for (const model of fixed) {
      expect(model.getToolPose({ x: 1, y: 2, z: 3, a: 45, b: 80, c: 70 }, {}))
        .toMatchObject({ tip: { x: 1, y: 2, z: 3 }, axis: { x: 0, y: 0, z: 1 } });
    }
  });
  it('defaults to Cartesian when Kinematics.txt is missing or empty', () => {
    expect(parseKinematicsTxt(null)).toEqual({ type: 'Cartesian', params: {}, fromFile: false });
    expect(parseKinematicsTxt('')).toEqual({ type: 'Cartesian', params: {}, fromFile: false });
    expect(serializeKinematicsTxt({ type: 'Cartesian', params: {} })).toBe('');
  });

  it('parses and round-trips KMotionX Kinematics.txt class name and GetParameter values', () => {
    const raw = [
      'Kinematics5AxisTableAB',
      'BTableAZeroZZero = 4.5',
      'ASaddleYCenterpoint 1.25',
      'MaxCorrPerIteration=0.5',
    ].join('\n');

    const parsed = parseKinematicsTxt(raw);
    expect(parsed.type).toBe('Kinematics5AxisTableAB');
    expect(parsed.fromFile).toBe(true);
    expect(parsed.params).toEqual({
      BTableAZeroZZero: 4.5,
      ASaddleYCenterpoint: 1.25,
      MaxCorrPerIteration: 0.5,
    });

    const serialized = serializeKinematicsTxt(parsed);
    const reparsed = parseKinematicsTxt(serialized);
    expect(reparsed.type).toBe('Kinematics5AxisTableAB');
    expect(reparsed.params).toEqual(parsed.params);
  });

  it('computes unit 5-axis tool orientation vectors for Table and Gimbal kinematics', () => {
    // 5AxisGimbalAB with B = 90 deg -> tool axis tilts from +Z toward +X
    const gimbalPose = getKinematicsToolPose(
      { type: '5AxisGimbalAB', params: {} },
      { x: 10, y: 20, z: -5, a: 0, b: 90, c: 0 },
    );
    expect(gimbalPose.tip).toEqual({ x: 10, y: 20, z: -5 });
    expect(gimbalPose.axis.x).toBeCloseTo(1, 5);
    expect(gimbalPose.axis.y).toBeCloseTo(0, 5);
    expect(gimbalPose.axis.z).toBeCloseTo(0, 5);

    // 5AxisTableAC with A = 90 deg -> workpiece tilts +90 around X, so relative tool axis tilts to +Y
    const tablePose = getKinematicsToolPose(
      { type: '5AxisTableAC', params: {} },
      { x: 0, y: 0, z: 0, a: 90, c: 0 },
    );
    expect(tablePose.axis.x).toBeCloseTo(0, 5);
    expect(tablePose.axis.y).toBeCloseTo(1, 5);
    expect(tablePose.axis.z).toBeCloseTo(0, 5);
  });

  it('produces articulated 3D link segments for SCARA and 3-Rod parallel mechanisms', () => {
    const scaraLinks = getKinematicsLinkSegments(
      { type: 'Scara', params: {} },
      { x: 100, y: 80, z: 0 },
    );
    expect(scaraLinks).not.toBeNull();
    expect(scaraLinks!.length).toBeGreaterThanOrEqual(3);

    const rodLinks = getKinematicsLinkSegments(
      { type: 'Kinematics3Rod', params: {} },
      { x: 10, y: -15, z: 20 },
    );
    expect(rodLinks).toHaveLength(3);

    // All 13 KMotionX models registered
    expect(KINEMATICS_MODELS).toHaveLength(13);
  });
});
