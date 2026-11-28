import * as THREE from "three";
import { effectiveGraphics, loadPlayerGraphics } from "@/core/FrameGovernor";
import type RAPIER from "@dimforge/rapier3d-compat";
import type { EventBus } from "@/core/EventBus";
import type { WorldState } from "@/world/WorldState";
import type { SceneManager } from "@/core/SceneManager";
import type { ZoneManager } from "@/world/ZoneManager";
import type { MoverSystem } from "@/world/MoverSystem";
import { CharacterController, effectiveCharacterScale } from "./CharacterController";
import { characterFor, playerSettingsWithCharacter } from "@/characters/characterRuntime";
import type { CharacterDef } from "@/types";
import { TriggerSystem } from "./TriggerSystem";
import { ControlSchemeManager } from "@/input/ControlSchemeManager";
import { effectiveBindings, loadPlayerControls } from "@/input/gameControls";
import { zeroActionState } from "@/input/actions";
import { isGameplayMode, type PreviewMode } from "@/types";

const DEFAULT_SETTINGS = {
  cameraMode:          "fps" as const,
  moveSpeed:           6,
  jumpHeight:          1.2,
  fov:                 75,
  thirdPersonDistance: 5.5,
  thirdPersonHeight:   2,
  thirdPersonPitch:    20,
  jumpAnimSpeed:       1,
  characterScale:      1,
};

export class PreviewController {
  private _controller:  CharacterController | null = null;
  private _triggers:    TriggerSystem | null = null;
  private _input:       ControlSchemeManager | null = null;
  private _updateFn:    ((dt: number) => void) | null = null;
  private _offScheme:   (() => void) | null = null;
  private _offPause:    Array<() => void> = [];
  private _onCanvasMouseDown: ((e: MouseEvent) => void) | null = null;

  // Phase 28 — occlusion-test mode: the editor camera renders (detached vantage)
  // while the character's camera runs unrendered as the "logic camera".
  private _mode:    PreviewMode | null = null;
  private _subMode: "player" | "camera" = "player";
  private _cullView = false;
  private _frustumHelper: THREE.CameraHelper | null = null;
  private _onOcclusionKeyDown: ((e: KeyboardEvent) => void) | null = null;

  constructor(
    private readonly _bus:   EventBus,
    private readonly _world: WorldState,
    private readonly _scene: SceneManager,
    private readonly _zones: ZoneManager,
    private readonly _movers: MoverSystem | null = null,
  ) {}

  get isActive(): boolean { return this._controller !== null; }
  get input(): ControlSchemeManager | null { return this._input; }
  get mode(): PreviewMode | null { return this._mode; }
  /** Live player body position (capsule CENTER), or null outside preview —
   *  the EnemyAI system's read channel (Phase 61). Returns a fresh Vector3. */
  get playerPosition(): THREE.Vector3 | null {
    return this._controller ? this._controller.body.position : null;
  }

  /** The player's Rapier collider, or null outside preview — the EnemyAI ground
   *  ray excludes it (the player is never "ground"; standing over an enemy must
   *  not let it snap up onto the bounced player). */
  get playerCollider(): RAPIER.Collider | null {
    return this._controller?.body.collider ?? null;
  }

  /** Live player motion for the player_falling condition (null outside preview). */
  get playerMotion(): { grounded: boolean; velY: number; fellMsAgo: number } | null {
    return this._controller
      ? {
          grounded: this._controller.body.isGrounded,
          velY: this._controller.verticalVelocity,
          fellMsAgo: this._controller.msSinceFalling,
        }
      : null;
  }
  get occlusionState(): { subMode: "player" | "camera"; cullView: boolean } {
    return { subMode: this._subMode, cullView: this._cullView };
  }

