import { describe, expect, it } from 'vitest';
import {
  KINEMATICS_MODELS,
  getKinematicsLinkSegments,
  getKinematicsToolPose,
  parseKinematicsTxt,
  serializeKinematicsTxt,
} from './kinematics';

describe('KMotionX Kinematics (data/Kinematics.txt & 5-axis/robot poses)', () => {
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
