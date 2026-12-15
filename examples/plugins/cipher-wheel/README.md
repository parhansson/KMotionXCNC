# External Plugin Example: Cipher Wheel

A standalone, zero-dependency external ESM generator plugin for **KMotionXCNC** (`plugin.json` + `cipher-wheel.mjs`).

## How it works
- `plugin.json` is fetched first so KMotionXCNC can show **Cipher Wheel (External)** in menus without downloading or executing any code.
- `cipher-wheel.mjs` is only imported when the user actually selects the generator, and receives the host-injected `KmxExternalPluginSdk` (`sdk.igm.computeBounds`, `sdk.igm.igmToSvg`, etc.) so it bundles **zero** KMotionXCNC packages.

## Loading locally vs. from GitHub
- **Local dev / LAN machine**: serve `plugin.json` + `cipher-wheel.mjs` from `/plugins/cipher-wheel/` (already mirrored in `apps/web/public/plugins/cipher-wheel/`).
- **GitHub Pages**: `https://<user>.github.io/<repo>/plugins/cipher-wheel/plugin.json`
- **jsDelivr CDN**: `https://cdn.jsdelivr.net/gh/<user>/<repo>@main/examples/plugins/cipher-wheel/plugin.json`

*(Note: avoid `raw.githubusercontent.com` for browser ESM `import()`, since GitHub serves it as `text/plain` rather than `application/javascript`.)*
