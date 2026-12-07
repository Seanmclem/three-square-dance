import * as THREE from "three";
import type { BakedLighting, LightDef } from "@/types";
import { meshChart, meshPatches, unwrapMesh, worldTriangles } from "./layout";

// Baked lighting (Phase 90 C): puts a scene's lightmap onto its surfaces. Owned by
// ZoneManager (editor and runtime). With no bake in the scene nothing here runs, so
// a scene that doesn't use baking pays nothing.

/** Can this light be baked? Point and spot only (a sun would need the whole level). */
export function canBakeLight(def: LightDef): boolean {
  return def.kind === "point" || def.kind === "spot";
}

/** Everything about a light that changes the light it throws. */
export function lightHash(def: LightDef): string {
  const r = (n: number | undefined) => (n ?? 0).toFixed(4);
  return [def.kind, r(def.position.x), r(def.position.y), r(def.position.z), def.color,
    r(def.intensity), r(def.range), r(def.angleDeg ?? 30), r(def.pitchDeg ?? 90), r(def.yawDeg ?? 0)].join("|");
}

interface MeshLightmapState {
  ref:   BakedLighting;
  ok:    boolean;                                    // has a place in the lightmap
  orig?: THREE.Material | THREE.Material[];          // the material(s) before the lightmapped copy
}

const lmState = (m: THREE.Mesh) => (m.userData as { _lightmap?: MeshLightmapState });

// Corner darkening (Phase 90 C3): the bake's grey image multiplies the scene's ambient
// and sky (environment) light on lightmapped surfaces, after the lightmap is read; the
// baked lamp light itself is left alone. A GLSL patch on three r167's
// lights_fragment_maps chunk (a TSL node under WebGPURenderer would replace it).
const AO_GLSL = `
#if defined( RE_IndirectDiffuse ) && defined( USE_LIGHTMAP )
	{
		float bakedAo = texture2D( bakedAoMap, vLightMapUv ).r;
		irradiance = ( irradiance - lightMapIrradiance ) * bakedAo + lightMapIrradiance;
		iblIrradiance *= bakedAo;
		#if defined( RE_IndirectSpecular )
			radiance *= bakedAo;
		#endif
	}
#endif
`;

