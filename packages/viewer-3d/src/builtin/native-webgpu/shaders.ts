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
  clipPlane : vec4<f32>,      // xyz = clip normal (discard if dot(p, xyz) > w), (0,0,0,0) = disabled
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
  if (length(u.clipPlane.xyz) > 0.5 && dot(in.worldPos, u.clipPlane.xyz) > u.clipPlane.w) {
    discard;
  }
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

@fragment
fn fs_stencil(in : VSOut) {
  if (length(u.clipPlane.xyz) > 0.5 && dot(in.worldPos, u.clipPlane.xyz) > u.clipPlane.w) {
    discard;
  }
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

/**
 * Direct GPU Raymarching / Sphere Tracing shader for 0-triangle CNC stock rendering.
 * Analytically intersects the exact outer stock box/cylinder for razor-sharp 90° edges
 * and sphere-traces carved interior surfaces against a hardware-filtered 3D SDF texture,
 * writing exact `@builtin(frag_depth)` so toolpaths and 3D tools clip accurately.
 */
export const RAYMARCH_SDF_WGSL = /* wgsl */ `
struct RaymarchUniforms {
  viewProj : mat4x4<f32>,
  invViewProj : mat4x4<f32>,
  color : vec4<f32>,
  cameraPos : vec4<f32>,
  materialParams : vec4<f32>, // x = metalness, y = roughness, z = ambientIntensity
  keyLightDir : vec4<f32>,
  keyLightColor : vec4<f32>,
  fillLightDir : vec4<f32>,
  fillLightColor : vec4<f32>,
  volOrigin : vec4<f32>,      // xyz = origin, w = voxelSize
  volInvExtent : vec4<f32>,   // xyz = 1 / extent, w = stockKind (0=box, 1=cylX, 2=cylY, 3=cylZ)
  stockMin : vec4<f32>,       // xyz = stockMin, w = colorByTool (> 0.5 enabled)
  stockMax : vec4<f32>,
  clipPlane : vec4<f32>,      // xyz = clip normal (discard if dot(p, xyz) > w), (0,0,0,0) = disabled
};

@group(0) @binding(0) var<uniform> u : RaymarchUniforms;
@group(0) @binding(1) var sdfTex : texture_3d<f32>;
@group(0) @binding(2) var sdfSampler : sampler;
@group(0) @binding(3) var metaTex : texture_3d<u32>;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) ndc : vec2<f32>,
};

struct FSOut {
  @location(0) color : vec4<f32>,
  @builtin(frag_depth) depth : f32,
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
  if (ndotl <= 0.0) { return vec3<f32>(0.0); }
  let ndotv = max(dot(n, v), 0.001);
  let h = normalize(l + v);
  let ndoth = max(dot(n, h), 0.0);
  let vdoth = max(dot(v, h), 0.0);
  let a = roughness * roughness;
  let a2 = a * a;
  let denomD = (ndoth * ndoth) * (a2 - 1.0) + 1.0;
  let d = a2 / max(PI * denomD * denomD, 1e-5);
  let k = ((roughness + 1.0) * (roughness + 1.0)) * 0.125;
  let g = (ndotv / (ndotv * (1.0 - k) + k)) * (ndotl / (ndotl * (1.0 - k) + k));
  let f = f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - vdoth, 5.0);
  let spec = (d * g * f) / max(4.0 * ndotv * ndotl, 1e-4);
  let diff = (vec3<f32>(1.0) - f) * diffuseColor / PI;
  return (diff + spec) * lightColor * ndotl;
}

fn sampleSdf(p : vec3<f32>) -> f32 {
  let uvw = (p - u.volOrigin.xyz) * u.volInvExtent.xyz;
  return textureSampleLevel(sdfTex, sdfSampler, clamp(uvw, vec3<f32>(0.0), vec3<f32>(1.0)), 0.0).r;
}

fn sampleMeta(p : vec3<f32>) -> u32 {
  let uvw = clamp((p - u.volOrigin.xyz) * u.volInvExtent.xyz, vec3<f32>(0.0), vec3<f32>(0.999999));
  let dims = textureDimensions(metaTex);
  let maxCoord = max(vec3<i32>(dims) - vec3<i32>(1, 1, 1), vec3<i32>(0, 0, 0));
  let coord = clamp(vec3<i32>(floor(uvw * vec3<f32>(dims))), vec3<i32>(0, 0, 0), maxCoord);
  return textureLoad(metaTex, coord, 0i).r;
}

fn toolSlotColor(slot : u32) -> vec3<f32> {
  let idx = (slot - 1u) % 10u;
  var c = vec3<f32>(0.91, 0.47, 0.98);
  switch (idx) {
    case 0u: { c = vec3<f32>(0.22, 0.74, 0.97); }
    case 1u: { c = vec3<f32>(0.20, 0.83, 0.60); }
    case 2u: { c = vec3<f32>(0.98, 0.75, 0.14); }
    case 3u: { c = vec3<f32>(0.75, 0.52, 0.99); }
    case 4u: { c = vec3<f32>(0.98, 0.57, 0.24); }
    case 5u: { c = vec3<f32>(0.96, 0.45, 0.71); }
    case 6u: { c = vec3<f32>(0.18, 0.83, 0.75); }
    case 7u: { c = vec3<f32>(0.64, 0.90, 0.21); }
    case 8u: { c = vec3<f32>(0.38, 0.65, 0.98); }
    default: { c = vec3<f32>(0.91, 0.47, 0.98); }
  }
  return c;
}

// Quintic-filtered sampling removes C0 trilinear cell-boundary creases in specular shading at 1x sample cost!
fn sampleSdfSmooth(p : vec3<f32>) -> f32 {
  let uvw = clamp((p - u.volOrigin.xyz) * u.volInvExtent.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
  let dims = vec3<f32>(textureDimensions(sdfTex));
  let tc = uvw * dims - 0.5;
  let i = floor(tc);
  let f = tc - i;
  let fs = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let smoothUvw = clamp((i + fs + 0.5) / dims, vec3<f32>(0.0), vec3<f32>(1.0));
  return textureSampleLevel(sdfTex, sdfSampler, smoothUvw, 0.0).r;
}

fn intersectStock(ro : vec3<f32>, rd : vec3<f32>) -> vec2<f32> {
  let bMin = u.stockMin.xyz;
  let bMax = u.stockMax.xyz;
  let stockKind = u32(round(u.volInvExtent.w));

  if (stockKind == 0u) {
    let invRd = 1.0 / select(rd, vec3<f32>(1e-8), abs(rd) < vec3<f32>(1e-8));
    let t0 = (bMin - ro) * invRd;
    let t1 = (bMax - ro) * invRd;
    let tSmall = min(t0, t1);
    let tBig = max(t0, t1);
    let tEnter = max(max(tSmall.x, tSmall.y), tSmall.z);
    let tExit = min(min(tBig.x, tBig.y), tBig.z);
    return vec2<f32>(tEnter, tExit);
  }

  // Exact analytical ray-cylinder intersection (kind 1 = X, 2 = Y, 3 = Z)
  let c = (bMin + bMax) * 0.5;
  let he = (bMax - bMin) * 0.5;
  var cAxis = vec3<f32>(0.0, 0.0, 1.0);
  var halfH = he.z;
  var r = max(he.x, he.y);
  if (stockKind == 1u) {
    cAxis = vec3<f32>(1.0, 0.0, 0.0);
    halfH = he.x;
    r = max(he.y, he.z);
  } else if (stockKind == 2u) {
    cAxis = vec3<f32>(0.0, 1.0, 0.0);
    halfH = he.y;
    r = max(he.x, he.z);
  }

  let o = ro - c;
  let rdA = dot(rd, cAxis);
  let oA = dot(o, cAxis);
  let rdP = rd - cAxis * rdA;
  let oP = o - cAxis * oA;

  var tEnter = -1e9;
  var tExit = 1e9;

  if (abs(rdA) < 1e-6) {
    if (abs(oA) > halfH) { return vec2<f32>(1.0, 0.0); }
  } else {
    let t0 = (-halfH - oA) / rdA;
    let t1 = (halfH - oA) / rdA;
    tEnter = max(tEnter, min(t0, t1));
    tExit = min(tExit, max(t0, t1));
  }

  let qa = dot(rdP, rdP);
  let qb = 2.0 * dot(oP, rdP);
  let qc = dot(oP, oP) - r * r;
  if (qa < 1e-6) {
    if (qc > 0.0) { return vec2<f32>(1.0, 0.0); }
  } else {
    let disc = qb * qb - 4.0 * qa * qc;
    if (disc <= 0.0) { return vec2<f32>(1.0, 0.0); }
    let sq = sqrt(disc);
    tEnter = max(tEnter, (-qb - sq) / (2.0 * qa));
    tExit = min(tExit, (-qb + sq) / (2.0 * qa));
  }
  return vec2<f32>(tEnter, tExit);
}

fn analyticalStockNormal(p : vec3<f32>) -> vec3<f32> {
  let bMin = u.stockMin.xyz;
  let bMax = u.stockMax.xyz;
  let stockKind = u32(round(u.volInvExtent.w));
  if (stockKind == 0u) {
    let dMin = abs(p - bMin);
    let dMax = abs(p - bMax);
    let dX = min(dMin.x, dMax.x);
    let dY = min(dMin.y, dMax.y);
    let dZ = min(dMin.z, dMax.z);
    if (dX <= dY && dX <= dZ) {
      return select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-1.0, 0.0, 0.0), dMin.x < dMax.x);
    }
    if (dY <= dZ) {
      return select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, -1.0, 0.0), dMin.y < dMax.y);
    }
    return select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 0.0, -1.0), dMin.z < dMax.z);
  }
  let c = (bMin + bMax) * 0.5;
  let he = (bMax - bMin) * 0.5;
  let o = p - c;
  if (stockKind == 1u) {
    if (abs(abs(o.x) - he.x) < u.volOrigin.w * 0.5) { return vec3<f32>(sign(o.x), 0.0, 0.0); }
    return normalize(vec3<f32>(0.0, o.y, o.z));
  }
  if (stockKind == 2u) {
    if (abs(abs(o.y) - he.y) < u.volOrigin.w * 0.5) { return vec3<f32>(0.0, sign(o.y), 0.0); }
    return normalize(vec3<f32>(o.x, 0.0, o.z));
  }
  if (abs(abs(o.z) - he.z) < u.volOrigin.w * 0.5) { return vec3<f32>(0.0, 0.0, sign(o.z)); }
  return normalize(vec3<f32>(o.x, o.y, 0.0));
}

fn estimateSdfNormal(p : vec3<f32>) -> vec3<f32> {
  // Symmetric 4-tap tetrahedron gradient on quintic-smoothed SDF -> silky smooth curved walls & holes
  let e = u.volOrigin.w * 0.45;
  let k0 = vec3<f32>( 1.0, -1.0, -1.0);
  let k1 = vec3<f32>(-1.0, -1.0,  1.0);
  let k2 = vec3<f32>(-1.0,  1.0, -1.0);
  let k3 = vec3<f32>( 1.0,  1.0,  1.0);
  let g =
    k0 * sampleSdfSmooth(p + k0 * e) +
    k1 * sampleSdfSmooth(p + k1 * e) +
    k2 * sampleSdfSmooth(p + k2 * e) +
    k3 * sampleSdfSmooth(p + k3 * e);
  let len = length(g);
  return select(vec3<f32>(0.0, 0.0, 1.0), g / len, len > 1e-6);
}

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> VSOut {
  var xy = vec2<f32>(-1.0, -1.0);
  if (vid == 1u) { xy = vec2<f32>(3.0, -1.0); }
  else if (vid == 2u) { xy = vec2<f32>(-1.0, 3.0); }
  var out : VSOut;
  out.pos = vec4<f32>(xy, 0.0, 1.0);
  out.ndc = xy;
  return out;
}

@fragment
fn fs_main(in : VSOut) -> FSOut {
  let pNear4 = u.invViewProj * vec4<f32>(in.ndc, 0.0, 1.0);
  let pFar4 = u.invViewProj * vec4<f32>(in.ndc, 1.0, 1.0);
  let ro = pNear4.xyz / pNear4.w;
  let pFar = pFar4.xyz / pFar4.w;
  let rd = normalize(pFar - ro);

  let hitSpan = intersectStock(ro, rd);
  var tEnter = max(0.0, hitSpan.x);
  var tExit = hitSpan.y;
  if (tEnter >= tExit) {
    discard;
  }

  // Optional live cross-section clipping plane (0 ms re-simulation!)
  var entryIsClip = false;
  if (length(u.clipPlane.xyz) > 0.5) {
    let cn = u.clipPlane.xyz;
    let cw = u.clipPlane.w;
    let num = cw - dot(ro, cn);
    let den = dot(rd, cn);
    if (abs(den) < 1e-6) {
      if (num < 0.0) { discard; }
    } else {
      let tPlane = num / den;
      if (den > 0.0) {
        tExit = min(tExit, tPlane);
      } else if (tPlane > tEnter) {
        tEnter = tPlane;
        entryIsClip = true;
      }
    }
    if (tEnter >= tExit) {
      discard;
    }
  }

  let vs = u.volOrigin.w;
  var hit = false;
  var isCarved = false;
  var isClipCap = false;
  var hitPos = vec3<f32>(0.0);
  var hitNormal = vec3<f32>(0.0, 0.0, 1.0);

  // Check exact analytical entry face (stock wall OR cross-section clip plane!)
  let pEntry = ro + rd * (tEnter + 1e-4);
  let dEntry = sampleSdf(pEntry);
  if (dEntry <= 0.0 && (hitSpan.x >= 0.0 || entryIsClip)) {
    hit = true;
    isCarved = false;
    isClipCap = entryIsClip;
    hitPos = pEntry;
    hitNormal = select(analyticalStockNormal(pEntry), u.clipPlane.xyz, entryIsClip);
  } else {
    var t = tEnter;
    var tPrev = tEnter;
    let minStep = max(vs * 0.2, 0.015);
    for (var i = 0; i < 220; i = i + 1) {
      if (t > tExit) { break; }
      let p = ro + rd * t;
      let d = sampleSdf(p);
      if (d <= 0.0) {
        // 6-step bisection refinement for sub-voxel surface precision
        var lo = tPrev;
        var hi = t;
        for (var b = 0; b < 6; b = b + 1) {
          let mid = 0.5 * (lo + hi);
          if (sampleSdf(ro + rd * mid) <= 0.0) { hi = mid; } else { lo = mid; }
        }
        let tHit = 0.5 * (lo + hi);
        hitPos = ro + rd * tHit;
        hitNormal = estimateSdfNormal(hitPos);
        isCarved = true;
        hit = true;
        break;
      }
      tPrev = t;
      t = t + max(d * 0.85, minStep);
    }
  }

  if (!hit) {
    discard;
  }

  let v = normalize(u.cameraPos.xyz - hitPos);
  var n = hitNormal;
  if (dot(n, v) < 0.0) { n = -n; }

  // Match host stock solid color, optional per-tool surface coloring, and always-visible red crash highlights
  let baseAlbedo = srgbToLinear(u.color.rgb);
  let voxelMeta = sampleMeta(hitPos);
  var albedo = select(baseAlbedo, min(baseAlbedo * 1.04, vec3<f32>(1.0)), isCarved);
  if (voxelMeta == 255u) {
    // G0 rapid crash or non-cutting shank/holder collision — always highlight in vivid danger red
    albedo = srgbToLinear(vec3<f32>(0.98, 0.16, 0.18));
  } else if (isClipCap) {
    let cnAbs = abs(u.clipPlane.xyz);
    var uv : vec2<f32> = hitPos.xy;
    if (cnAbs.x > 0.5) { uv = hitPos.yz; }
    else if (cnAbs.y > 0.5) { uv = hitPos.xz; }
    let stripe = step(0.86, fract((uv.x + uv.y) * 0.28));
    let capTint = baseAlbedo * vec3<f32>(0.84, 0.88, 0.94);
    albedo = mix(capTint, capTint * 0.68, stripe * 0.55);
  } else if (isCarved && u.stockMin.w > 0.5 && voxelMeta >= 1u) {
    albedo = srgbToLinear(toolSlotColor(voxelMeta));
  }
  let metalness = clamp(u.materialParams.x, 0.0, 1.0);
  let roughness = clamp(select(u.materialParams.y, max(u.materialParams.y * 0.9, 0.12), isCarved), 0.08, 1.0);
  let ambientIntensity = u.materialParams.z;

  let diffuseColor = albedo * (1.0 - metalness);
  let f0 = mix(vec3<f32>(0.04), albedo, metalness);

  let keyDir = normalize(u.keyLightDir.xyz);
  let fillDir = normalize(u.fillLightDir.xyz);
  let keyCol = srgbToLinear(u.keyLightColor.rgb) * u.keyLightColor.w;
  let fillCol = srgbToLinear(u.fillLightColor.rgb) * u.fillLightColor.w;

  let litLinear =
    diffuseColor * (ambientIntensity / PI) +
    evalDirLightPbr(n, v, keyDir, keyCol, diffuseColor, f0, roughness) +
    evalDirLightPbr(n, v, fillDir, fillCol, diffuseColor, f0, roughness);

  let clipPos = u.viewProj * vec4<f32>(hitPos, 1.0);
  var out : FSOut;
  out.color = vec4<f32>(linearToSrgb(litLinear), u.color.a);
  out.depth = clamp(clipPos.z / clipPos.w, 0.0, 1.0);
  return out;
}
`;

/**
 * Stencil cross-section cap shaders for watertight triangle stock meshes (Tri-Dexel, Voxel SDF, Heightmap).
 * 1. `fs_stencil` discards clipped fragments while writing front/back face winding into stencil.
 * 2. `vs_cap` / `fs_cap` draws a solid CAD-hatched PBR plane wherever stencil != 0.
 */
export const CLIP_CAP_WGSL = /* wgsl */ `
struct CapUniforms {
  viewProj : mat4x4<f32>,
  color : vec4<f32>,
  cameraPos : vec4<f32>,
  materialParams : vec4<f32>, // x = metalness, y = roughness, z = ambientIntensity
  keyLightDir : vec4<f32>,
  keyLightColor : vec4<f32>,
  fillLightDir : vec4<f32>,
  fillLightColor : vec4<f32>,
  clipPlane : vec4<f32>,      // xyz = outward cap normal, w = plane offset along normal
  planeCenter : vec4<f32>,    // xyz = center on plane, w = half-extent size
};

@group(0) @binding(0) var<uniform> u : CapUniforms;

struct VSOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) worldPos : vec3<f32>,
  @location(1) uv : vec2<f32>,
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
  if (ndotl <= 0.0) { return vec3<f32>(0.0); }
  let ndotv = max(dot(n, v), 0.001);
  let h = normalize(l + v);
  let ndoth = max(dot(n, h), 0.0);
  let vdoth = max(dot(v, h), 0.0);
  let a = roughness * roughness;
  let a2 = a * a;
  let denomD = (ndoth * ndoth) * (a2 - 1.0) + 1.0;
  let d = a2 / max(PI * denomD * denomD, 1e-5);
  let k = ((roughness + 1.0) * (roughness + 1.0)) * 0.125;
  let g = (ndotv / (ndotv * (1.0 - k) + k)) * (ndotl / (ndotl * (1.0 - k) + k));
  let f = f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - vdoth, 5.0);
  let spec = (d * g * f) / max(4.0 * ndotv * ndotl, 1e-4);
  let diff = (vec3<f32>(1.0) - f) * diffuseColor / PI;
  return (diff + spec) * lightColor * ndotl;
}

@vertex
fn vs_cap(@builtin(vertex_index) vid : u32) -> VSOut {
  let n = normalize(u.clipPlane.xyz);
  let upRef = select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.z) > 0.9);
  let t1 = normalize(cross(upRef, n));
  let t2 = cross(n, t1);

  var sx = -1.0;
  var sy = -1.0;
  switch (vid) {
    case 0u: { sx = -1.0; sy = -1.0; }
    case 1u: { sx =  1.0; sy = -1.0; }
    case 2u: { sx =  1.0; sy =  1.0; }
    case 3u: { sx = -1.0; sy = -1.0; }
    case 4u: { sx =  1.0; sy =  1.0; }
    default: { sx = -1.0; sy =  1.0; }
  }

  let halfExt = u.planeCenter.w;
  let wp = u.planeCenter.xyz + t1 * (sx * halfExt) + t2 * (sy * halfExt);
  var out : VSOut;
  out.clipPos = u.viewProj * vec4<f32>(wp, 1.0);
  out.worldPos = wp;
  out.uv = vec2<f32>(dot(wp, t1), dot(wp, t2));
  return out;
}

@fragment
fn fs_cap(in : VSOut) -> @location(0) vec4<f32> {
  let v = normalize(u.cameraPos.xyz - in.worldPos);
  var n = normalize(u.clipPlane.xyz);
  if (dot(n, v) < 0.0) { n = -n; }

  let baseAlbedo = srgbToLinear(u.color.rgb);
  let stripe = step(0.86, fract((in.uv.x + in.uv.y) * 0.28));
  let capTint = baseAlbedo * vec3<f32>(0.84, 0.88, 0.94);
  let albedo = mix(capTint, capTint * 0.68, stripe * 0.55);

  let metalness = clamp(u.materialParams.x, 0.0, 1.0);
  let roughness = clamp(u.materialParams.y, 0.08, 1.0);
  let ambientIntensity = u.materialParams.z;
  let diffuseColor = albedo * (1.0 - metalness);
  let f0 = mix(vec3<f32>(0.04), albedo, metalness);

  let keyDir = normalize(u.keyLightDir.xyz);
  let fillDir = normalize(u.fillLightDir.xyz);
  let keyCol = srgbToLinear(u.keyLightColor.rgb) * u.keyLightColor.w;
  let fillCol = srgbToLinear(u.fillLightColor.rgb) * u.fillLightColor.w;

  let litLinear =
    diffuseColor * (ambientIntensity / PI) +
    evalDirLightPbr(n, v, keyDir, keyCol, diffuseColor, f0, roughness) +
    evalDirLightPbr(n, v, fillDir, fillCol, diffuseColor, f0, roughness);
  return vec4<f32>(linearToSrgb(litLinear), u.color.a);
}
`;
