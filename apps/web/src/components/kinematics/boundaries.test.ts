import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const dir = new URL('./', import.meta.url);
const source = (name: string) => readFileSync(new URL(name, dir), 'utf8');

it('keeps shared model controls independent of machine plugins and the controller store', () => {
  for (const name of readdirSync(fileURLToPath(dir))) {
    if (!/\.tsx?$/.test(name) || name.includes('.test.')) continue;
    expect(source(name), name).not.toMatch(/@kmxcnc\/(?:cnc-core|plugin-kflop)|CncContext|use-live-kinematics|Kinematics\.txt/);
  }
});

it('keeps machine settings out of stock simulation and the manual mapping in its adapter', () => {
  const tab = source('../settings/KinematicsTab.tsx');
  expect(tab).toContain('<KinematicsSelector');
  expect(tab).not.toMatch(/getKinematicsManifests|\.capabilities\.axes/);
  const workspace = source('../../views/CncWorkspaceView.tsx');
  expect(workspace).not.toMatch(/\bkinematics\s*=\s*\{|\.kinematics\b/);
  for (const name of ['../cnc/Viewer3DPanel.tsx', '../../hooks/useStockSimulation.ts']) {
    expect(source(name), name).not.toMatch(/\bKinematicsConfig\b|useLiveModelSelection|\.liveModels\b|\.kinematics\.params/);
  }
});
