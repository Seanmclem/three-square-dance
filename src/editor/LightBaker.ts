import * as THREE from "three";
import type { BakedLighting, LightDef } from "@/types";
import { meshChart, meshPatches, shelfPack, unwrapMesh, worldTriangles, type MeshPatches } from "@/world/lightmap/layout";
import { lightHash } from "@/world/lightmap/Lightmaps";

// Baked lighting (Phase 90 C2): renders the light of the scene's Baked lights into a
// lightmap, on the GPU, with the same light math the game uses (three.js Lambert:
// distance falloff, spot cones, shadows). Each surface is drawn flat into its place
// in the image (its lightmap layout) instead of onto the screen, and the lights are
// nudged a few centimeters per pass so the averaged shadows come out soft.
//
// Bounce light (Phase 90 C3): the direct light is read back, and the light each lit
// texel reflects (its irradiance × its surface's color × its area) is handed to a few
// hundred small "bounce lights" placed on the lit surfaces, picked in proportion to how
// much light they reflect. Each shines out like a matte surface does (brightest
// straight out, nothing along the surface) with its own shadow, and is drawn into a
// second image the same way as the direct light. A blur within each surface hides the
// grain, and the result is added to the direct light. One bounce; no sky yet.

const MAX_SIZE        = 2048;   // image side limit (16 MB on the GPU at the most)
const START_TPM       = 16;     // texels per meter tried first (6 cm); lowered until it fits
const SAMPLES         = 48;     // passes averaged for soft shadows
const LIGHTS_PER_PASS = 8;      // each shadowed light reads a texture slot
const JITTER          = 0.08;   // m, how far a light wanders between passes (shadow softness)
const BOUNCE_LIGHTS   = 768;    // bounce lights the reflected light is split into
const BOUNCE_NEAR     = 0.25;   // m, a bounce light stops getting brighter closer than this (no hot spots)
const BOUNCE_BLUR     = 3;      // texels, radius of the cleanup blur within a surface
const BOUNCE_STEPS    = 16;     // progress steps the bounce counts for (direct light: SAMPLES)
const STEPS           = SAMPLES + BOUNCE_STEPS + 2;

export interface BakeResult {
  lighting: Omit<BakedLighting, "file" | "bakedAt">;
  png:      Blob;
}

interface Surface { mesh: THREE.Mesh; tri: Float32Array; chart: Float32Array | undefined; mp: MeshPatches }

const srgbToLinear = (c: number) => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

/** A texture's average color (linear), from an 8 × 8 copy; mid grey if it can't be read. */
const averages = new WeakMap<THREE.Texture, THREE.Color>();
function textureAverage(tex: THREE.Texture): THREE.Color {
  let c = averages.get(tex);
  if (c) return c;
  c = new THREE.Color(0.5, 0.5, 0.5);
  try {
    const cv = new OffscreenCanvas(8, 8);
    const ctx = cv.getContext("2d")!;
    ctx.drawImage(tex.image as CanvasImageSource, 0, 0, 8, 8);
    const d = ctx.getImageData(0, 0, 8, 8).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += srgbToLinear(d[i]! / 255); g += srgbToLinear(d[i + 1]! / 255); b += srgbToLinear(d[i + 2]! / 255); }
    c.setRGB(r / 64, g / 64, b / 64);
  } catch { /* not drawable (still loading, compressed): grey */ }
  averages.set(tex, c);
  return c;
}

/** How much light a surface reflects, per color: its material's color × its texture's
 *  average (the first material of a multi-material mesh), at most 0.9. */
function albedoOf(mesh: THREE.Mesh): THREE.Color {
  const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
  const c = new THREE.Color(1, 1, 1);
  if (mat?.color) c.copy(mat.color);
  if (mat?.map?.image) c.multiply(textureAverage(mat.map));
  c.setRGB(Math.min(c.r, 0.9), Math.min(c.g, 0.9), Math.min(c.b, 0.9));
  return c;
}

/** Corner normals in world space, in the same order as worldTriangles. */
function worldNormals(mesh: THREE.Mesh, tri: Float32Array): Float32Array {
  const geo = mesh.geometry;
  const nAttr = geo.getAttribute("normal");
  const index = geo.getIndex();
  const out = new Float32Array(tri.length);
  const nm = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const v = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < tri.length / 3; i++) {
    if (nAttr) {
      v.fromBufferAttribute(nAttr, index ? index.getX(i) : i).applyMatrix3(nm).normalize();
    } else {
      const t = Math.floor(i / 3) * 9;
      a.fromArray(tri, t); b.fromArray(tri, t + 3); c.fromArray(tri, t + 6);
      v.subVectors(b, a).cross(c.sub(a)).normalize();
    }
    out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z;
  }
  return out;
}

