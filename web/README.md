# web/ - the fleet-dash screen

No build step. Plain ES modules served by the hub from this folder, under the hub's strict
Content-Security-Policy (`script-src 'self'; style-src 'self'`): no inline `<script>`, `<style>` or
`style=""` in markup, no `eval`. Script may set `element.style` and CSS custom properties (the policy
allows the CSSOM). The two vendored libraries live in `web/vendor/` (uPlot is used by the charts;
gridstack is used by the edit module and loaded by `index.html`).

```
index.html            skeleton: top bar (sticky: title row, view mode, range), chip rows, slots, #screen
styles/               tokens.css (light/dark), shell.css (bar, chips, cards, phone), tiles.css (tile forms, states)
app/                  the skeleton: everything else (below); modules.js installs the four modules
views/ edit/ settings/ panels/   the four modules (each has its own README section, tests and screen check)
qa/                   skeleton screen check and the integrated check, not part of the product
```

Design tokens: colours, the type scale (`--fs-xs..xl`, `--fs-num`), radii (`--radius-xs/-s/`) and the scrim / stripe / `--on-*`
colours live in `styles/tokens.css` only; `app/tokens.test.js` fails on a hand-written colour or font size in any other
stylesheet and checks the contrast of `--text-3` and `--axis` (>= 4.5:1 on card, page and tile surface, both themes).
The top bar (`#topbar`) is `position: sticky` (z-index 10: above the edit layer, below the floating panels, toast and
dialogs); the chip rows are a separate block (`.topbar-chips`) that scrolls with the page.

Text safety: every name that came from a device or a person (device names, volumes, interfaces,
sensors, spec strings) is put on screen with `textContent` / `setAttribute` only (`app/dom.js`:
`h()`, `svg()`, `setText()`, `setChildren()`). `app/text-safety.test.js` fails when a markup-parsing API
(`innerHTML`, `insertAdjacentHTML`, `DOMParser`, `eval`, ...) appears in a source file. Keep it that way
in new modules.

## Module map

Pure logic (no DOM, unit-tested next to it): `contract.js` (series names, chips, tile keys; must agree
with `hub/contract.js`, see `contract.test.js`), `format.js`, `latest.js`, `classify.js` (value and
device states), `series.js` (gap rule, alignment), `selection.js` (selection <-> hash/storage),
`metrics.js` (what a metric chip shows for a device), `layout.js`, `store.js`, `api.js`, `stream.js`,
`history.js`, `color.js`, `theme.js`, `tile-model.js`, `legend.js`, `spark.js`.
Runtime (browser): `dom.js`, `extensions.js`, `bus.js`, `line-data.js`, `chart-body.js`, `bodies.js`,
`tile.js`, `screen.js`, `topbar.js`, `collecting.js` (pure: "is a live chart still collecting?"), `main.js`, `modules.js`.

`index.html` loads, in this order: the skeleton styles, the module styles (`/panels/panels.css`,
`/vendor/gridstack/gridstack.min.css`, `/views/views.css`, `/edit/edit.css`, `/settings/settings.css`),
`gridstack-all.js` (classic, deferred), `/app/main.js` (the skeleton) and `/app/modules.js`. `modules.js`
calls `install(fleetDash)` of views, edit, settings and panels in that order (the edit mode saves through the same
controller as the views list; settings and the warning/process/spec panels follow).
A module that throws is reported with `console.error` and listed in `fleetDash.modules.failed`; the others
still run. `fleetDash.modules = {installed, failed, uninstall()}`.

`main.js` also exposes `window.fleetDash = {store, api, bus, env, screen, clock, live, history}` for the
screen check and for debugging; production modules should import what they need instead.

## Extension points

All of (a)-(g) are importable from `/app/*.js` by absolute URL. A module exports `install(fleetDash)` and
returns an uninstall function; `modules.js` calls it. Nothing below needs a change in the skeleton to add a module.

### (a) Top-bar slots

`app/extensions.js`

```js
export const SLOT_NAMES = ['views', 'edit', 'settings', 'bell'];
export function getSlot(name)   // -> HTMLElement | null   ([data-slot="<name>"] in index.html)
```

A slot is empty until a module fills it with `slot.replaceChildren(...)`.
The warning bell's badge, the views menu, the edit toggle and the settings button go there. The
slot sits in the top bar's right group; on a phone it stays in the same row (44px targets).
Per-card warning markers: every device card header has an empty `[data-card-slot="warnings"]` span (the panels
module fills it from a MutationObserver on `#screen`, because cards are rebuilt on every layout).

