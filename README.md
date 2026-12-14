# KMotionXCNC

KMotionXCNC is a modular, browser-based CNC control, 2D CAD, CAM, 3D toolpath visualization, and diagnostics Progressive Web App (PWA) for [KMotionX](https://github.com/parhansson/KMotionX) (Dynomotion KFLOP/Kogna controllers) on macOS and Linux.

**Try it online (no hardware required):** [https://parhansson.github.io/KMotionXCNC/](https://parhansson.github.io/KMotionXCNC/) — runs directly in your browser with the built-in 8-axis simulator, 2D CAD & CAM workspaces, and 3D cut simulation.

![KMotionXCNC interface](doc/images/main.png)

## Quick start

If `KMotionX` (`kmxWeb`) and your machine configuration (`~/.kmxrc`) are already set up, build, install, and start the app in one command:

```sh
./build-web.sh prod && ./build-web.sh install && kmxWeb
```

Then open **http://127.0.0.1:8080/** (or **http://localhost:8080/**) in your browser. The app auto-detects local same-origin `kmxWeb` and connects directly.

> **Safety:** Starting `kmxWeb` connects to the controller and may execute your configured startup action. Ensure the machine is ready and its configuration is correct before running it. Closing the browser tab is not an emergency stop.

### Development & testing (no hardware required)

```sh
# Start Vite dev server (connects to the built-in 8-axis simulator by default)
npm run dev

# Run TypeScript typecheck, Vitest unit tests, and installer tests
./build-web.sh test
```

---

## Documentation

### User Guides (English)

| Document | Description |
| :--- | :--- |
| [2D CAD Guide](doc/guides/cad-guide.md) | Drawing tools, parametric shapes, Osnap, editing, layers & nested groups, SVG/DXF/PDF/NC import, generators, and `.igm.json` projects |
| [CAM Guide](doc/guides/cam-guide.md) | Ordered operations (Contour, Pocket, Drill, Safe Transfer), 4-level Z-stack, lead-in/out, holding tabs, 9-point WCS, postprocessors, Cut Sim, and Live Code Preview |
| [CNC & Machine Guide](doc/guides/cnc-and-machine-guide.md) | Connecting over LAN, UI profiles & layouts, DRO/Jog/MDI/Preflight, multi-dialect editor, KFLOP/Kogna config, Tool Table, Kinematics, and C-programs |
| [Feature Specification](doc/features.md) | Complete capability checklist across CNC Control, Dialects, CAD, CAM, 3D/Cut Sim, Plugins, and Deployment (Implemented vs. Planned) |

### Architecture & Core (Swedish)

| Document | Description |
| :--- | :--- |
| [Systemarkitektur](doc/architecture.md) | Plattformsoberoende systemarkitektur och tre-modellsseparation (CAD / CAM / NC) |
| [Teknikstack](doc/tech-stack.md) | Webbimplementationens teknikval (Vite 8/Rolldown, React 19, TypeScript 7, Vitest 5), paketkarta och CI/CD |
| [CAD Core](doc/core/cad-core.md) | `@kmxcnc/igm` (CAD-modell), `@kmxcnc/cad-editor`, `@kmxcnc/cad-importers` (SVG/DXF/PDF) och `plugins/generators` |
| [CAM Core](doc/core/cam-core.md) | `@kmxcnc/cam-engine`: 3-stegs pipeline, 4-nivåers Z-stack, Contour/Pocket/Drill/Move, `RadiusCompStrategy` och `nc-to-cam` |
| [Dialekter & Postprocessorer](doc/core/dialects-and-postprocessors.md) | `IgmProgram` IR, Hub-and-Spoke-kontrakt, `PostCapabilities`, 8-fils plugin-struktur, RS274-bas och `verifyDialectContract` |
| [CNC Core & 3D Engine](doc/core/cnc-and-3d-core.md) | `@kmxcnc/cnc-core` (FSM, kinematik, 3rd-order TP, preflight), `@kmxcnc/kmx-protocol`, `plugins/kflop` och `@kmxcnc/viewer-3d` |
| [Voxel Cut Simulation](doc/core/voxel-cut-sim.md) | 2.5D-höjdkarta, 4-axlig cylindrisk motor och gles 3D-voxel SDF med Dual Contouring |
| [PWA & LAN Deployment](doc/core/pwa-lan-deployment.md) | Fjärr-PWA mot `kmxWeb` över LAN, TLS/pairing, säkerhetskrav och installation |

---

## First-time setup

You install two components on the computer connected to your controller:

- **KMotionX** provides the controller libraries and the `kmxWeb` backend.
- **KMotionXCNC** provides the web interface served by that backend.

You also need a **machine configuration directory**, separate from the installed application, containing your machine settings, G-code programs, C programs, and resources.

### Prerequisites

- Git
- Node.js 24+ and npm
- Python 3
- Compiler, build tools, and USB dependencies required by KMotionX (see the [KMotionX installation guide](https://github.com/parhansson/KMotionX#build-and-install), including Linux USB device rules)

The steps below install under `$HOME/.local` (no administrator privileges required).

### 1. Clone both repositories

```sh
mkdir -p "$HOME/src"
cd "$HOME/src"
git clone https://github.com/parhansson/KMotionX.git
git clone https://github.com/parhansson/KMotionXCNC.git
```

### 2. Build and install KMotionX

```sh
cd "$HOME/src/KMotionX"
./configure
make
make install
```

This installs `$HOME/.local/bin/kmxWeb` together with its libraries, helper programs, and DSP resources. Ensure `$HOME/.local/bin` is on your `PATH` (or invoke `"$HOME/.local/bin/kmxWeb"` directly).

### 3. Build and install the web interface

```sh
cd "$HOME/src/KMotionXCNC"
./build-web.sh prod
./build-web.sh install
```

`./build-web.sh prod` installs locked npm dependencies if needed and builds the production PWA bundle in `apps/web/dist/`. `./build-web.sh install` atomically copies that bundle to:

```text
$HOME/.local/share/kmx/web/
```

### 4. Machine configuration (managed by KMotionX)

`make install` in **KMotionX** automatically seeds a default machine root at:

```text
$HOME/.kmotionx/default-machine/
├── data/                    # emc.var, Default.tbl, tool-images/ (optional Kinematics.txt)
├── c-programs/              # Controller C programs (e.g. BlinkKFLOP.c)
├── gcode/                   # CNC programs (.ngc, .h)
└── settings/
    └── machine.json         # Machine settings and actions
```

Shared default 3D tool models are installed under `$HOME/.local/share/kmx/tool-images/` and served automatically as fallback by `kmxWeb`.

> Review kinematics, axis calibration, soft limits, tool table, and actions before connecting physical hardware.

To use a different machine root, create or edit `$HOME/.kmxrc` and set `machineDataPath` to the **absolute path** of your machine root (do not use `$HOME`, `~`, or quotes):

```ini
machineDataPath=/Users/alex/.kmotionx/my-mill
```

See the [KMotionX Machine configuration guide](https://github.com/parhansson/KMotionX#machine-configuration) for more detail.

### 5. Start the backend bound to loopback

For local-only operation, bind `kmxWeb` explicitly to IPv4 loopback:

```sh
"$HOME/.local/bin/kmxWeb" -listening_port 127.0.0.1:8080
```

Open **http://127.0.0.1:8080/** in your browser. No separate frontend server or `-document_root` flag is needed.

---

## Updating and removing

Before updating, make sure no machine operation is in progress:

```sh
cd "$HOME/src/KMotionXCNC"
./build-web.sh prod
./build-web.sh install
```

Because the app is a safety-gated PWA (`registerType: 'prompt'`), an update will never reload an active session automatically. After reinstalling, click **Reload & Update** in the top banner when the machine is `idle`/`disconnected`.

To remove only the installed web interface:

```sh
./build-web.sh uninstall
```

Frontend install, reinstall, and uninstall never modify your machine root, `~/.kmxrc`, backend libraries, or DSP resources. Do not store machine files inside `$HOME/.local/share/kmx/web/`.

---

## Advanced options

### Custom installation paths & staging

The default prefix is `$HOME/.local`. If KMotionX was configured with a custom `--prefix` or `--sharedir`, pass matching options when installing or uninstalling the frontend:

```sh
./build-web.sh install --prefix=/custom/prefix
./build-web.sh install --prefix=/custom/prefix --sharedir=/custom/resources
```

The destination is `<sharedir>/kmx/web` (where `sharedir` defaults to `<prefix>/share`). `PREFIX` and `SHAREDIR` environment variables are also supported.

For package staging, `DESTDIR` prepends a temporary root without changing runtime paths:

```sh
DESTDIR=/absolute/staging ./build-web.sh install --prefix=/usr/local
```

### Backend environment variables (`kmxWeb`)

- `KMX_WEB_OFFLINE=1`: Starts `kmxWeb` in offline file/UI preview mode (motion RPCs return `403`, file & settings APIs remain active).
- `KMX_JOG_TIMEOUT_MS`: Deadman heartbeat timeout for continuous jogging in milliseconds (`100`–`5000`, default `500`).
- `KMX_ALLOWED_ORIGINS`: Comma-separated list of allowed CORS origins for remote PWA/LAN deployments (defaults to safe same-origin; see [PWA & LAN Deployment](doc/core/pwa-lan-deployment.md)).

---

## Troubleshooting

**The backend reports a missing webroot**

Run `./build-web.sh prod` and `./build-web.sh install`. Make sure frontend and backend use the same installation prefix and share directory.

**The backend cannot load the machine settings**

Check `machineDataPath` in `~/.kmxrc`. It must point to the machine root (not `settings/` or `data/`). The root requires `settings/machine.json`, `data/emc.var`, and `data/Default.tbl`. (`data/Kinematics.txt` is optional — omit or remove it for standard Cartesian kinematics.)

**The file dialog does not show your G-code**

Place files in the selected machine root's `gcode/` directory, not in the installed `web/` directory. File access rejects parent traversal, symlinks, and paths outside the machine root.

**You still see an older version after reinstalling**

Click **Reload & Update** in the PWA update banner (available when the machine is idle/disconnected).

**The installer refuses an existing web directory**

The installer only replaces directories carrying its `.kmx-web-owned` marker. Back up and move aside any older manually installed web directory rather than deleting unknown contents or adding the marker manually.
