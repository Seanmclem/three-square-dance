import { useMemo, useCallback, useEffect, useRef, useState } from "react";
import { Vector3 } from "three";
import { interactDisplay } from "@/input/bindings";
import { effectiveBindings, loadPlayerControls } from "@/input/gameControls";
import { EventBus } from "@/core/EventBus";
import { SceneManager } from "@/core/SceneManager";
import { assetManager } from "@/core/AssetManager";
import { physicsWorld } from "@/physics/PhysicsWorld";
import { WorldState } from "@/world/WorldState";
import { ZoneManager } from "@/world/ZoneManager";
import { MoverSystem } from "@/world/MoverSystem";
import { armTransformWatchdog } from "@/world/transformWatchdog";
import { ObjectPlacer } from "@/preview/ObjectPlacer";
import { InstancedObjectPool } from "@/world/InstancedObjectPool";
import { PreviewController } from "@/preview/PreviewController";
import { EnemyAI } from "@/preview/EnemyAI";
import { AudioSystem } from "@/audio/AudioSystem";
import { ScriptEngine, setPlayerMotionProvider, setLivePositionProvider } from "@/scripting/ScriptEngine";
import { gameState } from "@/scripting/GameState";
import { PreviewHUD } from "@/ui/PreviewHUD";
import { DialogueOverlay, type DialogueOverlayProps } from "@/ui/DialogueOverlay";
import { PauseMenu } from "@/ui/PauseMenu";
import { BagOverlay } from "@/ui/BagOverlay";
import { GameGuiOverlay } from "@/ui/GameGuiOverlay";
import { TouchControlsOverlay } from "@/ui/TouchControlsOverlay";
import { FpsCounter } from "@/ui/FpsCounter";
import { FadeOverlay, type FadeRequest } from "@/preview/FadeOverlay";
import { FlashOverlay, type FlashRequest } from "@/preview/FlashOverlay";
import { detectDesktop, isDesktopDev } from "@/shared/desktopApi";
import { startPerfReporter } from "@/dev/perfReporter";
import { loadManifest, type LoadedManifest } from "./manifest";
import { SceneRouter } from "./SceneRouter";
import { ScenePreloader } from "./ScenePreloader";
import { writeRuntimeSave, loadRuntimeSave, clearRuntimeSave, type RuntimeSave } from "./saveGame";
import { MainMenu } from "./ui/MainMenu";
import { LoadingScreen } from "./ui/LoadingScreen";
import { ErrorScreen } from "./ui/ErrorScreen";

type ShellState = "boot" | "menu" | "loading" | "playing" | "error";
type Scheme = "kbm" | "gamepad" | "touch";

/**
 * The runtime shell's composition root — the "small App.tsx". Constructs the
 * same engine classes as the editor (minus every tool), boots from a manifest
 * URL (?manifest=), and hosts the DOM menu + the preview overlay set.
 * Script lifecycle across scene loads is owned by SceneRouter, not here.
 */
