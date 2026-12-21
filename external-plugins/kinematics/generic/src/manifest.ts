import type { PluginKinematicsManifest } from '@kmxcnc/plugin-sdk';

type Rotary = 'a' | 'b' | 'c';
type Axis = PluginKinematicsManifest['capabilities']['axes'][number];

function model(id: string, label: string, category: string, table: Rotary[] = [], head: Rotary[] = [],
  links = false): PluginKinematicsManifest {
  const axes: Axis[] = [
    ...(['x', 'y', 'z'] as const).map(name => ({ name, kind: 'linear', target: 'tool' } as const)),
    ...table.map(name => ({ name, kind: 'rotary', target: 'table' } as const)),
    ...head.map(name => ({ name, kind: 'rotary', target: 'head' } as const)),
  ];
  return {
    id, label, shortLabel: label, category, parameterDefs: [],
    description: links ? 'Illustrative linkage only, not a joint solver.' : 'Workpiece XYZ with programmed tool orientation.',
    capabilities: { axes, simultaneousAxes: axes.length, input: 'workpiece-tip', toolPose: true, links },
  };
}

// Axis counts describe evaluated coordinates, not motors or controller capacity.
export const manifest = {
  id: 'generic-kinematics', name: 'Generic simulation kinematics', version: '1.0.0', entry: './generic.mjs',
  kinematicsModels: [
    model('xyz', 'Cartesian XYZ', 'cartesian'),
    model('table-a', 'Table A', 'table', ['a']),
    model('table-b', 'Table B', 'table', ['b']),
    model('table-c', 'Table C', 'table', ['c']),
    model('table-ac', 'Table AC', 'table', ['a', 'c']),
    model('table-ab', 'Table AB', 'table', ['a', 'b']),
    model('table-bc', 'Table BC', 'table', ['b', 'c']),
    model('table-a-head-b', 'Table A / Head B', 'hybrid', ['a'], ['b']),
    model('head-ab', 'Head AB', 'head', [], ['a', 'b']),
    model('head-cb', 'Head CB', 'head', [], ['c', 'b']),
    model('scara', 'SCARA (schematic)', 'robot', [], [], true),
    model('planar', 'Planar arm (schematic)', 'robot', [], [], true),
    model('three-link', 'Three-link (schematic)', 'robot', [], [], true),
    model('tripod', 'Tripod (schematic)', 'parallel', [], [], true),
    model('cable', 'Cable XYZ (tip only)', 'parallel'),
    model('cable-extrude', 'Cable extrusion XYZ (tip only)', 'parallel'),
  ],
};
