/**
 * Custom WGSL shaders for the zero-dependency Native WebGPU CNC 3D Renderer:
 * 1. `THICK_LINE_WGSL` — screen-space anti-aliased thick toolpath lines with
 *    shader-driven dashed rapids and zero-rebuild `executedCount` live progress.
 * 2. `SHADED_MESH_WGSL` — 3-point CNC workshop lighting + subtle fresnel edge
 *    highlight for crisp machined pockets, chamfers, and 3D tool previews.
 * 3. `SIMPLE_LINE_WGSL` — 1px colored lines for grid, work envelope, and axes.
 */

export const THICK_LINE_WGSL = /* wgsl */ `
struct LineUniforms {
  viewProj : mat4x4<f32>,
  color : vec4<f32>,
  executedColor : vec4<f32>,
  viewport : vec2<f32>,
  lineWidthPx : f32,
  dashPx : f32,
  executedCount : f32,
  useExecuted : f32,
  _pad0 : f32,
  _pad1 : f32,
};

@group(0) @binding(0) var<uniform> u : LineUniforms;

struct Segment {
  p0 : vec3<f32>,
  _pad0 : f32,
  p1 : vec3<f32>,
  _pad1 : f32,
};

@group(0) @binding(1) var<storage, read> segments : array<Segment>;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) edgeCoord : f32,
  @location(1) alongPx : f32,
  @location(2) segIndex : f32,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid : u32,
  @builtin(instance_index) iid : u32
) -> VSOut {
  let seg = segments[iid];
  var c0 = u.viewProj * vec4<f32>(seg.p0, 1.0);
  var c1 = u.viewProj * vec4<f32>(seg.p1, 1.0);

  // Near-plane clipping in clip space (w > 0.001)
  let eps = 0.001;
  if (c0.w < eps && c1.w < eps) {
    var empty : VSOut;
    empty.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return empty;
  }
  if (c0.w < eps) {
    let t = (eps - c0.w) / (c1.w - c0.w);
    c0 = mix(c0, c1, t);
  } else if (c1.w < eps) {
    let t = (eps - c1.w) / (c0.w - c1.w);
    c1 = mix(c1, c0, t);
  }

  let s0 = (c0.xy / c0.w) * 0.5 * u.viewport;
  let s1 = (c1.xy / c1.w) * 0.5 * u.viewport;
  let delta = s1 - s0;
  let segLenPx = max(length(delta), 0.001);
  let dir = delta / segLenPx;
  let normal = vec2<f32>(-dir.y, dir.x);

  // 2 triangles (6 vertices) per segment quad
  var endT : f32 = 0.0;
  var side : f32 = -1.0;
  switch (vid) {
    case 0u: { endT = 0.0; side = -1.0; }
    case 1u: { endT = 0.0; side =  1.0; }
    case 2u: { endT = 1.0; side =  1.0; }
    case 3u: { endT = 0.0; side = -1.0; }
    case 4u: { endT = 1.0; side =  1.0; }
    default: { endT = 1.0; side = -1.0; }
  }

  let baseClip = select(c0, c1, endT > 0.5);
  let effectiveWidth = max(u.lineWidthPx, 1.0);
  let halfW = (effectiveWidth * 0.5) + 0.45;
  let offsetNdc = (normal * side * halfW) / (0.5 * u.viewport);

  var out : VSOut;
  out.pos = vec4<f32>(baseClip.xy + offsetNdc * baseClip.w, baseClip.z, baseClip.w);
  out.edgeCoord = side * (halfW / max(effectiveWidth * 0.5, 0.5));
  out.alongPx = endT * segLenPx;
  out.segIndex = f32(iid);
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  // Smooth anti-aliased hairline edge
  let dist = abs(in.edgeCoord);
  let aa = 1.0 - smoothstep(0.55, 1.05, dist);
  if (aa <= 0.01) {
    discard;
  }

  // Optional screen-space dashed pattern (e.g. G0 rapid moves)
  if (u.dashPx > 0.5) {
    let phase = fract(in.alongPx / (u.dashPx * 2.0));
    if (phase > 0.55) {
      discard;
    }
  }

  let isExec = (u.useExecuted > 0.5) && (in.segIndex < u.executedCount);
  let baseColor = select(u.color, u.executedColor, isExec);
  return vec4<f32>(baseColor.rgb, baseColor.a * aa);
}
`;