export default function RuntimeApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const busRef     = useRef<EventBus>(new EventBus());
  const previewRef = useRef<PreviewController | null>(null);
  const routerRef  = useRef<SceneRouter | null>(null);
  const preloaderRef = useRef<ScenePreloader | null>(null);
  const sceneRef   = useRef<SceneManager | null>(null);
  const dialogueOpenRef = useRef(false);
  const pauseOpenRef    = useRef(false);
  const bagOpenRef      = useRef(false);
  const worldRef        = useRef<WorldState | null>(null);
  const manifestRef     = useRef<LoadedManifest | null>(null);
  const doSaveRef       = useRef<(() => void) | null>(null);

  const [shell, setShell]           = useState<ShellState>("boot");
  const [error, setError]           = useState<string>("");
  const [manifest, setManifest]     = useState<LoadedManifest | null>(null);
  const [previewScheme, setPreviewScheme] = useState<Scheme>("kbm");
  // v4.79.78 — effective interact display for the active device (HUD pill +
  // {interact} label token); re-resolved on scheme change / scene load.
  const interactName = useMemo(
    () => interactDisplay(previewScheme, effectiveBindings(worldRef.current?.gameInput, loadPlayerControls(worldRef.current?.gameId))),
    [previewScheme, shell]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [dialogueState, setDialogueState] = useState<DialogueOverlayProps["dialogue"]>(null);
  const [fadeState, setFadeState]   = useState<FadeRequest | null>(null);
  const [flashState, setFlashState] = useState<FlashRequest | null>(null);
  const [pauseOpen, setPauseOpen]   = useState(false);
  const [bagOpen, setBagOpen]       = useState(false);
  const [zoneName, setZoneName]     = useState<string | undefined>(undefined);
  const [hasSave, setHasSave]       = useState(false);

  const getRenderInfo = useCallback(() => {
    const r = sceneRef.current?.renderer;
    return r ? { calls: r.info.render.calls, triangles: r.info.render.triangles } : null;
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bus = busRef.current;

    const scene = new SceneManager(canvas, bus, { mode: "game" });
    sceneRef.current = scene;
    assetManager.init(scene.renderer);

    const world        = new WorldState(bus);
    worldRef.current   = world;
    // Runtime-only draw-call collapse: repeated static kit objects render as
    // InstancedMesh pools (the editor shell never constructs one).
    const instancing   = new InstancedObjectPool(scene.scene, bus, world);
    const objectPlacer = new ObjectPlacer(bus, { instancing });
    objectPlacer.setCharacterLookup(id => world.gameCharacters?.find(c => c.id === id) ?? null);   // Phase 86
    const movers       = new MoverSystem(bus);
    const zones        = new ZoneManager(scene.scene, world, bus, objectPlacer, movers);
    const preview      = new PreviewController(bus, world, scene, zones, movers);
    previewRef.current = preview;
    const audio        = new AudioSystem(bus, world, scene);
    const scriptEngine = new ScriptEngine(bus, world);
    gameState.attach(bus);
    zones.init();

    // Movers BEFORE the physics step (same ordering as App.tsx — Phase 31)
    scene.onUpdate(dt => movers.update(dt));
    // Enemy AI between movers and the step (Phase 61)
    const enemyAI = new EnemyAI(world, bus, movers, objectPlacer, preview, scriptEngine);
    enemyAI.init();
    setPlayerMotionProvider(() => preview.playerMotion);   // player_falling condition
    setLivePositionProvider(id => objectPlacer.getLivePosition(id));   // launch_player "away" frame
    scene.onUpdate(dt => enemyAI.update(dt));
    scene.onUpdate(dt => physicsWorld.step(dt));
    scene.onUpdate(dt => objectPlacer.update(dt));
    scene.onUpdate(dt => zones.updateVolumeVisuals(dt));
    scene.onUpdate(dt => zones.updateLights(dt));
    // Shadow budget (Phase 90 A): before render, so no frame goes over the GPU limit.
    zones.setShadowTextureLimit(scene.renderer.capabilities.maxTextures);
    const shadowFocus = new Vector3();
    scene.onUpdate(dt => zones.updateShadowSlots(dt, scene.viewFocus(shadowFocus)));
    scene.onUpdate(dt => audio.update(dt));

    // Runtime game save: pose is captured through the existing
    // character:save-position mechanism (foot-level, round-trips through
    // character:teleport). Written every 30s while playing, on exits, and on
    // each scene entry (so the saved sceneId is never stale).
    const POSE_KEY = "__runtime_pose";
    const doSave = () => {
      const m = manifestRef.current;
      const sceneId = routerRef.current?.currentSceneId;
      if (!m || !sceneId) return;
      if (previewRef.current?.isActive) bus.emit("character:save-position", { key: POSE_KEY });
      const pose = gameState.get(POSE_KEY) as RuntimeSave["pose"] | null;
      writeRuntimeSave(m.manifest.id, {
        sceneId,
        state: gameState.snapshot(),
        firedOneShots: scriptEngine.getFiredOneShots(),
        pose: pose ?? undefined,
      });
      setHasSave(true);
    };
    doSaveRef.current = doSave;
    let gameAutosaveTimer: ReturnType<typeof setInterval> | null = null;

    // Menu backdrop: unload the world on exit-to-menu. Nothing drives the
    // default camera in game mode, so a still-loaded level would render from
    // the origin — inside walls/volume fills. Unloading gives the same clean
    // sky as first boot; Start/Continue re-fetch and rebuild via the router.
    const unloadToMenu = () => {
      scriptEngine.deactivate(); // stop timers etc. — router re-activates on the next go()
      for (const id of [...world.zones.keys()]) zones.unloadZone(id);
    };

    const unsub = [
      // Script re-index/activation on scene entry is owned by SceneRouter —
      // this handler is UI state + save cadence only (unlike App.tsx's).
      bus.on("preview:start", () => {
        setZoneName(world.activeZoneId ? world.zones.get(world.activeZoneId)?.name : undefined);
        if (gameAutosaveTimer) clearInterval(gameAutosaveTimer);
        gameAutosaveTimer = setInterval(doSave, 30_000);
        doSave();
      }),
      bus.on("preview:stop", () => {
        pauseOpenRef.current = false;
        setPauseOpen(false);
        bagOpenRef.current = false;
        setBagOpen(false);
        dialogueOpenRef.current = false;
        setDialogueState(null);
        if (gameAutosaveTimer) { clearInterval(gameAutosaveTimer); gameAutosaveTimer = null; }
        // During a router transition preview:stop is part of teardown — stay
        // in "loading" rather than flashing the menu (and don't save mid-swap:
        // currentSceneId still points at the scene being torn down).
        if (!routerRef.current?.transitioning) {
          doSave();
          unloadToMenu();
          setShell("menu");
          // A held fade must not black out the menu (router transitions manage
          // their own fade-out on arrival, so only clear on a true exit).
          setFadeState(null);
        }
      }),
      bus.on("input:scheme-changed", ({ scheme }) => setPreviewScheme(scheme)),
      // Gamepad Start / kbm Enter / touch ⚙ → close dialogue, else toggle pause.
      bus.on("action:cancel", () => {
        if (dialogueOpenRef.current) {
          dialogueOpenRef.current = false;
          setDialogueState(null);
          bus.emit("dialogue:closed", {});
        } else if (bagOpenRef.current) {
          bagOpenRef.current = false;
          setBagOpen(false);
          bus.emit("bag:closed", {});
        } else if (pauseOpenRef.current) {
          pauseOpenRef.current = false;
          setPauseOpen(false);
          bus.emit("pause:closed", {});
        } else if (previewRef.current?.isActive) {
          pauseOpenRef.current = true;
          setPauseOpen(true);
          bus.emit("pause:show", {});
        }
      }),
      bus.on("dialogue:show", payload => { dialogueOpenRef.current = true; setDialogueState(payload); }),
      // Bag toggle (I/Tab, gamepad Y, touch 🎒) — ignored behind dialogue/pause.
      bus.on("bag:toggle", () => {
        if (dialogueOpenRef.current || pauseOpenRef.current) return;
        if (!previewRef.current?.isActive) return;
        const open = !bagOpenRef.current;
        bagOpenRef.current = open;
        setBagOpen(open);
        bus.emit(open ? "bag:show" : "bag:closed", {});
      }),
      bus.on("overlay:flash", payload => setFlashState(payload)),
      bus.on("overlay:fade-in",  payload => setFadeState({ ...payload, direction: "in" })),
      // Fade-out reuses the held fade's color; ignore a fade-out with nothing up.
      bus.on("overlay:fade-out", ({ duration }) =>
        setFadeState(prev => prev ? { color: prev.color, duration, direction: "out" } : null)),
    ];

    // Esc = direct exit to menu (kbm), mirroring the editor's preview exit.
    // Save first — while active, doSave captures a fresh pose.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape" && previewRef.current?.isActive) {
        doSave();
        previewRef.current.exit();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    // Dev tooling: immediate under vite dev; under the dev shell (production
    // dist, DEV false) it installs after detectDesktop resolves in the IIFE
    // below. Packaged builds / static hosts (dev:false or no api) never install.
    let devGlobalsInstalled = false;
    const installDevGlobals = () => {
      devGlobalsInstalled = true;
      const g = window as unknown as Record<string, unknown>;
      // Classic globals so TESTING.md recipes work in the runtime tab too.
      g.__scene = scene.scene; g.__camera = scene.camera; g.__renderer = scene.renderer; g.__frames = scene.frames;
      g.__world = world; g.__zones = zones; g.__bus = bus;
      g.__scriptEngine = scriptEngine; g.__preview = preview; g.__gameState = gameState;
      g.__movers = movers;
      g.__instancing = instancing;
      g.__runtime = { bus, world, zones, preview, scriptEngine, gameState, physicsWorld, router: null, manifest: null };
      g.__enemyAI = enemyAI;   // Phase 61 harness parity with the editor shell
      g.__objectPlacer = objectPlacer;
      armTransformWatchdog();   // Phase 62: warn when two systems co-drive one entity's transform
      // Dynamic import: testHelpers statically imports @/editor/bakeShapes —
      // a lazy DEV-only chunk keeps editor code out of the runtime graph.
      void import("@/dev/testHelpers").then(({ installTestHelpers }) =>
        installTestHelpers({ bus, world, scriptEngine, preview, gameState }));
    };
    if (import.meta.env.DEV) installDevGlobals();

    // active flag: StrictMode's first-mount IIFE bails after its first await
    // instead of racing the second mount on shared singletons (App.tsx pattern).
    let active = true;
    void (async () => {
      const param = new URLSearchParams(window.location.search).get("manifest");
      let loaded: LoadedManifest | null = null;
      if (param) {
        try {
          loaded = await loadManifest(param);
        } catch (err) {
          if (!active) return;
          setError(err instanceof Error ? err.message : String(err));
          setShell("error");
          // fall through to engine init so the sky backdrop still renders
        }
        if (!active) return;
        if (loaded) {
          assetManager.setBaseUrl(loaded.assetsBaseUrl.href);
          const gameUrl = loaded.url.href;   // baked lighting images resolve beside the scenes
          zones.gameBaseUrl = () => gameUrl;
        }
      }

      // Base URL must be set before any manifest fetch. verifyFiles:false —
      // cross-origin HEAD checks 405 on some hosts and would hide every asset.
      const materialsReady = assetManager.initMaterials({ verifyFiles: false })
        .catch(err => console.error("initMaterials failed:", err));
      const assetsReady   = assetManager.initAssets({ verifyFiles: false }).catch(err => console.error("initAssets failed:", err));
      const decalsReady   = assetManager.initDecals({ verifyFiles: false }).catch(err => console.error("initDecals failed:", err));
      const audioReady    = assetManager.initAudio({ verifyFiles: false }).catch(err => console.error("initAudio failed:", err));
      const graphicsReady = assetManager.initGraphics({ verifyFiles: false }).catch(err => console.error("initGraphics failed:", err));
      // Awaited below so the skybox registry is populated before the scene's world:sky
      // fires (SceneManager._applySkybox needs the SkyboxDef to load its image).
      const skyboxesReady = assetManager.initSkyboxes({ verifyFiles: false })
        .catch(err => console.error("initSkyboxes failed:", err));

      await Promise.all([physicsWorld.init(), materialsReady, skyboxesReady, detectDesktop()]);
      if (!active) return;
      if (!devGlobalsInstalled && isDesktopDev()) installDevGlobals(); // dev shell serves prod dist
      // The play window's frame timing, logged beside the editor's (page "/runtime.html"):
      // dev shell only (published games and packaged builds don't report).
      if (isDesktopDev()) startPerfReporter();

      if (loaded) {
        // Boot doesn't wait on the model/decal/audio/graphics registries, but the
        // preloader can't map ids to files without them.
        const preloader = new ScenePreloader({
          assets: assetManager, manifest: loaded,
          ready: Promise.all([materialsReady, skyboxesReady, assetsReady, decalsReady, audioReady, graphicsReady]),
        });
        preloaderRef.current = preloader;
        const router = new SceneRouter({
          bus, world, zones, preview, scriptEngine, manifest: loaded, preloader,
          onLoading: () => setShell("loading"),
          onPlaying: () => setShell("playing"),
          onError:   msg => { setError(msg); setShell("error"); },
        });
        routerRef.current = router;
        manifestRef.current = loaded;
        setManifest(loaded);
        setHasSave(loadRuntimeSave(loaded.manifest.id) !== null);
        document.title = loaded.manifest.name;
        if (devGlobalsInstalled) {
          const rt = (window as unknown as Record<string, unknown>).__runtime as Record<string, unknown>;
          rt.router = router; rt.manifest = loaded; rt.preloader = preloader;
        }
        setShell("menu");
        // While the player reads the menu: fully load the scene the likelier
        // button opens (Continue when a save exists, else Start), and just
        // download the other one.
        const entry = loaded.manifest.entryScene;
        const saved = loadRuntimeSave(loaded.manifest.id)?.sceneId;
        const likely = saved && saved in loaded.manifest.scenes ? saved : entry;
        void preloader.warm(likely).then(() => { if (likely !== entry) return preloader.prefetch(entry); });
      } else if (!param) {
        setShell("menu"); // no manifest param — menu shows the URL input
      }
    })();

    return () => {
      active = false;
      if (gameAutosaveTimer) clearInterval(gameAutosaveTimer);
      unsub.forEach(u => u());
      window.removeEventListener("keydown", onKeyDown);
      routerRef.current?.dispose();
      routerRef.current = null;
      preloaderRef.current?.dispose();
      preloaderRef.current = null;
      doSaveRef.current = null;
      preview.exit();
      audio.dispose();
      instancing.dispose();
      scene.dispose();
    };
  }, []);

  const handleStart = () => {
    const router = routerRef.current;
    const m = manifest;
    if (!router || !m) return;
    clearRuntimeSave(m.manifest.id);
    setHasSave(false);
    gameState.reset();
    void router.go(m.manifest.entryScene, { newGame: true });
  };

  const handleContinue = () => {
    const router = routerRef.current;
    const m = manifest;
    if (!router || !m) return;
    const save = loadRuntimeSave(m.manifest.id);
    if (!save) { handleStart(); return; }
    gameState.restore(save.state); // values persist through go() (no reset on resume)
    void router.go(save.sceneId, {
      resume: true,
      restore: { firedOneShots: save.firedOneShots, pose: save.pose },
    });
  };

  const input = previewRef.current?.input ?? null;

  return (
    <div style={{ width: "100vw", height: "100vh", background: "#0a0e16", position: "relative", overflow: "hidden" }}>
      <canvas ref={canvasRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} />

      {shell === "menu" && (
        <MainMenu
          manifest={manifest?.manifest ?? null}
          hasSave={hasSave}
          onStart={handleStart}
          onContinue={handleContinue}
        />
      )}
      {shell === "loading" && <LoadingScreen />}
      {shell === "error" && (
        <ErrorScreen
          message={error}
          onDismiss={() => { window.location.href = window.location.pathname; }}
        />
      )}

      {shell === "playing" && (
        <PreviewHUD bus={busRef.current} activeZoneName={zoneName} scheme={previewScheme} interactName={interactName} />
      )}

      {shell === "playing" && worldRef.current && (
        <GameGuiOverlay bus={busRef.current} world={worldRef.current} interactName={interactName} />
      )}

      {shell === "playing" && previewScheme === "touch" && input && (
        <TouchControlsOverlay
          shared={input.touch.shared}
          joystickRadius={input.bindings.touch.joystickRadius}
          layout={input.bindings.touch.layout}
          spots={input.bindings.touch.spots}
          buttons={input.bindings.buttons}
        />
      )}

      {shell === "playing" && pauseOpen && (
        <PauseMenu
          bus={busRef.current}
          game={worldRef.current?.gameInput}
          gameId={worldRef.current?.gameId}
          graphics={worldRef.current?.gameGraphics}
          onResume={() => {
            pauseOpenRef.current = false;
            setPauseOpen(false);
            busRef.current.emit("pause:closed", {});
          }}
          onExit={() => {
            pauseOpenRef.current = false;
            setPauseOpen(false);
            busRef.current.emit("pause:closed", {});
            doSaveRef.current?.();      // fresh pose while still active
            previewRef.current?.exit(); // preview:stop handler routes to menu
          }}
        />
      )}

      {shell === "playing" && bagOpen && worldRef.current && (
        <BagOverlay
          bus={busRef.current}
          world={worldRef.current}
          onClose={() => {
            bagOpenRef.current = false;
            setBagOpen(false);
            busRef.current.emit("bag:closed", {});
          }}
        />
      )}

      {(import.meta.env.DEV || isDesktopDev()) && shell === "playing" && <FpsCounter getInfo={getRenderInfo} />}

      <DialogueOverlay
        dialogue={dialogueState}
        bus={busRef.current}
        onClose={() => {
          dialogueOpenRef.current = false;
          setDialogueState(null);
          busRef.current.emit("dialogue:closed", {});
        }}
      />
      <FadeOverlay fade={fadeState} onComplete={() => setFadeState(null)} />
      <FlashOverlay flash={flashState} onComplete={() => setFlashState(null)} />
    </div>
  );
}
