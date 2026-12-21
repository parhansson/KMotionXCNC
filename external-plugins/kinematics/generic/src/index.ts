import type { KmxPlugin, PluginKinematicsManifest, PluginKinematicsModel, Vec3, Vec8 } from '@kmxcnc/plugin-sdk';
import { manifest } from './manifest';

const rad = Math.PI / 180;
const xyz = ({ x, y, z }: Vec3) => ({ x, y, z });

function rotate({ x, y, z }: Vec3, axis: string, degrees: number): Vec3 {
  const c = Math.cos(degrees * rad), s = Math.sin(degrees * rad);
  switch (axis) {
    case 'a': return { x, y: y * c - z * s, z: y * s + z * c };
    case 'b': return { x: x * c + z * s, y, z: z * c - x * s };
    case 'c': return { x: x * c - y * s, y: x * s + y * c, z };
    default: throw new Error(`Unsupported rotary axis ${axis}`);
  }
}

// Schematic geometry only. No motor mapping, limits or inverse solution.
function arm(length: number, reach: number) {
  return (pos: Vec8): Array<[Vec3, Vec3]> => {
    const tip = xyz(pos);
    const z = tip.z + 25;
    const d = Math.max(1e-3, Math.min(Math.hypot(tip.x, tip.y), length + reach - 1e-3));
    const cosine = (length ** 2 + d ** 2 - reach ** 2) / (2 * length * d);
    const angle = Math.atan2(tip.y, tip.x) + Math.acos(Math.max(-1, Math.min(1, cosine)));
    const base = { x: 0, y: 0, z };
    const elbow = { x: length * Math.cos(angle), y: length * Math.sin(angle), z };
    const wrist = { ...tip, z };
    return [[{ x: 0, y: 0, z: 0 }, base], [base, elbow], [elbow, wrist], [wrist, tip]];
  };
}

const links: Record<string, NonNullable<PluginKinematicsModel['getLinkSegments']>> = {
  scara: arm(160, 140), planar: arm(150, 150), 'three-link': arm(140, 140),
  tripod: pos => [0, 120, 240].map(angle => [
    { x: 140 * Math.cos(angle * rad), y: 140 * Math.sin(angle * rad), z: Math.max(pos.z + 120, 140) },
    xyz(pos),
  ]),
};

function createModel(spec: PluginKinematicsManifest): PluginKinematicsModel {
  const rotary = spec.capabilities.axes.filter(a => a.kind === 'rotary');
  // Apply inner head joint first, then inverse table rotation in table order.
  const head = rotary.filter(a => a.target === 'head').reverse();
  const table = rotary.filter(a => a.target === 'table');
  return {
    ...spec,
    ...(spec.capabilities.links ? { getLinkSegments: links[spec.id] } : {}),
    getToolPose(pos) {
      let axis = { x: 0, y: 0, z: 1 };
      for (const joint of head) axis = rotate(axis, joint.name, pos[joint.name] ?? 0);
      if (!table.length) return { tip: xyz(pos), axis };
      const tableRotationDeg = { x: 0, y: 0, z: 0 };
      for (const joint of table) {
        const angle = pos[joint.name] ?? 0;
        axis = rotate(axis, joint.name, -angle);
        tableRotationDeg[joint.name === 'a' ? 'x' : joint.name === 'b' ? 'y' : 'z'] = angle;
      }
      return { tip: xyz(pos), axis, tableRotationDeg };
    },
  };
}

export default function createPlugin(): KmxPlugin {
  return { ...manifest, kinematicsModels: manifest.kinematicsModels.map(createModel) };
}