export const SHADED_MESH_WGSL = /* wgsl */ `
struct MeshUniforms {
  viewProj : mat4x4<f32>,
  model : mat4x4<f32>,
  color : vec4<f32>,
  cameraPos : vec4<f32>,
  materialParams : vec4<f32>, // x = metalness, y = roughness, z = ambientIntensity
  keyLightDir : vec4<f32>,    // xyz = position/direction
  keyLightColor : vec4<f32>,  // rgb = sRGB color, w = intensity
  fillLightDir : vec4<f32>,   // xyz = position/direction
  fillLightColor : vec4<f32>, // rgb = sRGB color, w = intensity
};

@group(0) @binding(0) var<uniform> u : MeshUniforms;

struct VSIn {
  @location(0) pos : vec3<f32>,
  @location(1) normal : vec3<f32>,
};

struct VSOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) worldPos : vec3<f32>,
  @location(1) worldNormal : vec3<f32>,
};

const PI : f32 = 3.14159265359;

fn srgbToLinear(c : vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}

fn linearToSrgb(c : vec3<f32>) -> vec3<f32> {
  return pow(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2));
}

fn evalDirLightPbr(
  n : vec3<f32>,
  v : vec3<f32>,
  l : vec3<f32>,
  lightColor : vec3<f32>,
  diffuseColor : vec3<f32>,
  f0 : vec3<f32>,
  roughness : f32
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let ndotv = max(dot(n, v), 0.001);
  let h = normalize(l + v);
  let ndoth = max(dot(n, h), 0.0);
  let vdoth = max(dot(v, h), 0.0);

  // GGX Normal Distribution (D)
  let a = roughness * roughness;
  let a2 = a * a;
  let denomD = (ndoth * ndoth) * (a2 - 1.0) + 1.0;
  let d = a2 / max(PI * denomD * denomD, 1e-5);

  // Smith-Schlick Geometry (G)
  let k = ((roughness + 1.0) * (roughness + 1.0)) * 0.125;
  let gV = ndotv / (ndotv * (1.0 - k) + k);
  let gL = ndotl / (ndotl * (1.0 - k) + k);
  let g = gV * gL;

  // Schlick Fresnel (F)
  let f = f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - vdoth, 5.0);

  let spec = (d * g * f) / max(4.0 * ndotv * ndotl, 1e-4);
  let diff = (vec3<f32>(1.0) - f) * diffuseColor / PI;
  return (diff + spec) * lightColor * ndotl;
}

@vertex
fn vs_main(in : VSIn) -> VSOut {
  let wp = u.model * vec4<f32>(in.pos, 1.0);
  let wn = normalize((u.model * vec4<f32>(in.normal, 0.0)).xyz);
  var out : VSOut;
  out.clipPos = u.viewProj * wp;
  out.worldPos = wp.xyz;
  out.worldNormal = wn;
  return out;
}

@fragment
fn fs_main(in : VSOut, @builtin(front_facing) frontFacing : bool) -> @location(0) vec4<f32> {
  var n = normalize(in.worldNormal);
  if (!frontFacing) {
    n = -n;
  }
  let v = normalize(u.cameraPos.xyz - in.worldPos);

  let albedo = srgbToLinear(u.color.rgb);
  let metalness = clamp(u.materialParams.x, 0.0, 1.0);
  let roughness = clamp(u.materialParams.y, 0.08, 1.0);
  let ambientIntensity = u.materialParams.z;

  let diffuseColor = albedo * (1.0 - metalness);
  let f0 = mix(vec3<f32>(0.04), albedo, metalness);

  // Host-injected physical CNC workshop lights (Three.js r155+ units)
  let keyDir = normalize(u.keyLightDir.xyz);
  let fillDir = normalize(u.fillLightDir.xyz);
  let keyCol = srgbToLinear(u.keyLightColor.rgb) * u.keyLightColor.w;
  let fillCol = srgbToLinear(u.fillLightColor.rgb) * u.fillLightColor.w;

  let directKey = evalDirLightPbr(n, v, keyDir, keyCol, diffuseColor, f0, roughness);
  let directFill = evalDirLightPbr(n, v, fillDir, fillCol, diffuseColor, f0, roughness);

  // Exact Three.js AmbientLight indirect diffuse: irradiance * diffuseColor / PI
  let ambient = diffuseColor * (ambientIntensity / PI);

  let litLinear = ambient + directKey + directFill;
  return vec4<f32>(linearToSrgb(litLinear), u.color.a);
}
`;

export const SIMPLE_LINE_WGSL = /* wgsl */ `
struct SimpleUniforms {
  viewProj : mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> u : SimpleUniforms;

struct VSIn {
  @location(0) pos : vec3<f32>,
  @location(1) color : vec4<f32>,
};

struct VSOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) color : vec4<f32>,
};

@vertex
fn vs_main(in : VSIn) -> VSOut {
  var out : VSOut;
  out.clipPos = u.viewProj * vec4<f32>(in.pos, 1.0);
  out.color = in.color;
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  return in.color;
}
`;
