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

## Controller review follow-up

The controller review requested five follow-up changes. All Important findings and the decomposition minor were implemented in the follow-up commit.

### Revision-safe property drafts

- Removed the global document revision from the selected form key; selection identity alone now owns form lifetime.
- Added field-level dirty tracking in `usePropertyDraft.ts`. Unedited fields synchronize from every authoritative node revision, while locally edited fields remain intact across unrelated SSE reloads.
- A successful submission records its starting revision. Once App's Promise completes and a different authoritative revision is present, all drafts clear their dirty markers and reconcile to the service node.
- Mutation-pending state disables the complete form control tree with one semantic `fieldset`, including CSS copy and every text/select/action control.
- Failed submissions keep the user's draft and service diagnostic instead of pretending it was reconciled.

### Properties decomposition

- Extracted all numeric validation and semantic command construction into pure `propertyCommands.ts` builders.
- Extracted reusable `Field`, `NumberField`, and `Group` presentation components into `PropertyControls.tsx`.
- Added pure-builder tests for geometry validation and prototype rejection, plus reducer-backed tests for Component conversion, Instance creation, and detach materialization.
- Reduced `PropertiesPanel.tsx` from 758 to 527 lines; it now owns orchestration and section composition instead of reducer command algorithms.

### Complete Preview modal behavior

- Preview captures the opener, moves initial focus to its close button, traps forward/reverse Tab inside enabled modal controls, closes on Escape, and restores opener focus on unmount.
- App now renders Preview as a sibling of a persistent editor background. While Preview is open, the background is both `inert` and `aria-hidden`; both attributes are removed on close.

### Clip-accurate hotspots and navigation history

- The hotspot tree now mirrors `NodeView` child clipping for Frames, Components, and Instances whose Component master has `clipContent`.
- Each clip uses the same node geometry and corner-radius bound as the read-only renderer, so visually clipped overflow is not pointer-active in the browser.
- Current page and back stack have synchronous refs. Same-page navigation is a no-op, and rapid stale duplicate clicks cannot append duplicate back entries.
- Back updates state and refs as one local transaction, keeping the button state consistent after duplicate attempts.

### Follow-up RED evidence

1. Pure command boundary:

   ```text
   npm.cmd test -- tests/editor/propertyCommands.test.ts
   # exit 1; expected missing propertyCommands.js module
   ```

2. Dirty drafts and pending controls:

   ```text
   npm.cmd test -- tests/editor/properties.test.tsx
   # 6 passed, 3 failed
   # dirty width reset to 390; pending X input remained enabled in two tests
   ```

3. Modal lifecycle and App isolation:

   ```text
   npm.cmd test -- tests/editor/preview.test.tsx tests/editor/app.test.tsx
   # 7 passed, 2 failed
   # close button never received initial focus; editor-background boundary was absent
   ```

4. Clip and history behavior:

   ```text
   npm.cmd test -- tests/editor/preview.test.tsx
   # 4 passed, 2 failed
   # same-page navigation enabled Back; no hotspot clip wrapper existed
   ```

### Follow-up GREEN and final verification

- Pure builders plus Properties integration:

  ```text
  npm.cmd test -- tests/editor/propertyCommands.test.ts tests/editor/properties.test.tsx
  # 2 files, 10 tests passed
  ```

- Dirty drafts and pending controls:

  ```text
  npm.cmd test -- tests/editor/properties.test.tsx
  # 1 file, 9 tests passed
  ```

- Modal lifecycle and App isolation:

  ```text
  npm.cmd test -- tests/editor/preview.test.tsx tests/editor/app.test.tsx
  # 2 files, 9 tests passed
  ```

- Clip-accurate hotspots and idempotent navigation:

  ```text
  npm.cmd test -- tests/editor/preview.test.tsx
  # 1 file, 6 tests passed
  ```

- Required model/editor regression gate:

  ```text
  npm.cmd test -- tests/model tests/editor
  # 12 files, 118 tests passed
  ```

- Complete repository suite:

  ```text
  npm.cmd test
  # 18 files, 182 tests passed
  ```

- Compiler and production build:

  ```text
  npm.cmd run typecheck
  # app and server TypeScript projects exited 0

  npm.cmd run build
  # tsc build, Vite client build (114 modules), and server build exited 0
  ```

### Follow-up scope audit

- `NodeView.tsx`, model, server, import/export, asset, and MCP code remain unchanged.
- No external destination is accepted by Preview or the Prototype command builder.
- Work remains intentionally single-selection and uses the approved App mutation queue/revision capture.

## Draft-isolation review follow-up

The remaining review findings were addressed without changing the canonical command or service boundary.

### Scoped successful-submit reconciliation

- `submit()` now accepts an optional reset callback for the draft group represented by that command.
- Geometry, appearance, sizing, typography, Auto Layout, Prototype, and Instance override actions register only their own reset callback. Auto Layout intentionally resets its three jointly submitted groups: sizing, enabled mode, and layout values.
- Component conversion, Instance creation, and detach actions register no draft reset, so unrelated dirty property drafts survive their authoritative reload.
- The callback reads the latest authoritative source at reconciliation time. It therefore adopts service-normalized values for the submitted group without clearing unrelated dirty geometry, style, text, layout, or prototype fields.

### Dirty-aware Instance reconciliation

- The selected override target is repaired to the first current Component descendant when the previous target disappears.
- Each current target owns a `usePropertyDraft` source derived from its master values plus stored Instance override.
- Pristine override fields track Undo, SSE, and Component-master changes; dirty fields remain local until their own successful submission.
- A successful override clears only that target's override draft and reconciles to the authoritative stored override.

### Reducer-backed command coverage

- Valid Auto Layout, valid page navigation, and valid Instance override commands are now applied through the real reducer and asserted against the resulting document.
- The earlier report claim was corrected to distinguish pure validation/rejection coverage from reducer-backed valid-command coverage.

### Follow-up RED evidence

1. Scoped reset regressions:

   ```text
   npm.cmd test -- tests/editor/properties.test.tsx -t "resets only|component action"
   # 2 failed
   # successful style/component actions cleared the unrelated dirty width draft
   ```

2. Instance reconciliation regressions:

   ```text
   npm.cmd test -- tests/editor/properties.test.tsx -t "synchronizes pristine Instance|repairs the Instance|reconciles only"
   # 3 failed, 11 skipped
   # pristine source updates were stale, an invalid target was not repaired,
   # and a submitted override did not adopt the authoritative stored value
   ```

### Follow-up GREEN and final verification

- Focused command and Properties coverage:

  ```text
  npm.cmd test -- tests/editor/propertyCommands.test.ts tests/editor/properties.test.tsx
  # 2 files, 19 tests passed
  ```

- Required model/editor regression gate:

  ```text
  npm.cmd test -- tests/model tests/editor
  # 12 files, 124 tests passed
  ```

- Complete repository suite:

  ```text
  npm.cmd test
  # 18 files, 188 tests passed
  ```

- Compiler and production build:

  ```text
  npm.cmd run typecheck
  # app and server TypeScript projects exited 0

  npm.cmd run build
  # tsc build, Vite client build (114 modules), and server build exited 0
  ```
