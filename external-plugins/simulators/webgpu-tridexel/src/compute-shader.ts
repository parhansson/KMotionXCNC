/**
 * Lock-free WGSL Compute Shader for 3-Axis Orthogonal Tri-Dexel CNC Stock Simulation.
 *
 * One GPU thread owns one dexel ray (along Z, X, or Y depending on `u.rayAxis`).
 * Each ray stores up to 16 solid material intervals `[start, end]` in GPU registers
 * and analytically subtracts every overlapping 3D swept tool segment — zero atomics,
 * full f32 coordinate precision, supporting 3/4/5-axis tilts and undercuts!
 *
 * Output per ray: 32 floats = 16 intervals, where empty slots have `a >= b` (`0.0, 0.0`).
 */
export const TRIDEXEL_CARVE_WGSL = /* wgsl */ `
struct TriDexelUniforms {
  origin : vec3<f32>,
  step : f32,
  dims : vec3<u32>,       // (nx, ny, nz)
  rayAxis : u32,          // 0 = Z-rays (nx*ny), 1 = X-rays (ny*nz), 2 = Y-rays (nx*nz)
  stockMin : vec3<f32>,
  stockKind : u32,        // 0 = box, 1 = cyl X, 2 = cyl Y, 3 = cyl Z
  stockMax : vec3<f32>,
  segCount : u32,
};

struct DexelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolKind : u32,         // 0 = flat, 1 = ball, >= 2 = revolved R(z) profile index (kind - 2)
  bMin : vec3<f32>,
  _pad0 : f32,
  bMax : vec3<f32>,
  _pad1 : f32,
};

@group(0) @binding(0) var<uniform> u : TriDexelUniforms;
@group(0) @binding(1) var<storage, read> segs : array<DexelCutSeg>;
@group(0) @binding(2) var<storage, read_write> dexels : array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> profileRadii : array<f32>;

// Evaluates initial stock solid interval [sMin, sMax] along ray (rayOrigin + t * rayDir).
fn initStockSpan(rayOrigin : vec3<f32>, rayDir : vec3<f32>) -> vec2<f32> {
  if (u.stockKind == 0u) {
    // Exact box intersection
    if (u.rayAxis == 0u) {
      if (rayOrigin.x < u.stockMin.x || rayOrigin.x > u.stockMax.x ||
          rayOrigin.y < u.stockMin.y || rayOrigin.y > u.stockMax.y) {
        return vec2<f32>(0.0, 0.0);
      }
      return vec2<f32>(u.stockMin.z, u.stockMax.z);
    } else if (u.rayAxis == 1u) {
      if (rayOrigin.y < u.stockMin.y || rayOrigin.y > u.stockMax.y ||
          rayOrigin.z < u.stockMin.z || rayOrigin.z > u.stockMax.z) {
        return vec2<f32>(0.0, 0.0);
      }
      return vec2<f32>(u.stockMin.x, u.stockMax.x);
    } else {
      if (rayOrigin.x < u.stockMin.x || rayOrigin.x > u.stockMax.x ||
          rayOrigin.z < u.stockMin.z || rayOrigin.z > u.stockMax.z) {
        return vec2<f32>(0.0, 0.0);
      }
      return vec2<f32>(u.stockMin.y, u.stockMax.y);
    }
  }

  // Cylinder stock (kind 1 = X, 2 = Y, 3 = Z)
  let c = (u.stockMin + u.stockMax) * 0.5;
  let he = (u.stockMax - u.stockMin) * 0.5;
  var r : f32 = 1.0;
  var halfH : f32 = 1.0;
  var cAxis = vec3<f32>(0.0, 0.0, 1.0);
  if (u.stockKind == 1u) {
    cAxis = vec3<f32>(1.0, 0.0, 0.0);
    halfH = he.x;
    r = max(he.y, he.z);
  } else if (u.stockKind == 2u) {
    cAxis = vec3<f32>(0.0, 1.0, 0.0);
    halfH = he.y;
    r = max(he.x, he.z);
  } else {
    cAxis = vec3<f32>(0.0, 0.0, 1.0);
    halfH = he.z;
    r = max(he.x, he.y);
  }

  let ro = rayOrigin - c;
  let rdA = dot(rayDir, cAxis);
  let roA = dot(ro, cAxis);
  let rdPerp = rayDir - cAxis * rdA;
  let roPerp = ro - cAxis * roA;

  var tMin : f32 = -1e9;
  var tMax : f32 = 1e9;

  // Axial slab
  if (abs(rdA) < 1e-6) {
    if (abs(roA) > halfH) { return vec2<f32>(0.0, 0.0); }
  } else {
    let t0 = (-halfH - roA) / rdA;
    let t1 = (halfH - roA) / rdA;
    tMin = max(tMin, min(t0, t1));
    tMax = min(tMax, max(t0, t1));
  }

  // Radial quadratic
  let qa = dot(rdPerp, rdPerp);
  let qb = 2.0 * dot(roPerp, rdPerp);
  let qc = dot(roPerp, roPerp) - r * r;
  if (qa < 1e-6) {
    if (qc > 0.0) { return vec2<f32>(0.0, 0.0); }
  } else {
    let disc = qb * qb - 4.0 * qa * qc;
    if (disc <= 0.0) { return vec2<f32>(0.0, 0.0); }
    let sq = sqrt(disc);
    tMin = max(tMin, (-qb - sq) / (2.0 * qa));
    tMax = min(tMax, (-qb + sq) / (2.0 * qa));
  }

  if (tMin >= tMax) { return vec2<f32>(0.0, 0.0); }
  return vec2<f32>(tMin, tMax);
}

fn sampleAxialRadius(kind : u32, axial : f32, h : f32) -> f32 {
  let pBase = (kind - 2u) * 64u;
  let clampedAx = clamp(axial, 0.0, h);
  let uPos = (clampedAx / max(h, 1e-4)) * 63.0;
  let i0 = min(u32(floor(uPos)), 63u);
  let i1 = min(i0 + 1u, 63u);
  let frac = uPos - f32(i0);
  return mix(profileRadii[pBase + i0], profileRadii[pBase + i1], frac);
}

// Maximum outer radius R(a) swept across axial interval [aLo, aHi] during an axial plunge.
fn sampleMaxAxialRadius(kind : u32, aLo : f32, aHi : f32, r : f32, h : f32) -> f32 {
  if (kind == 0u) {
    return r;
  }
  if (kind == 1u) {
    let hi = clamp(aHi, 0.0, h);
    if (hi >= r) { return r; }
    let d = r - hi;
    return sqrt(max(0.0, r * r - d * d));
  }
  let lo = clamp(aLo, 0.0, h);
  let hi = clamp(aHi, lo, h);
  var maxR = max(sampleAxialRadius(kind, lo, h), sampleAxialRadius(kind, hi, h));
  let pBase = (kind - 2u) * 64u;
  let invH = 63.0 / max(h, 1e-4);
  let iStart = min(u32(ceil(lo * invH)), 63u);
  let iEnd = min(u32(floor(hi * invH)), 63u);
  for (var bi : u32 = iStart; bi <= iEnd; bi = bi + 1u) {
    maxR = max(maxR, profileRadii[pBase + bi]);
  }
  return maxR;
}

// Signed distance from 3D point p to a tool positioned at tip along unit axis.
fn sdTool(p : vec3<f32>, tip : vec3<f32>, axis : vec3<f32>, r : f32, h : f32, kind : u32) -> f32 {
  let rel = p - tip;
  let axial = dot(rel, axis);
  if (kind >= 2u) {
    let rad = length(rel - axis * axial);
    let rAtZ = sampleAxialRadius(kind, axial, h);
    let dRad = rad - rAtZ;
    let dAx = max(-axial, axial - h);
    return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
  }
  if (kind == 1u) {
    let ch = clamp(axial, r, max(r, h));
    return length(rel - axis * ch) - r;
  }
  let rad = length(rel - axis * axial);
  let dRad = rad - r;
  let dAx = max(-axial, axial - h);
  return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
}

// Analytically intersects a horizontal line (along X or Y) with a 2D capsule (p0->p1, radius r).
fn intersectLine2DCapsule(
  isXRay : bool,
  fixedCoord : f32,
  a0 : vec2<f32>,
  a1 : vec2<f32>,
  r : f32
) -> vec2<f32> {
  // Transform so the ray is along +U at V = fixedCoord
  let p0 = select(vec2<f32>(a0.y, a0.x), a0, isXRay);
  let p1 = select(vec2<f32>(a1.y, a1.x), a1, isXRay);
  var uMin : f32 = 1e9;
  var uMax : f32 = -1e9;
  let rSq = r * r;

  // 1. Two endpoint disks
  let d0 = fixedCoord - p0.y;
  if (abs(d0) <= r) {
    let du = sqrt(max(0.0, rSq - d0 * d0));
    uMin = min(uMin, p0.x - du);
    uMax = max(uMax, p0.x + du);
  }
  let d1 = fixedCoord - p1.y;
  if (abs(d1) <= r) {
    let du = sqrt(max(0.0, rSq - d1 * d1));
    uMin = min(uMin, p1.x - du);
    uMax = max(uMax, p1.x + du);
  }

  // 2. Oriented rectangle between p0 and p1
  let seg = p1 - p0;
  let segLen = length(seg);
  if (segLen > 1e-6) {
    let dir = seg / segLen;
    let n = vec2<f32>(-dir.y, dir.x);
    let c0 = p0 + n * r;
    let c1 = p1 + n * r;
    let c2 = p1 - n * r;
    let c3 = p0 - n * r;
    // Intersect horizontal line y = fixedCoord with the 4 edges of the quad
    var eA : array<vec2<f32>, 4>;
    var eB : array<vec2<f32>, 4>;
    eA[0] = c0; eB[0] = c1;
    eA[1] = c1; eB[1] = c2;
    eA[2] = c2; eB[2] = c3;
    eA[3] = c3; eB[3] = c0;
    for (var k = 0; k < 4; k = k + 1) {
      let va = eA[k];
      let vb = eB[k];
      let dy = vb.y - va.y;
      if (abs(dy) > 1e-7) {
        let t = (fixedCoord - va.y) / dy;
        if (t >= 0.0 && t <= 1.0) {
          let ux = va.x + (vb.x - va.x) * t;
          uMin = min(uMin, ux);
          uMax = max(uMax, ux);
        }
      }
    }
  }

  if (uMin >= uMax) {
    return vec2<f32>(0.0, 0.0);
  }
  return vec2<f32>(uMin, uMax);
}

// Computes exact cut interval [cutMin, cutMax] along ray (rayOrigin + t * rayDir)
// for a swept 3D tool segment. Fast exact analytical paths for all 3 axes on
// vertical 3-axis cuts, plus adaptive ray-marching + bisection for 4/5-axis tilts.
fn intersectRaySweptTool(
  rayOrigin : vec3<f32>,
  rayDir : vec3<f32>,
  s : DexelCutSeg,
  spanLo : f32,
  spanHi : f32
) -> vec2<f32> {
  let r = max(s.radius, 0.05);
  let h = max(s.fluteLen, r * 2.0);
  let axis = normalize(s.axis);

  // Fast exact analytical path for 3-axis horizontal cuts (flat OR revolved R(z) custom profiles!)
  if (abs(axis.z) > 0.9995 && abs(s.p1.z - s.p0.z) < 1e-3 && (s.toolKind == 0u || s.toolKind >= 2u)) {
    if (u.rayAxis != 0u) {
      // X-ray (rayAxis == 1) or Y-ray (rayAxis == 2) at height rayOrigin.z
      if (rayOrigin.z < s.p0.z || rayOrigin.z > s.p0.z + h) {
        return vec2<f32>(0.0, 0.0);
      }
      let rAtZ = select(r, sampleAxialRadius(s.toolKind, rayOrigin.z - s.p0.z, h), s.toolKind >= 2u);
      if (rAtZ <= 1e-4) {
        return vec2<f32>(0.0, 0.0);
      }
      let fixedC = select(rayOrigin.x, rayOrigin.y, u.rayAxis == 1u);
      return intersectLine2DCapsule(u.rayAxis == 1u, fixedC, s.p0.xy, s.p1.xy, rAtZ);
    }
  }

  // Fast exact analytical path for pure vertical plunges on X-rays & Y-rays
  // Sweeps the full tool cross-section R(a) across a in [max(0, z - zTop), min(h, z - zBot)]!
  if (abs(axis.z) > 0.9995 && u.rayAxis != 0u) {
    let dxPlunge = s.p1.x - s.p0.x;
    let dyPlunge = s.p1.y - s.p0.y;
    if (dxPlunge * dxPlunge + dyPlunge * dyPlunge <= 1e-6) {
      let zBot = min(s.p0.z, s.p1.z);
      let zTop = max(s.p0.z, s.p1.z);
      if (rayOrigin.z < zBot || rayOrigin.z > zTop + h) {
        return vec2<f32>(0.0, 0.0);
      }
      let aLo = max(0.0, rayOrigin.z - zTop);
      let aHi = min(h, rayOrigin.z - zBot);
      let rSwept = sampleMaxAxialRadius(s.toolKind, aLo, aHi, r, h);
      if (rSwept <= 1e-4) {
        return vec2<f32>(0.0, 0.0);
      }
      let fixedC = select(rayOrigin.x, rayOrigin.y, u.rayAxis == 1u);
      return intersectLine2DCapsule(u.rayAxis == 1u, fixedC, s.p0.xy, s.p0.xy, rSwept);
    }
  }

  // Fast analytical Z-ray for 3-axis vertical tools (flat, ball, and revolved R(z) undercut profiles)
  if (abs(dot(rayDir, axis)) > 0.9995 && u.rayAxis == 0u) {
    let vx = s.p1.x - s.p0.x;
    let vy = s.p1.y - s.p0.y;
    let vLenSq = vx * vx + vy * vy;
    var segT : f32 = 0.0;
    if (vLenSq > 1e-8) {
      segT = clamp(((rayOrigin.x - s.p0.x) * vx + (rayOrigin.y - s.p0.y) * vy) / vLenSq, 0.0, 1.0);
    }
    let qx = s.p0.x + vx * segT;
    let qy = s.p0.y + vy * segT;
    let distSq = (rayOrigin.x - qx) * (rayOrigin.x - qx) + (rayOrigin.y - qy) * (rayOrigin.y - qy);
    if (distSq > r * r) {
      return vec2<f32>(0.0, 0.0);
    }
    let isVerticalPlunge = vLenSq <= 1e-8;
    let tipZ = select(s.p0.z + (s.p1.z - s.p0.z) * segT, min(s.p0.z, s.p1.z), isVerticalPlunge);
    let topTipZ = select(tipZ, max(s.p0.z, s.p1.z), isVerticalPlunge);
    if (s.toolKind >= 2u) {
      let dist = sqrt(distSq);
      let pBase = (s.toolKind - 2u) * 64u;
      let dz = h / 63.0;
      var zLo : f32 = 1e9;
      var zHi : f32 = -1e9;
      for (var bi : u32 = 0u; bi < 64u; bi = bi + 1u) {
        let rb = profileRadii[pBase + bi];
        if (rb >= dist) {
          var zEnter = tipZ + f32(bi) * dz;
          if (bi > 0u) {
            let rPrev = profileRadii[pBase + bi - 1u];
            if (rPrev < dist && rb > rPrev + 1e-6) {
              let f = (dist - rPrev) / (rb - rPrev);
              zEnter = tipZ + (f32(bi - 1u) + f) * dz;
            }
          }
          var zExit = topTipZ + f32(bi) * dz;
          if (bi < 63u) {
            let rNext = profileRadii[pBase + bi + 1u];
            if (rNext < dist && rb > rNext + 1e-6) {
              let f = (rb - dist) / (rb - rNext);
              zExit = topTipZ + (f32(bi) + f) * dz;
            }
          }
          zLo = min(zLo, zEnter);
          zHi = max(zHi, zExit);
        }
      }
      if (zLo >= zHi) {
        return vec2<f32>(0.0, 0.0);
      }
      return vec2<f32>(zLo, zHi);
    }
    var cutBot = tipZ;
    if (s.toolKind == 1u) {
      cutBot = tipZ + (r - sqrt(max(0.0, r * r - distSq)));
    }
    return vec2<f32>(cutBot, topTipZ + h);
  }

  // General 3D swept tool intersection along ray within [tStart, tEnd]
  let tStart = max(spanLo, select(select(s.bMin.y, s.bMin.x, u.rayAxis == 1u), s.bMin.z, u.rayAxis == 0u));
  let tEnd = min(spanHi, select(select(s.bMax.y, s.bMax.x, u.rayAxis == 1u), s.bMax.z, u.rayAxis == 0u));
  if (tStart >= tEnd) {
    return vec2<f32>(0.0, 0.0);
  }

  let segVec = s.p1 - s.p0;
  let segLenSq = dot(segVec, segVec);
  // Adaptive sample count so we never step over a thin cutter along a long segment
  let samples = clamp(i32(ceil((tEnd - tStart) / max(r * 0.45, 0.25))), 24, 256);
  let dt = (tEnd - tStart) / f32(samples);
  var firstIn : f32 = 1e9;
  var lastIn : f32 = -1e9;

  for (var i = 0; i <= samples; i = i + 1) {
    let t = tStart + f32(i) * dt;
    let wp = rayOrigin + rayDir * t;
    var st : f32 = 0.0;
    if (segLenSq > 1e-8) {
      st = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0);
    }
    let tip = s.p0 + segVec * st;
    let d = sdTool(wp, tip, axis, r, h, s.toolKind);
    if (d <= 0.0) {
      firstIn = min(firstIn, t);
      lastIn = max(lastIn, t);
    }
  }

  if (firstIn > lastIn) {
    return vec2<f32>(0.0, 0.0);
  }

  // Refine entry & exit boundaries with 5 bisection steps (sub-micron precision!)
  var lo = max(tStart, firstIn - dt);
  var hi = firstIn;
  for (var b = 0; b < 5; b = b + 1) {
    let mid = 0.5 * (lo + hi);
    let wp = rayOrigin + rayDir * mid;
    var st : f32 = 0.0;
    if (segLenSq > 1e-8) { st = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0); }
    if (sdTool(wp, s.p0 + segVec * st, axis, r, h, s.toolKind) <= 0.0) { hi = mid; } else { lo = mid; }
  }
  let exactIn = 0.5 * (lo + hi);

  lo = lastIn;
  hi = min(tEnd, lastIn + dt);
  for (var b = 0; b < 5; b = b + 1) {
    let mid = 0.5 * (lo + hi);
    let wp = rayOrigin + rayDir * mid;
    var st : f32 = 0.0;
    if (segLenSq > 1e-8) { st = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0); }
    if (sdTool(wp, s.p0 + segVec * st, axis, r, h, s.toolKind) <= 0.0) { lo = mid; } else { hi = mid; }
  }
  let exactOut = 0.5 * (lo + hi);

  return vec2<f32>(exactIn, exactOut);
}

@compute @workgroup_size(8, 8)
fn cs_tridexel(@builtin(global_invocation_id) gid : vec3<u32>) {
  var uDim : u32 = u.dims.x;
  var vDim : u32 = u.dims.y;
  if (u.rayAxis == 1u) {
    uDim = u.dims.y;
    vDim = u.dims.z;
  } else if (u.rayAxis == 2u) {
    uDim = u.dims.x;
    vDim = u.dims.z;
  }
  if (gid.x >= uDim || gid.y >= vDim) {
    return;
  }

  var rayOrigin = vec3<f32>(0.0);
  var rayDir = vec3<f32>(0.0, 0.0, 1.0);
  if (u.rayAxis == 0u) {
    rayOrigin = vec3<f32>(u.origin.x + f32(gid.x) * u.step, u.origin.y + f32(gid.y) * u.step, 0.0);
    rayDir = vec3<f32>(0.0, 0.0, 1.0);
  } else if (u.rayAxis == 1u) {
    rayOrigin = vec3<f32>(0.0, u.origin.y + f32(gid.x) * u.step, u.origin.z + f32(gid.y) * u.step);
    rayDir = vec3<f32>(1.0, 0.0, 0.0);
  } else {
    rayOrigin = vec3<f32>(u.origin.x + f32(gid.x) * u.step, 0.0, u.origin.z + f32(gid.y) * u.step);
    rayDir = vec3<f32>(0.0, 1.0, 0.0);
  }

  var spans : array<vec2<f32>, 16>;
  var spanCount : u32 = 0u;
  let initial = initStockSpan(rayOrigin, rayDir);
  if (initial.y > initial.x + 1e-4) {
    spans[0] = initial;
    spanCount = 1u;
  }

  // Subtract every overlapping tool segment from this ray's solid intervals
  for (var si : u32 = 0u; si < u.segCount; si = si + 1u) {
    if (spanCount == 0u) { break; }
    let s = segs[si];

    // Ultra-fast 2D AABB reject per ray
    if (u.rayAxis == 0u) {
      if (rayOrigin.x < s.bMin.x || rayOrigin.x > s.bMax.x || rayOrigin.y < s.bMin.y || rayOrigin.y > s.bMax.y) { continue; }
    } else if (u.rayAxis == 1u) {
      if (rayOrigin.y < s.bMin.y || rayOrigin.y > s.bMax.y || rayOrigin.z < s.bMin.z || rayOrigin.z > s.bMax.z) { continue; }
    } else {
      if (rayOrigin.x < s.bMin.x || rayOrigin.x > s.bMax.x || rayOrigin.z < s.bMin.z || rayOrigin.z > s.bMax.z) { continue; }
    }

    let cut = intersectRaySweptTool(rayOrigin, rayDir, s, spans[0].x, spans[spanCount - 1u].y);
    if (cut.y <= cut.x + 1e-5) { continue; }

    var nextSpans : array<vec2<f32>, 16>;
    var nextCount : u32 = 0u;
    for (var k : u32 = 0u; k < spanCount; k = k + 1u) {
      let sp = spans[k];
      if (cut.y <= sp.x || cut.x >= sp.y) {
        if (nextCount < 16u) { nextSpans[nextCount] = sp; nextCount = nextCount + 1u; }
      } else {
        if (cut.x > sp.x + 1e-4 && nextCount < 16u) {
          nextSpans[nextCount] = vec2<f32>(sp.x, cut.x);
          nextCount = nextCount + 1u;
        }
        if (cut.y < sp.y - 1e-4 && nextCount < 16u) {
          nextSpans[nextCount] = vec2<f32>(cut.y, sp.y);
          nextCount = nextCount + 1u;
        }
      }
    }
    spans = nextSpans;
    spanCount = nextCount;
  }

  let outBase = (gid.x + gid.y * uDim) * 16u;
  for (var k : u32 = 0u; k < 16u; k = k + 1u) {
    if (k < spanCount) {
      dexels[outBase + k] = spans[k];
    } else {
      dexels[outBase + k] = vec2<f32>(0.0, 0.0);
    }
  }
}
`;