export class Lightmaps {
  private _ref: BakedLighting | undefined;
  private _tex: THREE.Texture | null = null;
  // The corner darkening image, behind a uniform shared by every lightmapped copy: plain
  // white until it loads (or if it can't), so copies never wait on it or recompile.
  private readonly _white = (() => { const t = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat); t.needsUpdate = true; return t; })();
  private readonly _ao = { value: this._white as THREE.Texture };
  // "waiting": the host doesn't know the game's folder yet (the editor opens the project
  // after the scene); treated like loading, and retried by reload().
  private _texState: "none" | "waiting" | "loading" | "ready" | "missing" = "none";
  private readonly _clones = new Map<THREE.Material, THREE.Material>();
  private _applied = new Set<THREE.Mesh>();
  private _stale = 0;

  /** `onTextureSettled` fires when the image finishes loading or fails, so the owner
   *  can re-check whether the bake is usable. */
  constructor(private readonly _onTextureSettled: () => void) {}

  get ref(): BakedLighting | undefined { return this._ref; }
  get textureState(): "none" | "waiting" | "loading" | "ready" | "missing" { return this._texState; }
  /** Surfaces seen on the last apply() with no place in the lightmap. */
  get staleSurfaces(): number { return this._stale; }

  /** Switch to `ref` (or none). Loads its image from `baseUrl` (the game's folder). */
  setRef(ref: BakedLighting | undefined, baseUrl: string | null): void {
    if (ref === this._ref) return;
    this._load(ref, baseUrl);
  }

  /** Try the image again once the game's folder is known. */
  reload(baseUrl: string | null): void {
    if (this._ref && this._texState === "waiting" && baseUrl) this._load(this._ref, baseUrl);
  }

  private _load(ref: BakedLighting | undefined, baseUrl: string | null): void {
    this.removeAll();
    this._tex?.dispose();
    this._tex = null;
    if (this._ao.value !== this._white) this._ao.value.dispose();
    this._ao.value = this._white;
    this._ref = ref;
    this._texState = "none";
    if (!ref) return;
    if (!baseUrl) { this._texState = "waiting"; return; }
    this._texState = "loading";
    const url = new URL(ref.file, new URL(baseUrl, window.location.href)).href;
    const tex = new THREE.TextureLoader().load(url,
      () => { if (this._tex === tex) { this._texState = "ready"; this._onTextureSettled(); } },
      undefined,
      () => {
        if (this._tex !== tex) return;
        console.warn(`[lightmap] could not load ${url}; baked lights fall back to real-time`);
        this._texState = "missing";
        this._onTextureSettled();
      });
    tex.channel = 1;                         // reads uv1
    tex.colorSpace = THREE.SRGBColorSpace;   // stored sRGB-encoded for precision in the darks
    tex.generateMipmaps = false;             // mips would bleed light between patches
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    this._tex = tex;
    if (ref.aoFile) {
      const aoUrl = new URL(ref.aoFile, new URL(baseUrl, window.location.href)).href;
      const ao = new THREE.TextureLoader().load(aoUrl,
        () => { if (this._ref === ref) this._ao.value = ao; else ao.dispose(); },
        undefined,
        () => { console.warn(`[lightmap] could not load ${aoUrl}; corners won't be darkened`); ao.dispose(); });
      ao.format = THREE.RedFormat;          // one byte per texel on the GPU
      ao.colorSpace = THREE.NoColorSpace;
      ao.generateMipmaps = false;
      ao.minFilter = THREE.LinearFilter;
      ao.magFilter = THREE.LinearFilter;
    }
  }

  /** The bake can stand in for its lights: the image exists and no baked light changed. */
  lightsCurrent(lights: LightDef[]): boolean {
    const ref = this._ref;
    if (!ref || this._texState === "missing") return false;
    const baked = lights.filter(l => l.baked && canBakeLight(l));
    if (baked.length !== Object.keys(ref.lights).length) return false;
    return baked.every(l => ref.lights[l.id] === lightHash(l));
  }

  /**
   * Make every mesh in `meshes` (all bakeable surfaces in the scene) carry the
   * lightmap if it has a place in it. Idempotent; cheap for meshes already done.
   * Restores meshes that dropped out of `meshes` or lost their place.
   */
  apply(meshes: THREE.Mesh[]): void {
    const ref = this._ref, tex = this._tex;
    if (!ref || !tex) { this.removeAll(); return; }
    const now = new Set<THREE.Mesh>();
    let stale = 0;
    const geomUse = new Map<THREE.BufferGeometry, number>();
    for (const m of meshes) geomUse.set(m.geometry, (geomUse.get(m.geometry) ?? 0) + 1);

    for (const mesh of meshes) {
      let st = lmState(mesh)._lightmap;
      if (!st || st.ref !== ref) {
        if (st?.ok) this._restore(mesh);
        st = this._place(mesh, ref, geomUse);
        lmState(mesh)._lightmap = st;
      }
      if (!st.ok) { stale++; continue; }
      now.add(mesh);
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (mats.every(m => (m as THREE.MeshStandardMaterial).lightMap === tex)) continue;
      st.orig = mesh.material;
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map(m => this._lightmapped(m, ref, tex))
        : this._lightmapped(mesh.material, ref, tex);
    }
    for (const m of this._applied) if (!now.has(m)) this._restore(m);
    this._applied = now;
    this._stale = stale;
    this._pruneClones();
  }

  /** Put every mesh back to its own material (bake cleared or out of date). */
  removeAll(): void {
    for (const m of this._applied) this._restore(m);
    this._applied.clear();
    this._stale = 0;
    this._pruneClones();
  }

  dispose(): void {
    this.setRef(undefined, null);
    this._white.dispose();
  }

  /** Work out the mesh's place and give it uv1 (once per mesh per bake). */
  private _place(mesh: THREE.Mesh, ref: BakedLighting, geomUse: Map<THREE.BufferGeometry, number>): MeshLightmapState {
    const tri = worldTriangles(mesh);
    const chart = meshChart(mesh);
    const mp = meshPatches(tri, chart);
    const rect = ref.meshes[mp.fingerprint];
    if (!rect) return { ref, ok: false };
    const { w, h, local } = unwrapMesh(tri, mp, ref.texelsPerMeter, chart);
    if (w !== rect[2] || h !== rect[3]) return { ref, ok: false };

    // Patches don't share corners, so an indexed geometry gets its own unshared copy.
    let geo = mesh.geometry;
    if (geo.getIndex()) {
      const flat = geo.toNonIndexed();
      if ((geomUse.get(geo) ?? 0) <= 1) geo.dispose();
      mesh.geometry = geo = flat;
    }
    const uv1 = new Float32Array(local.length);
    for (let i = 0; i < local.length; i += 2) {
      uv1[i]     = (local[i]!     + rect[0]) / ref.width;
      uv1[i + 1] = (local[i + 1]! + rect[1]) / ref.height;
    }
    geo.setAttribute("uv1", new THREE.BufferAttribute(uv1, 2));
    return { ref, ok: true };
  }

  private _restore(mesh: THREE.Mesh): void {
    const st = lmState(mesh)._lightmap;
    if (st?.orig) {
      const cur = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (cur.every(m => m.userData._lightmapCopy)) mesh.material = st.orig;
    }
    delete lmState(mesh)._lightmap;
  }

  /** One lightmapped copy per base material. Shader hooks (surface decals) and their
   *  uniforms carry over; the base is never changed. */
  private _lightmapped(base: THREE.Material, ref: BakedLighting, tex: THREE.Texture): THREE.Material {
    if (base.userData._lightmapCopy) return base;
    let c = this._clones.get(base);
    if (!c) {
      const ud = base.userData;
      base.userData = {};                    // clone() JSON-copies userData; decal uniforms hold textures
      c = base.clone();
      base.userData = ud;
      c.userData = { ...ud, _lightmapCopy: true, ...(ref.aoFile ? { _bakedAo: true } : {}) };
      c.onBeforeCompile = base.onBeforeCompile;
      c.customProgramCacheKey = base.customProgramCacheKey;
      if (ref.aoFile) {
        const baseHook = base.onBeforeCompile, baseKey = base.customProgramCacheKey, ao = this._ao;
        c.onBeforeCompile = (shader, renderer) => {
          baseHook.call(c, shader, renderer);
          if (!shader.fragmentShader.includes("#include <lights_fragment_maps>")) return;
          shader.uniforms.bakedAoMap = ao;
          shader.fragmentShader = "uniform sampler2D bakedAoMap;\n" + shader.fragmentShader
            .replace("#include <lights_fragment_maps>", "#include <lights_fragment_maps>\n" + AO_GLSL);
        };
        c.customProgramCacheKey = () => baseKey.call(c) + "|bakedAo";
      }
      const sm = c as THREE.MeshStandardMaterial;
      if ("lightMap" in sm) { sm.lightMap = tex; sm.lightMapIntensity = ref.scale; }
      this._clones.set(base, c);
    }
    return c;
  }

  private _pruneClones(): void {
    const used = new Set<THREE.Material>();
    for (const m of this._applied) for (const mat of Array.isArray(m.material) ? m.material : [m.material]) used.add(mat);
    for (const [base, c] of this._clones) {
      if (used.has(c)) continue;
      c.dispose();
      this._clones.delete(base);
    }
  }
}
