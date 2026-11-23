# Overlay system – agent notes

Everything drawn on top of the map image (stations, routes, whiteboard, weather, …) is an
**overlay**. Overlays are plain TS classes, not Vue components.

## Pieces

| File | Role |
|---|---|
| `BaseOverlay.ts` | `Overlay` interface + `BaseOverlay` abstract class. Extend this. |
| `OverlayManager.ts` | Holds the overlay list, runs draw passes, does hotspot hit-testing and pointer-event dispatch. |
| `Canvas.ts` | `{context, offset, scale}` – the draw target handed to `onDraw`. |
| `Hotspot.ts` | Interactive point (`pos` in world px, optional `size`, `target` payload). |
| `components/interactive-map.vue` | Creates the manager and registers all overlays (**registration order = z-order**, later is on top). |
| `components/canvas-map.vue` | Owns two stacked `<canvas>`es: `#map` (map image) and `#overlay`. Emits `draw(ctx, offset, scale)` → `OverlayManager.draw`. |

## Coordinate systems

- **World space**: map pixels, `0..global.map.pixels` (square). All overlay state, hotspots and
  pointer-derived positions are stored in world space.
- **Screen space**: overlay-canvas pixels. `screen = (world - offset) * scale`.
- Helpers in `BaseOverlay`: `toCnv(world)`, `fromCnv(screen)`, and
  `drawWorldInScreenSpace(cb)`, which applies scale/translate to the context so you can draw
  in world coords. Inside it, divide line widths/font sizes by `cnv.scale` if they should stay
  constant on screen.
- Pointer events use `e.pageX/pageY` (screen); convert with `fromCnv`.

## Render pipeline

1. Something calls `this.redraw()` (BaseOverlay) → `manager.redraw()` → redraw listeners →
   `canvas-map.redrawOverlay()`.
2. `redrawOverlay` **clears the whole overlay canvas** and emits `draw`. The map canvas is
   *not* repainted (only pan/zoom repaints it, and that also redraws the overlay).
3. `OverlayManager.draw` calls `onDraw(cnv)` on every enabled overlay in order, then
   `onDrawLegend(cnv)` on every enabled overlay (legends are screen-space and always on top).

So there is **no per-overlay invalidation**: any `redraw()` repaints *every* enabled overlay.
Expensive work must therefore be cached by the overlay itself (see below). Two overlays run
their own `requestAnimationFrame` loop and call `redraw()` continuously while enabled:
`WindParticlesOverlay` (throttled to 30 fps) and `AnimationOverlay` (debug only). While they
run, every other overlay's `onDraw` runs at that frame rate too.

The manager wraps each `onDraw` in `ctx.save()/restore()`, so context state (line dash,
alpha, transform, …) does not leak *between* overlays. Within an overlay, still set every
property you rely on – don't assume defaults. `onDrawLegend` is **not** wrapped; save/restore
yourself there.

## Enabled vs. active

- `isEnabled()` – drawn and receives hotspot queries. Usually derived from
  `settings.viz.*`/settings flags. Overlays add a Vue `watch` on that flag in `init()` that
  calls `redraw()`, since the manager doesn't observe it.
- `isActive(mode)` – receives pointer events only in the matching `OverlayMode`
  (e.g. Measure, Whiteboard, Symbol, Bullseye). Default: always active.

## Input & hotspots

- An overlay that implements `providesHotspots()` returns world-space `Hotspot`s.
  `size` undefined → global 15 px (zoom-adjusted), negative → zoom-independent screen size,
  positive → world size.
- On pointer down/move/long-press the manager computes all hotspots near the pointer
  (`global.hotspots`) plus each overlay's *own* hits (cached via `setHotspots`/`getHotspots`
  — manager-only, don't touch).
- In Move mode the map pans on left-drag. To drag an object instead, call `e.preventDefault()`
  in `onPointerDown`; `canvas-map.vue` then skips panning and long-press for that pointer
  (see `RouteOverlay` steerpoint dragging).
- Callbacks: `onPointerDown/Move/Up`, `onLongPress`, `onHover(Own)Hotspot`,
  `onClick`, `onClick(Own)Hotspot`. A click = pointer-up at the exact pointer-down position.

## Lifecycle

`registerOverlay(o)` → `setOverlayManager` → `setImcsClient` → `init()`. Do subscriptions
(`watch`, `imcsClient.on…`, `weatherMgr.onWeatherEvent`) in `init()`, not the constructor –
`manager` isn't set yet in the constructor. Dependencies (`WeatherManager`,
`MissionManager`) are passed through the constructor. `global` and `settings` Pinia stores
are available as fields. Look up another overlay with `manager.getOverlay(Type)`.

## Caching strategies in use

| Overlay | Cache | Invalidated by |
|---|---|---|
| `CloudsOverlay` | **Offscreen canvas** (map-sized, world space), blitted via `drawWorldInScreenSpace` + `drawImage` | weather event, `colorCloudBase` change |
| `WindParticlesOverlay` | **Offscreen canvases** (2 × screen-sized, ping-pong, owned by `weather/WindParticles.ts`); blitted with a transform correction for pan/zoom since last render | continuously re-rendered by its rAF loop |
| `IsobarsOverlay` | `Path2D` in world coords + label list (no canvas). Per frame: `addPath` with a DOMMatrix, then stroke | weather event |
| `WhiteboardOverlay` | `Path2D` per freehand shape (`fh.path`, built lazily); other shapes drawn directly | shape creation |
| `SymbolOverlay` | `HTMLImageElement` per symbol code (`iconCache`) | never (load triggers redraw) |
| `StationOverlay` | Precomputed station list (positions, colours) – still vector-drawn every frame | owner fetch / agent connect |
| everything else | none – draws directly every pass | – |

Guideline: if the content only changes on data events (not on pan/zoom) and is expensive,
render it once to an offscreen canvas in world space like `CloudsOverlay`. Mind memory:
a map-sized canvas is `pixels² × 4` bytes (64 MB at 4096). If it must stay crisp at high
zoom (thin lines, text), cache geometry (`Path2D`) instead, like `IsobarsOverlay`.

## Debugging

`settings.settings.debug` enables `DebugOverlay`, `HotspotOverlay` (draws hotspot radii),
`AnimationOverlay`, and per-overlay `onDraw` timing (avg/min/max) printed on the canvas.
Exceptions in an overlay are caught and logged by the manager; other overlays keep drawing.

## Adding an overlay

1. `class FooOverlay extends BaseOverlay`, implement `onDraw(cnv)`.
2. Override `isEnabled()` (and `isActive()` if it takes input); `watch` the enabling setting in
   `init()` → `redraw()`.
3. Call `this.redraw()` whenever your state changes.
4. Register it in `interactive-map.vue` at the right z-position.
