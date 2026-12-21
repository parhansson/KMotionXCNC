import React from 'react';
import type { PluginKinematicsManifest } from '@kmxcnc/plugin-sdk';

export function KinematicsCapabilities({ model }: { model: PluginKinematicsManifest }) {
  const { axes, simultaneousAxes, links } = model.capabilities;
  return (
    <p>
      {axes.map(a => `${a.name.toUpperCase()} (${a.kind}, ${a.target})`).join(' · ')}
      {' · '}Up to {simultaneousAxes} simultaneous axes.
      {links && ' Includes mechanism links.'} {model.description}
    </p>
  );
}