function makeLight(def: LightDef): THREE.PointLight | THREE.SpotLight {
  const light = def.kind === "spot"
    ? new THREE.SpotLight(def.color, def.intensity, def.range ?? 0, THREE.MathUtils.degToRad(def.angleDeg ?? 30), 0.3)
    : new THREE.PointLight(def.color, def.intensity, def.range ?? 0);
  light.position.set(def.position.x, def.position.y, def.position.z);
  // Always shadowed: in a bake a shadow costs nothing in game, and without one the
  // light would shine through floors and walls.
  light.castShadow = true;
  light.shadow.mapSize.set(1024, 1024);
  light.shadow.bias = -0.0005;
  light.shadow.normalBias = 0.02;
  light.shadow.camera.near = 0.05;
  light.shadow.camera.far = def.range || 50;
  if (light instanceof THREE.SpotLight) {
    const pitch = THREE.MathUtils.degToRad(def.pitchDeg ?? 90), yaw = THREE.MathUtils.degToRad(def.yawDeg ?? 0);
    const h = Math.cos(pitch);
    light.target.position.set(def.position.x - Math.sin(yaw) * h * 5, def.position.y - Math.sin(pitch) * 5, def.position.z - Math.cos(yaw) * h * 5);
  }
  return light;
}

/** Yield to the event loop. A message, not a timer: timers slow to once a second while
 *  the window is in the background, which would stall a bake left running. */
const yieldTask = () => new Promise<void>(resolve => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => resolve();
  ch.port2.postMessage(null);
});

const toSrgb = (c: number) => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

/**
 * Bake `lights` onto `surfaces` (which also cast shadows); `occluders` only cast
 * shadows. Resolves with the layout record and the PNG to save beside the scene.
 */
