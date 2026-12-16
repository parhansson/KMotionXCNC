# External Plugin: Cipher Wheel

A standalone, zero-dependency external ESM generator plugin for **KMotionXCNC** (`plugin.json` + `cipher-wheel.mjs`).

## How it works
- `plugin.json` is fetched first so KMotionXCNC can show **Cipher Wheel** under the **Puzzles** category without downloading or executing any code.
- `cipher-wheel.mjs` is only imported when the user actually selects the generator, and receives the host-injected `KmxExternalPluginSdk` (`sdk.igm.computeBounds`, `sdk.igm.buildCenteredStrokeTextSegments`, etc.) so it bundles **zero** KMotionXCNC packages and returns pure IGM (`{ igm }`).

## Loading locally vs. from GitHub
- **Local dev / LAN machine**: built automatically via `npm run build:plugins` into `apps/web/public/plugins/generators/cipher-wheel/` and discovered via `/plugins/index.json`.
- **GitHub Pages**: `https://<user>.github.io/<repo>/plugins/generators/cipher-wheel/plugin.json`
- **jsDelivr CDN**: `https://cdn.jsdelivr.net/gh/<user>/<repo>@main/external-plugins/generators/cipher-wheel/dist/plugin.json`

*(Note: avoid `raw.githubusercontent.com` for browser ESM `import()`, since GitHub serves it as `text/plain` rather than `application/javascript`.)*