  enter(mode: PreviewMode, opts?: { resume?: boolean; character?: CharacterDef; atSpawn?: boolean }): void {
    if (this._controller) return;

    // Occlusion mode needs the editor orbit camera as its vantage — the runtime
    // shell's SceneManager has none, so degrade to a normal game session there.
    if (mode === "occlusion" && !this._scene.editorCamera) {
      console.warn("[PreviewController] occlusion mode needs an editor camera — falling back to game");
      mode = "game";
    }

    const settings = this._world.world?.playerSettings ?? DEFAULT_SETTINGS;

    let spawnPos: THREE.Vector3;
    let facingDeg = 0;
    // atSpawn: TRY IT (character editor) starts at the level spawn, not the camera focus
    // (which, after the editor puts the camera back, can be over empty air).
    if ((isGameplayMode(mode) || opts?.atSpawn) && this._world.world?.defaultSpawn) {
      const s = this._world.world.defaultSpawn;
      // s.position is at foot/floor level; body origin is at capsule center (scaled)
      const capsuleBottom = (0.6 + 0.3) * effectiveCharacterScale(settings); // (halfHeight + radius) * per-mode scale
      spawnPos = new THREE.Vector3(s.position.x, s.position.y + capsuleBottom, s.position.z);
      facingDeg = s.facingDeg;
    } else if (this._scene.editorCamera) {
      const f = this._scene.editorCamera.focus;
      spawnPos = new THREE.Vector3(f.x, f.y + 1.5, f.z);
    } else {
      // Game-mode SceneManager has no editor camera; a scene without a
      // defaultSpawn lands here — spawn at origin rather than crash.
      console.warn("[PreviewController] no defaultSpawn in scene — spawning at origin");
      spawnPos = new THREE.Vector3(0, 1.5, 0);
    }

    // Phase 91: frame cap + automatic quality while playing (the editor is never governed).
    const graphics = () => effectiveGraphics(this._world.gameGraphics, loadPlayerGraphics(this._world.gameId));
    this._scene.frames.setPlaying(true, graphics());
    this._offPause.push(this._bus.on("graphics:changed", () => this._scene.frames.setSettings(graphics())));

    const input = new ControlSchemeManager(this._scene.renderer.domElement, this._bus, effectiveBindings(this._world.gameInput, loadPlayerControls(this._world.gameId)));
    input.init();

    // Phase 86: the player's character, if the game has one picked (else the older settings).
    // TRY IT (character editor) passes its unsaved draft. Its own sounds and FEEL lie over
    // the player settings.
    const character = opts?.character ?? characterFor(settings as Parameters<typeof characterFor>[0], this._world.gameCharacters);
    const controller = new CharacterController(character ? playerSettingsWithCharacter(settings, character) : settings, this._scene.scene, this._bus, input, this._movers,
      (ladderId) => {
        for (const zone of this._world.zones.values()) {
          const l = zone.ladders?.find(l => l.id === ladderId);
          if (l) return l;
        }
        return null;
      },
      character);
    controller.init(spawnPos, facingDeg);

    const triggers = new TriggerSystem(this._zones.doorSensorMap, this._bus);
    triggers.setCharacterCollider(controller.body.collider);
    triggers.setVolumeSensors(this._zones.volumeSensorMap);
    triggers.setLadderSensors(this._zones.ladderSensorMap);

    this._mode = mode;
    if (mode === "occlusion") {
      // Don't hand the character camera to the renderer — with _previewCamera
      // null, SceneManager keeps rendering the editor camera (the vantage) and
      // keeps running its orbit update. The character camera still updates every
      // frame (incl. spring-arm pull-in) as the unrendered logic camera.
      this._subMode  = "player";
      this._cullView = false;
      if (this._scene.editorCamera) this._scene.editorCamera.enabled = false;   // player sub-mode first
      const helper = new THREE.CameraHelper(controller.camera);
      helper.frustumCulled = false;   // its bounds live in camera-local space — never let it pop
      this._scene.scene.add(helper);
      this._frustumHelper = helper;
    } else {
      this._scene.setPreviewCamera(controller.camera);
    }

    const updateFn = (dt: number) => {
      // Clamp like physicsWorld.step (0.05): a backgrounded tab's first
      // resumed frame hands rAF a multi-second dt — raw, the controller's
      // gravity integration spikes velY (phantom "falls" that trip
      // player_falling, teleports through geometry on bad days).
      dt = Math.min(dt, 0.05);
      input.update(dt);        // merge device input BEFORE the controller reads it
      // Camera sub-mode: the character holds still while WASD/mouse drive the
      // editor vantage (KeyboardMouseSource listens on document regardless of
      // pointer lock, so without this WASD would move both at once).
      if (this._mode === "occlusion" && this._subMode === "camera") zeroActionState(input.state);
      controller.update(dt);
      if (this._frustumHelper) {
        // Nothing else refreshes the unrendered logic camera's matrixWorld.
        controller.camera.updateMatrixWorld();
        this._frustumHelper.update();
      }
      triggers.update();
    };
    this._scene.onUpdate(updateFn);
    this._updateFn   = updateFn;
    this._controller = controller;
    this._triggers   = triggers;
    this._input      = input;
    // Phase 89: a player changed their own controls in the pause menu: play on with them.
    this._offPause.push(this._bus.on("input:player-controls", () =>
      input.setBindings(effectiveBindings(this._world.gameInput, loadPlayerControls(this._world.gameId)))));

    // Pointer lock is a kbm concern — touch has no pointer to lock (the call
    // throws on most mobile browsers) and gamepad doesn't need one.
    const canvas = this._scene.renderer.domElement;
    if (input.activeScheme === "kbm" && this._wantsLock()) this._lockPointer();
    // Live scheme switches: leaving kbm releases the lock; re-entering kbm
    // can't re-lock from a key press alone (needs a gesture), so the next
    // canvas mousedown re-acquires it.
    this._offScheme = this._bus.on("input:scheme-changed", ({ scheme }) => {
      if (scheme !== "kbm" && document.pointerLockElement) document.exitPointerLock?.();
    });
    // Pause menu needs a free cursor to click Resume/Exit. Re-lock on close is
    // best-effort (works when closed by a click/keypress = user activation);
    // if it fails, the existing canvas-mousedown handler re-acquires.
    this._offPause.push(
      this._bus.on("pause:show", () => {
        if (document.pointerLockElement) document.exitPointerLock?.();
      }),
      this._bus.on("pause:closed", () => {
        if (input.activeScheme === "kbm" && this._wantsLock()) this._lockPointer();
      }),
    );
    this._onCanvasMouseDown = () => {
      if (input.activeScheme === "kbm" && !document.pointerLockElement && this._wantsLock()) this._lockPointer();
    };
    canvas.addEventListener("mousedown", this._onCanvasMouseDown);

    if (mode === "occlusion") {
      // Capture phase so nothing swallows Tab; added/removed with enter/exit.
      this._onOcclusionKeyDown = (e: KeyboardEvent) => {
        if (e.code === "Tab") {
          e.preventDefault();   // block browser focus navigation
          this._setSubMode(this._subMode === "player" ? "camera" : "player");
        } else if (e.code === "KeyC") {
          const tag = (e.target as HTMLElement).tagName;
          if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") this.setCullView(!this._cullView);
        }
      };
      window.addEventListener("keydown", this._onOcclusionKeyDown, true);
    }

    this._bus.emit("preview:start", { mode, resume: opts?.resume ?? false });
  }

