import * as THREE from "three";

/**
 * Phase 91: steady frames while playing. Two jobs, both off while editing:
 *
 *  - **Frame-rate cap** (60 or 30): the render loop asks `due(now)` each screen refresh and
 *    only runs a frame once the cap's interval has passed, so a 120 Hz screen draws a steady
 *    60 (or 30) instead of a ragged 70 to 120.
 *  - **Automatic quality**: `frame(dtMs)` after each drawn frame. Every second it looks at
 *    that second's frames; "trouble" = 3+ frames late (over 1.7× the second's median), or a
 *    median well above the best seen while the rate is uneven (a steady rate, e.g. battery
 *    saver's 30 FPS cap, never counts). Two troubled seconds step DOWN a level; ten good
 *    seconds step UP, but not back to a level that troubled in the last 30 s. Levels render
 *    fewer pixels and smaller shadow maps; none recompiles a shader.
 */
export type GraphicsQuality = "auto" | "high" | "low";
export type FrameCap = 0 | 30 | 60;
export interface GraphicsSettings { quality?: GraphicsQuality; frameCap?: FrameCap }
/** game.json `graphics`: the game's defaults, and whether players may change them. */
export interface GameGraphics extends GraphicsSettings { playersCanChange?: boolean }

// ── a player's own choice (device-local, per game), like their controls ──────────
const PLAYER_KEY = "worldbuilder.playerGraphics.v1";
export function loadPlayerGraphics(gameId: string | null | undefined): GraphicsSettings {
  if (!gameId) return {};
  try { return (JSON.parse(localStorage.getItem(PLAYER_KEY) ?? "{}") as Record<string, GraphicsSettings>)[gameId] ?? {}; } catch { return {}; }
}
export function savePlayerGraphics(gameId: string | null | undefined, g: GraphicsSettings | null): void {
  if (!gameId) return;
  try {
    const all = JSON.parse(localStorage.getItem(PLAYER_KEY) ?? "{}") as Record<string, GraphicsSettings>;
    if (g) all[gameId] = g; else delete all[gameId];
    localStorage.setItem(PLAYER_KEY, JSON.stringify(all));
  } catch { /* storage blocked: the change lasts this session only */ }
}
/** What applies: the player's choice (when the game lets them), else the game's. */
export function effectiveGraphics(game: GameGraphics | null | undefined, player: GraphicsSettings): GraphicsSettings {
  const g = { quality: game?.quality, frameCap: game?.frameCap };
  return game?.playersCanChange === false ? g : { ...g, ...player };
}

export const QUALITY_LEVELS = [
  { dpr: 2,    shadow: 1 },
  { dpr: 1.5,  shadow: 1 },
  { dpr: 1.25, shadow: 0.5 },
  { dpr: 1,    shadow: 0.5 },
] as const;

const LATE = 1.7;            // × the second's median: a late frame
const LATE_FRAMES = 3;       // late frames in one second that make it a troubled second
const SLOW = 1.3;            // median over the best seen: too slow …
const UNEVEN = 0.2;          // … when frame times vary this much (coefficient of variation)
const DOWN_AFTER = 2;        // troubled seconds in a row → step down
const UP_AFTER = 10;         // good seconds in a row → step up
const RETRY_MS = 30_000;     // don't step back up into a level that troubled this recently

export class FrameGovernor {
  private _playing = false;
  private _settings: Required<GraphicsSettings> = { quality: "auto", frameCap: 0 };
  private _level = 0;
  /** Frames drawn so far (the FPS readouts count these: a capped loop skips screen refreshes). */
  drawn = 0;
  private _lastDrawn = -Infinity;
  private _window: number[] = [];
  private _windowStart = 0;
  private _best = Infinity;
  private _bad = 0;
  private _good = 0;
  private readonly _troubledAt = new Map<number, number>();
  private readonly _baseShadow = new WeakMap<THREE.LightShadow, number>();

  constructor(private readonly _renderer: THREE.WebGLRenderer, private readonly _scene: THREE.Scene, private readonly _onResize: () => void) {}