### (b) Tile registry (procs, storage-health rows)

`app/extensions.js`

```js
registerTileRenderer(chip, factory)  // factory(body: HTMLElement, ctx: TileContext) -> {update(ctx), destroy()}
getTileRenderer(chip)
setStorageHealthProvider(fn)         // fn(device, state) -> Node | null, shown under the volume rows of the storage tile
getStorageHealthProvider()
```

`TileContext = {key, chip, sub, mode, range, device, devices, state, now, visible}`.
`device` is the single device of a by-device / by-metric tile, `devices` the selected list of a compare
tile. `update(ctx)` runs when the tile's data changes (sample, status, range). The `procs` chip already
shows "프로그램 목록을 표시할 수 없습니다" until a renderer is registered; registering `procs` again replaces
it for tiles created afterwards. A tile only updates while it is on screen (`ctx.visible`).
Process data: `api.procs({device, at})` or the `procs` stream event. **`procs` events are not passed to tile
renderers** (`update(ctx)` runs for samples, status and range only); a renderer that needs live process
lists subscribes to `bus.on('procs', ...)` itself, as the panels module does. Process NAMES only; never show
a full command line.

Marking a tile (warnings, notices) and finding a tile's element:

```js
setTileMark(key, {node: Node, shape: string} | null)  // a small mark in the tile title; sets data-mark="<shape>" on the tile
getTileMark(key) / markedTileKeys() / onTileMarkChanged(fn(key)) -> unsubscribe
findTile(key) -> HTMLElement | null                    // the .tile[data-key] inside #screen
```

The skeleton owns the mark slot (`.tile-marks` in the title) and re-applies marks after every re-layout,
so a module does not search the DOM or add attributes to tiles itself.

### (c) Spec card hook

```js
setSpecCardOpener(fn)                    // fn(deviceId: string, anchor: HTMLElement) -> void
openSpecCard(deviceId, anchor)           // called by the card header's spec summary
getSpecCardOpener()                      // the current opener, so a module can restore it when it uninstalls
```

No opener is installed by the skeleton (the spec summary is only a button until the panels module sets one).

### (d) Observable store, api, stream

`app/store.js`, `app/api.js`, `app/stream.js`, `app/bus.js`; the instances are `window.fleetDash.store|api|bus`.

```js
store.getState()                         // AppState (see typedef in store.js)
store.subscribe((state, prev, action) => void) -> unsubscribe
store.dispatch(actions.xxx(...))         // actions: stateLoaded, sampleReceived, statusChanged, warningReceived,
                                         // viewsReplaced, connectionChanged, selectionSet, toggleDevice,
                                         // selectAllDevices, toggleChip, setMode, setRange, setViewId,
                                         // setTileForm, setTileForms, toggleTileExpanded, setLayout, setTheme
api.state() / api.history({device,names,range,from,to,points}) / api.procs({device,at})
api.warnings(since) / api.views()
api.request(method, path, body)          // JSON in and out; throws ApiError {status, code, message, detail}
bus.on('sample'|'status'|'procs'|'warning'|'devices'|'views', (data) => void) -> unsubscribe
```