  /** Occlusion camera sub-mode never wants the pointer locked — the mouse orbits the vantage. */
  private _wantsLock(): boolean {
    return this._mode !== "occlusion" || this._subMode === "player";
  }

  /** Best-effort lock (v4.79.83). Chrome returns a promise that REJECTS when the
   *  lock is refused (unfocused window, no user activation — e.g. a scene
   *  transition while alt-tabbed); uncaught, that surfaces as a WrongDocumentError
   *  exception. The canvas-mousedown handler re-acquires. Older Safari returns
   *  undefined, iOS lacks the method entirely. */
  private _lockPointer(): void {
    this._scene.renderer.domElement.requestPointerLock?.()?.catch(() => {});
  }

  private _setSubMode(m: "player" | "camera"): void {
    if (this._subMode === m || this._mode !== "occlusion") return;
    this._subMode = m;
    const editorCamera = this._scene.editorCamera;
    if (m === "player") {
      if (editorCamera) editorCamera.enabled = false;
      // Synchronous inside the Tab keydown = valid user activation for the lock.
      if (this._input?.activeScheme === "kbm") this._lockPointer();
    } else {
      if (document.pointerLockElement) document.exitPointerLock?.();
      if (editorCamera) editorCamera.enabled = true;
    }
    this._bus.emit("occlusion:state", this.occlusionState);
  }

  /** Toggle the cull-as-player render pass (occlusion mode only; C key / test hook). */
  setCullView(on: boolean): void {
    if (this._mode !== "occlusion" || this._cullView === on || !this._controller) return;
    this._cullView = on;
    this._scene.setCullOverrideCamera(on ? this._controller.camera : null);
    this._bus.emit("occlusion:state", this.occlusionState);
  }

  exit(): void {
    if (!this._controller) return;

    document.exitPointerLock?.();
    this._scene.frames.setPlaying(false);

    if (this._updateFn) {
      this._scene.offUpdate(this._updateFn);
      this._updateFn = null;
    }

    this._scene.setCullOverrideCamera(null);
    if (this._frustumHelper) {
      this._scene.scene.remove(this._frustumHelper);
      this._frustumHelper.geometry.dispose();
      (this._frustumHelper.material as THREE.Material).dispose();
      this._frustumHelper = null;
    }
    if (this._onOcclusionKeyDown) {
      window.removeEventListener("keydown", this._onOcclusionKeyDown, true);
      this._onOcclusionKeyDown = null;
    }
    this._mode     = null;
    this._subMode  = "player";
    this._cullView = false;

    // Also restores editorCamera.enabled + aspect — needed by occlusion mode too,
    // even though it never set a preview camera.
    this._scene.setPreviewCamera(null);
    this._controller.dispose();
    this._input?.dispose();
    this._offScheme?.();
    this._offScheme = null;
    this._offPause.forEach(u => u());
    this._offPause = [];
    if (this._onCanvasMouseDown) {
      this._scene.renderer.domElement.removeEventListener("mousedown", this._onCanvasMouseDown);
      this._onCanvasMouseDown = null;
    }
    this._controller = null;
    this._triggers?.dispose();   // v4.79.76 — release the interact-pressed listener
    this._triggers   = null;
    this._input      = null;

    this._bus.emit("preview:stop", {});
  }
}