  get level(): number { return this._playing ? this._level : 0; }
  get settings(): Required<GraphicsSettings> { return this._settings; }
  get playing(): boolean { return this._playing; }
  /** The cap in force now (0 = none). */
  get cap(): number { return this._playing ? this._settings.frameCap : 0; }

  /** Start / stop governing (play sessions only); stopping restores full quality. */
  setPlaying(on: boolean, settings?: GraphicsSettings): void {
    this._playing = on;
    if (settings) this.setSettings(settings);
    this._resetMonitor();
    this._apply(on ? this._startLevel() : 0);
  }

  setSettings(s: GraphicsSettings): void {
    this._settings = { quality: s.quality ?? "auto", frameCap: s.frameCap ?? 0 };
    this._resetMonitor();
    if (this._playing) this._apply(this._startLevel());
  }

  /** Should the loop draw a frame at `now` (ms)? Always while editing or uncapped. */
  due(now: number): boolean {
    const cap = this._playing ? this._settings.frameCap : 0;
    if (!cap) return true;
    // A little early is fine (refresh timing jitters): due once 90% of the interval passed.
    const iv = 1000 / cap;
    if (now - this._lastDrawn < iv * 0.9) return false;
    // Step the schedule by whole intervals so a 144 Hz screen averages 60, not 48; resync after a hitch.
    this._lastDrawn = now - this._lastDrawn > iv * 2 ? now : this._lastDrawn + iv;
    return true;
  }

  /** After a drawn frame: `dtMs` since the previous drawn frame. */
  frame(dtMs: number, now: number): void {
    this.drawn++;
    if (!this._playing || this._settings.quality !== "auto" || dtMs > 1000) return;
    if (!this._windowStart) this._windowStart = now;
    this._window.push(dtMs);
    if (now - this._windowStart < 1000) return;
    const w = this._window.sort((a, b) => a - b);
    const med = w[Math.floor(w.length / 2)]!;
    const mean = w.reduce((a, b) => a + b, 0) / w.length;
    const cv = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / w.length) / mean;
    const late = w.filter(x => x > med * LATE).length;
    this._best = Math.min(this._best, med);
    const trouble = late >= LATE_FRAMES || (med > this._best * SLOW && cv > UNEVEN);
    this._window = [];
    this._windowStart = now;
    if (trouble) {
      this._good = 0;
      this._troubledAt.set(this._level, now);
      if (++this._bad >= DOWN_AFTER && this._level < QUALITY_LEVELS.length - 1) { this._apply(this._level + 1); this._bad = 0; }
    } else {
      this._bad = 0;
      if (++this._good >= UP_AFTER && this._level > 0) {
        const t = this._troubledAt.get(this._level - 1);
        if (t === undefined || now - t > RETRY_MS) this._apply(this._level - 1);
        this._good = 0;
      }
    }
  }

  private _startLevel(): number {
    return this._settings.quality === "low" ? QUALITY_LEVELS.length - 1 : this._settings.quality === "high" ? 0 : this._level;
  }

  private _resetMonitor(): void {
    this._window = []; this._windowStart = 0; this._bad = 0; this._good = 0; this._best = Infinity; this._lastDrawn = -Infinity;
  }

  /** Pixel density and shadow-map sizes for a level. */
  private _apply(level: number): void {
    this._level = level;
    const L = QUALITY_LEVELS[level]!;
    // globalThis, not window: types.ts imports this file, so the Deno backend type-checks it too.
    const dpr = Math.min((globalThis as { devicePixelRatio?: number }).devicePixelRatio ?? 1, L.dpr);
    if (this._renderer.getPixelRatio() !== dpr) { this._renderer.setPixelRatio(dpr); this._onResize(); }
    this._scene.traverse(o => {
      const light = o as THREE.Light;
      if (!light.isLight || !light.castShadow || !light.shadow) return;
      const sh = light.shadow;
      if (!this._baseShadow.has(sh)) this._baseShadow.set(sh, sh.mapSize.x);
      const size = Math.max(256, Math.round(this._baseShadow.get(sh)! * L.shadow));
      if (sh.mapSize.x === size) return;
      sh.mapSize.set(size, size);
      sh.map?.dispose(); sh.map = null;   // re-made at the new size on the next render
    });
  }
}
