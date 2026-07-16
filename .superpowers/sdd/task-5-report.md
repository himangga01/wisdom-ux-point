# LocalFrame Task 5 RED/GREEN Report

## Status and scope

- Status: implementation complete; controller review follows separately.
- Base commit: `18e4d1f fix: serialize canvas input transactions`.
- Commit subject: `feat: add layout components and prototype ui`.
- Scope: editable Properties panel, canonical component actions, Inspect/CSS copy, and read-only prototype Preview.
- Explicitly excluded: import/export, MCP, server/model expansion, external navigation, and edits to `NodeView.tsx`.

## Implemented behavior

### Properties and validation

- Replaced the right-panel placeholder with model-backed geometry, style, text, child sizing, Auto Layout, Component, Prototype, and Inspect groups.
- Geometry covers x/y, width/height, and rotation. Style covers fill, stroke, stroke width, opacity, and corner radius. Text covers content, family, size, weight, line height, and alignment.
- Auto Layout covers enable/disable, direction, four independent paddings, gap, main-axis alignment, cross-axis alignment, and both sizing modes in one atomic batch command.
- Numeric values are parsed from text inputs and reject empty/non-finite values. Canonical ranges are checked before mutation, with explicit Korean messages.
- Service rejections remain visible in the panel with a Korean failure prefix plus the actual service diagnostic; errors are not converted into false success states.
- Locked selections expose their values but disable mutation actions and explain why.

### Component actions

- `컴포넌트 만들기` converts the selected Frame and its complete stored subtree into a Component using one `batch`: delete the original subtree, recreate the root as a Component with the same ID/placement, and recreate descendants in parent-first order.
- `인스턴스 만들기` creates a local Instance beside the Component with a collision-safe ID and canonical empty override map.
- Instance controls select a real master descendant and apply model-supported text/fill/visibility overrides through `updateNode`.
- `인스턴스 분리` uses Task 2 `detachInstance()` as the semantic source and materializes the detached ordinary Frame tree through one canonical delete/recreate batch.
- UI tests pass each generated create/convert/detach command through the real `applyCommand()` reducer, so the service boundary is checked rather than merely mocked.

### Prototype and Inspect

- Prototype controls store `none`, click-to-navigate, or click-to-back through the canonical node patch and only offer document page IDs as destinations.
- The panel shows the configured flow-start page state without inventing a page mutation unsupported by the approved Task 1-4 command API.
- Inspect renders the JSON-safe `inspectNode()` groups and the exact generated CSS. CSS copy uses `inspection.css` and reports clipboard success or failure honestly.

### Preview and coordination

- Added a full-screen, read-only Preview using the existing `NodeView` with `interactive={false}`; `NodeView.tsx` itself is unchanged.
- Preview starts at the valid requested/current page, otherwise the page marked `flowStart`, otherwise the first valid page.
- Transparent SVG hotspots are a separate interaction layer over the read-only render layer. They support click, Enter, and Space without enabling editor selection or pointer gestures.
- Navigate destinations are checked against `pageOrder` plus the page record before changing page. External, stale, or otherwise unlisted IDs remain blocked with a Korean alert.
- Back history is local to Preview and is reset when the preview start document/page changes.
- The toolbar opens Preview, the header identifies the current page, and close/back controls are explicit.
- Property writes use App's existing revision-captured single-flight queue. The property-specific Promise propagates an error back to the panel after App restores the authoritative service document; Canvas/Layers/history keep their safe fire-and-forget behavior.

## RED evidence

1. Properties module RED

   ```text
   npm.cmd test -- tests/editor/properties.test.tsx
   # exit 1; 1 failed suite, 0 tests
   # expected cause: Failed to resolve src/editor/PropertiesPanel.js
   ```

2. Preview module RED

   ```text
   npm.cmd test -- tests/editor/preview.test.tsx
   # exit 1; 1 failed suite, 0 tests
   # expected cause: Failed to resolve src/editor/Preview.js
   ```

3. First Properties GREEN attempt

   ```text
   npm.cmd test -- tests/editor/properties.test.tsx
   # 5 passed, 1 failed
   ```

   The test intended to exercise a service rejection entered opacity `2`, so the new canonical client range check correctly rejected it before the mocked API ran. The test was corrected to submit valid `0.9` while the service mock rejects it; this isolates the required service-error display behavior.

4. App integration RED

   ```text
   npm.cmd test -- tests/editor/app.test.tsx
   # 3 passed, 1 failed
   ```

   The old Properties placeholder and missing toolbar Preview action caused the expected failure before App/Toolbar integration.

## GREEN evidence

- Properties focused:

  ```text
  npm.cmd test -- tests/editor/properties.test.tsx
  # 1 file, 6 tests passed
  ```

- Preview focused:

  ```text
  npm.cmd test -- tests/editor/preview.test.tsx
  # 1 file, 3 tests passed
  ```

- Properties/Preview/App focused integration:

  ```text
  npm.cmd test -- tests/editor/app.test.tsx tests/editor/properties.test.tsx tests/editor/preview.test.tsx
  # 3 files, 14 tests passed
  ```

- Final required model/editor gate:

  ```text
  npm.cmd test -- tests/model tests/editor
  # 11 files, 108 tests passed
  ```

- Final TypeScript gate:

  ```text
  npm.cmd run typecheck
  # app and server TypeScript projects exited 0
  ```

- Final production build:

  ```text
  npm.cmd run build
  # tsc build, Vite client build (111 modules), and server build exited 0
  ```

## Self-review and scope audit

- Re-read Task 5 and mapped every requested group/action to a visible control and direct behavior test.
- Confirmed component conversion, instance creation, and detach payloads pass the real reducer/invariant/schema gate.
- Confirmed Preview navigation never consumes an arbitrary URL or page-record key outside the canonical page order.
- Confirmed Preview uses `NodeView` without changing that file and keeps node pointer events disabled.
- Confirmed `inspectNode()` is the sole CSS source used for clipboard copy.
- Confirmed the diff does not touch model, server, import/export, asset, or MCP code.
- `git diff --check` reported no whitespace errors; only the repository's existing Windows LF-to-CRLF informational notices were printed.

## Concerns and intentional limits

- The approved Task 1-4 service exposes generic canonical node commands, not the earlier design sketch's high-level `createComponent`/`detachInstance` command names. Task 5 therefore compiles each semantic action into valid atomic/batch commands without expanding the model or server.
- Flow-start metadata is honored in Preview and surfaced in Properties. Editing page-level flow-start metadata is intentionally absent because the approved command API has no page-update command and Task 5 did not authorize model/server expansion.
- Properties intentionally edits exactly one selected node. Multiple selection remains a Canvas/Layers concern and shows the honest single-selection empty state.
- Controller-led independent review is intentionally not claimed here; it occurs after this task handoff.