export async function bakeLightmap(opts: {
  renderer:    THREE.WebGLRenderer;
  surfaces:    THREE.Mesh[];
  occluders:   THREE.Mesh[];
  lights:      LightDef[];
  onProgress?: (fraction: number) => void;
}): Promise<BakeResult> {
  const { renderer, lights } = opts;
  if (lights.length === 0) throw new Error("No lights are marked Baked.");

  // ── Layout: one place per distinct surface, at the finest density that fits ──
  const byHash = new Map<string, Surface>();
  for (const mesh of opts.surfaces) {
    const tri = worldTriangles(mesh);
    if (tri.length === 0) continue;
    const chart = meshChart(mesh);
    const mp = meshPatches(tri, chart);
    if (!byHash.has(mp.fingerprint)) byHash.set(mp.fingerprint, { mesh, tri, chart, mp });
  }
  const surfaces = [...byHash.values()];
  if (surfaces.length === 0) throw new Error("Nothing to bake onto (no walls, floors, platforms, stairs or shapes).");

  let tpm = START_TPM;
  let layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm, s.chart));
  let pack = shelfPack(layouts);
  while (Math.max(pack.w, pack.h) > MAX_SIZE) {
    tpm = Math.round(tpm * Math.max(0.5, 0.95 * MAX_SIZE / Math.max(pack.w, pack.h)) * 1000) / 1000;
    if (tpm < 0.5) throw new Error("The scene is too big to bake into one image.");
    layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm, s.chart));
    pack = shelfPack(layouts);
  }
  const W = Math.ceil(pack.w / 4) * 4, H = Math.ceil(pack.h / 4) * 4;

  // ── The bake scene: every surface drawn flat at its place in the image ──
  const weight = { value: 1 / SAMPLES };
  const unwrapMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  unwrapMat.depthTest = false;
  unwrapMat.depthWrite = false;
  unwrapMat.blending = THREE.CustomBlending;   // passes add up in the image
  unwrapMat.blendSrc = THREE.OneFactor;
  unwrapMat.blendDst = THREE.OneFactor;
  unwrapMat.blendEquation = THREE.AddEquation;
  unwrapMat.onBeforeCompile = shader => {
    shader.uniforms.bakeWeight = weight;
    shader.vertexShader = "attribute vec2 bakeUv;\n"
      + shader.vertexShader.replace(/}\s*$/, "\tgl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0);\n}");
    // Lambert outputs irradiance × white / π; the lightmap stores irradiance.
    shader.fragmentShader = "uniform float bakeWeight;\n"
      + shader.fragmentShader.replace(/}\s*$/, "\tgl_FragColor = vec4(gl_FragColor.rgb * PI * bakeWeight, bakeWeight);\n}");
  };
  unwrapMat.customProgramCacheKey = () => "lightmap-bake";
  const occluderMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false, side: THREE.DoubleSide });

  const scene = new THREE.Scene();
  const geometries: THREE.BufferGeometry[] = [];
  const bakeMeshes: THREE.Mesh[] = [];
  const lighting: BakeResult["lighting"] = { width: W, height: H, scale: 1, texelsPerMeter: tpm, meshes: {}, lights: {} };
  surfaces.forEach((s, i) => {
    const lay = layouts[i]!;
    const x = pack.x[i]!, y = pack.y[i]!;
    lighting.meshes[s.mp.fingerprint] = [x, y, lay.w, lay.h];
    const uv = new Float32Array(lay.local.length);
    for (let k = 0; k < uv.length; k += 2) {
      uv[k]     = (lay.local[k]!     + x) / W;
      uv[k + 1] = (lay.local[k + 1]! + y) / H;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(s.tri, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(worldNormals(s.mesh, s.tri), 3));
    geo.setAttribute("bakeUv", new THREE.BufferAttribute(uv, 2));
    // For the bounce: which surface each texel is on, and how much area it stands for.
    geo.setAttribute("bakeSurf", new THREE.BufferAttribute(new Float32Array(s.tri.length / 3).fill(i), 1));
    const area = new Float32Array(s.tri.length / 3);
    for (let k = 0; k < area.length; k++) area[k] = lay.texelArea[Math.floor(k / 3)]!;
    geo.setAttribute("bakeArea", new THREE.BufferAttribute(area, 1));
    geometries.push(geo);
    const m = new THREE.Mesh(geo, unwrapMat);
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    scene.add(m);
    bakeMeshes.push(m);
  });
  for (const o of opts.occluders) {
    o.updateWorldMatrix(true, false);
    const m = new THREE.Mesh(o.geometry, occluderMat);
    m.matrixAutoUpdate = false;
    m.matrix.copy(o.matrixWorld);
    m.castShadow = true;
    m.frustumCulled = false;
    scene.add(m);
  }
  const bakeLights = lights.map(def => {
    lighting.lights[def.id] = lightHash(def);
    const l = makeLight(def);
    scene.add(l);
    if (l instanceof THREE.SpotLight) scene.add(l.target);
    return { def, l };
  });
  const passes: typeof bakeLights[] = [];
  for (let i = 0; i < bakeLights.length; i += LIGHTS_PER_PASS) passes.push(bakeLights.slice(i, i + LIGHTS_PER_PASS));

  // ── Render: SAMPLES × passes, each light nudged, all summed into the target ──
  const rt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const camera = new THREE.PerspectiveCamera();
  const jitter = new THREE.Vector3();
  const withTarget = (fn: () => void) => {
    const prev = {
      target: renderer.getRenderTarget(), autoClear: renderer.autoClear,
      color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(),
      shadows: renderer.shadowMap.enabled, shadowAuto: renderer.shadowMap.autoUpdate,
    };
    renderer.setRenderTarget(rt);
    renderer.autoClear = false;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = true;
    try { fn(); } finally {
      renderer.setRenderTarget(prev.target);
      renderer.autoClear = prev.autoClear;
      renderer.setClearColor(prev.color, prev.alpha);
      renderer.shadowMap.enabled = prev.shadows;
      renderer.shadowMap.autoUpdate = prev.shadowAuto;
    }
  };

  try {
    withTarget(() => { renderer.setClearColor(0x000000, 0); renderer.clear(); });
    for (let s = 0; s < SAMPLES; s++) {
      withTarget(() => {
        for (const pass of passes) {
          for (const { l } of bakeLights) l.visible = pass.some(p => p.l === l);
          for (const { def, l } of pass) {
            do jitter.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
            while (jitter.lengthSq() > 1);
            l.position.set(def.position.x, def.position.y, def.position.z).addScaledVector(jitter, s === 0 ? 0 : JITTER);
          }
          renderer.render(scene, camera);
        }
      });
      opts.onProgress?.((s + 1) / STEPS);
      await yieldTask();   // let the editor draw a frame
    }

    // ── Read back, fill the gaps around patches, encode ──
    const half = new Uint16Array(W * H * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, W, H, half);
    const rgb = new Float32Array(W * H * 3);
    const covered = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      if (THREE.DataUtils.fromHalfFloat(half[i * 4 + 3]!) <= 0) continue;
      covered[i] = 1;
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.max(0, THREE.DataUtils.fromHalfFloat(half[i * 4 + c]!));
    }
    // ── Bounce light, added to the direct light ──
    const bounce = await bakeBounce({
      renderer, scene, camera, W, H, direct: rgb, bakeMeshes, occluders: opts.occluders,
      albedo: surfaces.map(s => albedoOf(s.mesh)),
      lightsOff: () => { for (const { l } of bakeLights) l.visible = false; },
      onPass: (k, n) => opts.onProgress?.((SAMPLES + (k + 1) / n * BOUNCE_STEPS) / STEPS),
    });
    if (bounce) for (let i = 0; i < W * H; i++) {
      if (!covered[i]) continue;
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = rgb[i * 3 + c]! + bounce[i * 3 + c]!;
    }

    // Texels a patch only partly covers were never drawn; filtering reads them, so
    // grow each patch outward a few texels (the padding around every patch).
    for (let pass = 0; pass < 3; pass++) {
      const add: number[] = [];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (covered[i]) continue;
        let n = 0, r = 0, g = 0, b = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (covered[j] !== 1) continue;
          n++; r += rgb[j * 3]!; g += rgb[j * 3 + 1]!; b += rgb[j * 3 + 2]!;
        }
        if (n) { rgb[i * 3] = r / n; rgb[i * 3 + 1] = g / n; rgb[i * 3 + 2] = b / n; add.push(i); }
      }
      for (const i of add) covered[i] = 1;
    }
    opts.onProgress?.((STEPS - 1) / STEPS);

    // Scale: white = the 99.5th percentile, so a few hot texels right at a bulb
    // don't flatten the rest into the dark end of 8 bits.
    const sample: number[] = [];
    const stride = Math.max(1, Math.floor((W * H) / 250_000));
    for (let i = 0; i < W * H; i += stride) if (covered[i]) sample.push(Math.max(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!));
    sample.sort((a, b) => a - b);
    const top = sample.length ? sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))]! : 0;
    lighting.scale = Number(Math.max(top, 1e-4).toPrecision(4));

    const img = new ImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const o = ((H - 1 - y) * W + x) * 4;   // GPU rows run bottom-up; image rows top-down
      for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(255 * toSrgb(Math.min(1, rgb[i * 3 + c]! / lighting.scale)));
      img.data[o + 3] = 255;
    }
    const canvas = new OffscreenCanvas(W, H);
    canvas.getContext("2d")!.putImageData(img, 0, 0);
    const png = await canvas.convertToBlob({ type: "image/png" });
    opts.onProgress?.(1);
    return { lighting, png };
  } finally {
    rt.dispose();
    for (const g of geometries) g.dispose();
    unwrapMat.dispose();
    occluderMat.dispose();
    for (const { l } of bakeLights) l.dispose();
  }
}