`api` has no write helpers on purpose: the edit/settings modules call `api.request('PUT', '/api/views/...', body)`
and friends. The stream is opened once by `main.js` (reconnects with backoff and re-reads `/api/state`);
all six hub events are republished on `bus`. State shape: `devices`, `latest[deviceId] = {ts, v, f, at}`,
`settings`, `warnings`, `urls` (the hub's addresses from `/api/state`, read by settings), `views`,
`selection`, `tiles {forms, layout, expanded}`, `isHubLocal`, `connection`, `theme`.

Warnings: the hub's warning ids are numbers; `warning/received` accepts a finite number or a non-empty string
(`validWarningId`), upserts `active` and `unknown`, and drops `cleared`. The store therefore holds only OPEN
warnings. The panels module keeps its own list because it also shows cleared (past) ones; the two agree on
the open part (the integrated check asserts bell count == open warnings in the store).

Selection: `{deviceIds: 'all' | string[], chips: string[], mode: 'by-device'|'by-metric'|'compare', range: 'live'|'1h'|'24h'|'7d'|'30d'}`.
It is kept in the URL hash (`#dev=all&chips=cpu,gpu,ram&mode=by-device&range=live`) and in localStorage
(`fleet-dash:screen`). To apply a saved view, dispatch `actions.selectionSet(selection)` and
`actions.setTileForms(forms)` / `actions.setLayout(layout)`.

### (e) Layout as data

`app/layout.js`, `app/extensions.js`

```js
computeLayout({mode, devices, chips, forms}) -> {mode, sections, tiles}
applySavedLayout(autoTiles, saved) -> tiles      // saved positions kept, new tiles appended at the end
GRID_COLUMNS = 12; HEADER_ROWS = 1
// LayoutTile = {key, deviceId, chip, sub, form, section, x, y, w, h}   (12 columns, rows of --row-h)
getLayout() -> {layout, tiles, handMade}         // the layout on screen right now
onTilesChanged(fn({layout, tiles, handMade, added, removed})) -> unsubscribe
```

Tile keys: `<deviceId>:<chip>` for one device, `*:<chip>` for compare (network: `*:net:rx`, `*:net:tx`).
A hand-made layout is `state.tiles.layout = {[key]: {x,y,w,h}}` (set with `actions.setLayout`); the screen then
places tiles by those boxes (`is-hand-made` on `#screen`), appends tiles without a box at the end, and never
modifies the saved definition. Keys of tiles that are not selected stay in the saved object.

Automatic rule (`widthFor`, `pack`): a lone tile spans the row (12 columns), two or four tiles sit two by two,
otherwise three across; a last row that is not full is stretched, so no half row stays empty.

Heights in the automatic layout follow what a tile shows (`tileRows`, `TILE_ROWS`): a chart tile (line chart, per-core
bars, process list) is 4 rows, a big number with its small chart 3, a meter with up to two rows and every tile that only
says `측정 불가` / `아직 연결된 적 없음` / `지원하지 않는 종류` is compact (2 rows). Compact tiles gather in rows of their own
below the others in a card or section (up to four across); no tile is dropped. This needs the device record (`series`),
which the screen passes; a bare `{id}` (tests, other callers) keeps the height of the form. Compare mode and saved
(hand-made) layouts are not touched: a saved box keeps the size the user gave it, new tiles are appended with their
content height.

**An unsaved hand-made layout is not persisted.** Spec 7.5 lists what the browser remembers (chips, mode, range,
open view); positions live only in a saved view. Reloading without an open view returns to the automatic layout.

### (f) Time selection

```js
onTimeSelect(fn({ts, tileKey, chip, deviceId, range, kind}))  // kind: 'hover' | 'tap'; -> unsubscribe
```

Emitted by history charts (not live) when a time is hovered or tapped; `deviceId` is `null` in compare
mode (the time applies to every device). The process list uses it to show what ran at that time.

### (g) Device colours on screen

`color.js`: `deviceInk(hex, theme)` is the colour used for text, dots and lines of a device. It darkens or
lightens a palette colour until it has at least 3:1 contrast against the card colour of that theme
(WCAG 1.4.11; `#d19a10` on the light card becomes `#bc8b0e`). Use it instead of the raw `device.color`.

## States on screen

| State | Text | Look |
| --- | --- | --- |
| value measured | number | normal; zero is drawn as zero |
| `측정 불가` | the device does not measure it | dashed outline, dash icon, no value |
| `읽기 실패` | read failed this round | last value dimmed with a warning mark, "마지막 정상 읽기 N전" from `at` |
| `응답 없음 · 마지막 응답 N분 전` | device does not answer | card/tile dimmed, last chart kept, hollow ring in the chip |
| `아직 연결된 적 없음` | never connected | dotted outline, dots icon |
| `지원하지 않는 종류` | an unsupported device kind with no data | dash icon, said in the card notice and in every tile |

A live chart that has only seconds of data says `데이터를 모으는 중입니다` instead of an empty frame.

Every state is carried by text and shape, never colour alone. Gaps in a line (more than 1.5x the hub's `step`
between neighbours) are gaps, never bridged.

## Checks

```
npm test                                # every Node test (pure logic, text safety, hub, modules)
node web/qa/screen-check.js --out DIR   # skeleton only: headless Chrome against in-process hubs
node web/qa/integrated-check.js --out DIR [--modules]
                                        # the REAL page "/" with all four modules, at 1440, 1024 and 390 wide,
                                        # plus a second browser context and a non-hub host name (fleet.test);
                                        # PNGs + report.json in DIR; --modules also runs the four module checks
```

The integrated check starts its own Chrome (temporary profile, stopped by PID) and its own hubs on temporary
data folders, and fails if anything is left behind. Screenshots are never committed.