/** Bounce lights in one pass: each reads a shadow texture, like the direct lights. */
const BOUNCE_PER_PASS = 8;

/**
 * The first bounce, as irradiance per texel (same layout as `direct`), or null when
 * nothing is lit or the GPU can't hold full-precision positions. Leaves `scene` with
 * its surfaces back on their bake material and the bounce lights removed.
 */
async function bakeBounce(o: {
  renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera;
  W: number; H: number; direct: Float32Array;
  bakeMeshes: THREE.Mesh[]; occluders: THREE.Mesh[]; albedo: THREE.Color[];
  lightsOff: () => void;
  onPass: (k: number, n: number) => void;
}): Promise<Float32Array | null> {
  const { renderer, scene, camera, W, H, direct, bakeMeshes, albedo } = o;
  if (!renderer.extensions.has("EXT_color_buffer_float")) {
    console.warn("[lightmap] this GPU can't render full-precision positions; baked without bounce light");
    return null;
  }
  const N = W * H;
  const restoreMat = bakeMeshes[0]?.material as THREE.Material;
  o.lightsOff();

  // ── Each texel's position, surface, facing and area (the G-buffer) ──
  const gbufMat = new THREE.ShaderMaterial({
    uniforms: { mode: { value: 0 } },
    vertexShader: `attribute vec2 bakeUv; attribute float bakeSurf; attribute float bakeArea;
      varying vec3 vP; varying vec3 vN; varying float vS; varying float vA;
      void main() { vP = position; vN = normal; vS = bakeSurf; vA = bakeArea; gl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0); }`,
    fragmentShader: `uniform int mode; varying vec3 vP; varying vec3 vN; varying float vS; varying float vA;
      void main() { gl_FragColor = mode == 0 ? vec4(vP, vS + 1.0) : vec4(normalize(vN), vA); }`,
    side: THREE.DoubleSide, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
  });
  const gRt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.FloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const pos = new Float32Array(N * 4), nrm = new Float32Array(N * 4);
  const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
  const prevColor = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
  const prevShadows = renderer.shadowMap.enabled, prevShadowAuto = renderer.shadowMap.autoUpdate;
  const occVisible = o.occluders.length ? scene.children.filter(c => !bakeMeshes.includes(c as THREE.Mesh) && (c as THREE.Mesh).isMesh) : [];
  const vpls: THREE.SpotLight[] = [];
  const bounceRt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const bounceMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  try {
    renderer.setRenderTarget(gRt);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    for (const m of bakeMeshes) m.material = gbufMat;
    for (const m of occVisible) m.visible = false;
    for (const [mode, out] of [[0, pos], [1, nrm]] as const) {
      gbufMat.uniforms.mode!.value = mode;
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(gRt, 0, 0, W, H, out);
    }
    for (const m of occVisible) m.visible = true;

    // ── Where the light gets reflected: pick bounce lights in proportion to it ──
    const flux = new Float32Array(N * 3);
    const cdf = new Float64Array(N);
    let total = 0;
    for (let i = 0; i < N; i++) {
      const sid = pos[i * 4 + 3]!;
      if (sid > 0) {
        const al = albedo[Math.round(sid) - 1]!, a = nrm[i * 4 + 3]!;
        flux[i * 3]     = al.r * direct[i * 3]!     * a;
        flux[i * 3 + 1] = al.g * direct[i * 3 + 1]! * a;
        flux[i * 3 + 2] = al.b * direct[i * 3 + 2]! * a;
        total += flux[i * 3] + flux[i * 3 + 1] + flux[i * 3 + 2];
      }
      cdf[i] = total;
    }
    if (!(total > 0)) return null;
    // Stratified picks: one per equal slice of the total, so bright areas get many.
    const picks: number[] = [];
    for (let k = 0; k < BOUNCE_LIGHTS; k++) {
      const x = (k + Math.random()) / BOUNCE_LIGHTS * total;
      let lo = 0, hi = N - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid]! < x) lo = mid + 1; else hi = mid; }
      picks.push(lo);
    }

    // ── Draw the bounce lights into the bounce image ──
    // A matte surface sends light out brightest straight ahead, falling off with the
    // cosine and nothing along the surface: the spot cone is swapped for that, and the
    // falloff stops growing inside BOUNCE_NEAR so a light on a wall doesn't burn a spot
    // into the corner next to it.
    const pars = THREE.ShaderChunk.lights_pars_begin;
    const parsBounce = pars
      .replace("max( pow( lightDistance, decayExponent ), 0.01 )", "max( pow( lightDistance, decayExponent ), bakeNear2 )")
      .replace("return smoothstep( coneCosine, penumbraCosine, angleCosine );", "return max( angleCosine, 0.0 );");
    if (parsBounce.split("bakeNear2").length !== 2 || !parsBounce.includes("max( angleCosine, 0.0 )")) {
      console.warn("[lightmap] three.js light code changed; baked without bounce light");
      return null;
    }
    bounceMat.depthTest = false;
    bounceMat.depthWrite = false;
    bounceMat.blending = THREE.CustomBlending;
    bounceMat.blendSrc = THREE.OneFactor;
    bounceMat.blendDst = THREE.OneFactor;
    bounceMat.blendEquation = THREE.AddEquation;
    bounceMat.onBeforeCompile = shader => {
      shader.vertexShader = "attribute vec2 bakeUv;\n"
        + shader.vertexShader.replace(/}\s*$/, "\tgl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0);\n}");
      shader.fragmentShader = `uniform float bakeNear2;\n`
        + shader.fragmentShader
          .replace("#include <lights_pars_begin>", parsBounce)
          .replace(/}\s*$/, "\tgl_FragColor = vec4(gl_FragColor.rgb * PI, 0.0);\n}");
      shader.uniforms.bakeNear2 = { value: BOUNCE_NEAR * BOUNCE_NEAR };
    };
    bounceMat.customProgramCacheKey = () => "lightmap-bounce";
    for (const m of bakeMeshes) m.material = bounceMat;
    for (let k = 0; k < BOUNCE_PER_PASS; k++) {
      const l = new THREE.SpotLight(0xffffff, 0, 0, THREE.MathUtils.degToRad(85), 0, 2);
      l.castShadow = true;
      l.shadow.mapSize.set(512, 512);
      l.shadow.bias = -0.0005;
      l.shadow.normalBias = 0.02;
      l.shadow.camera.near = 0.02;
      l.shadow.camera.far = 60;
      scene.add(l, l.target);
      vpls.push(l);
    }
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = true;
    renderer.setRenderTarget(bounceRt);
    renderer.clear();
    const passes = Math.ceil(picks.length / BOUNCE_PER_PASS);
    const share = 1 / picks.length;
    for (let pass = 0; pass < passes; pass++) {
      for (let k = 0; k < BOUNCE_PER_PASS; k++) {
        const l = vpls[k]!;
        const i = picks[pass * BOUNCE_PER_PASS + k];
        if (i === undefined) { l.intensity = 0; continue; }
        const w = (flux[i * 3]! + flux[i * 3 + 1]! + flux[i * 3 + 2]!) / total;   // chance it was picked
        // Its share of the reflected light, as a matte emitter's peak intensity (flux / π).
        const r = flux[i * 3]! / w * share / Math.PI, g = flux[i * 3 + 1]! / w * share / Math.PI, b = flux[i * 3 + 2]! / w * share / Math.PI;
        const peak = Math.max(r, g, b, 1e-12);
        l.color.setRGB(r / peak, g / peak, b / peak);
        l.intensity = peak;
        const nx = nrm[i * 4]!, ny = nrm[i * 4 + 1]!, nz = nrm[i * 4 + 2]!;
        l.position.set(pos[i * 4]! + nx * 0.02, pos[i * 4 + 1]! + ny * 0.02, pos[i * 4 + 2]! + nz * 0.02);
        l.target.position.set(l.position.x + nx, l.position.y + ny, l.position.z + nz);
        l.target.updateMatrixWorld();
      }
      renderer.render(scene, camera);
      if (pass % 4 === 3) { o.onPass(pass, passes); renderer.setRenderTarget(prevTarget); await yieldTask(); renderer.setRenderTarget(bounceRt); }
    }
    const half = new Uint16Array(N * 4);
    renderer.readRenderTargetPixels(bounceRt, 0, 0, W, H, half);
    const raw = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) raw[i * 3 + c] = Math.max(0, THREE.DataUtils.fromHalfFloat(half[i * 4 + c]!));
    await yieldTask();

    // ── Cleanup blur: average with nearby texels on the same surface facing the same way ──
    const out = new Float32Array(N * 3);
    const R = BOUNCE_BLUR;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, sid = pos[i * 4 + 3]!;
      if (!(sid > 0)) continue;
      const nx = nrm[i * 4]!, ny = nrm[i * 4 + 1]!, nz = nrm[i * 4 + 2]!;
      let n = 0, r = 0, g = 0, b = 0;
      for (let dy = -R; dy <= R; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -R; dx <= R; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const j = yy * W + xx;
          if (pos[j * 4 + 3] !== sid) continue;
          if (nx * nrm[j * 4]! + ny * nrm[j * 4 + 1]! + nz * nrm[j * 4 + 2]! < 0.8) continue;
          n++; r += raw[j * 3]!; g += raw[j * 3 + 1]!; b += raw[j * 3 + 2]!;
        }
      }
      out[i * 3] = r / n; out[i * 3 + 1] = g / n; out[i * 3 + 2] = b / n;
    }
    return out;
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAuto;
    renderer.setClearColor(prevColor, prevAlpha);
    renderer.shadowMap.enabled = prevShadows;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    for (const m of bakeMeshes) m.material = restoreMat;
    for (const l of vpls) { scene.remove(l, l.target); l.dispose(); }
    gbufMat.dispose();
    bounceMat.dispose();
    gRt.dispose();
    bounceRt.dispose();
  }
}
