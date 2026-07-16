# Round 1 Authoring Completion Report

Date: 2026-07-16

## Delivered

- Added Frame, Rectangle, Ellipse, and Text toolbar tools with click/drag canvas creation and editable default text.
- Added Shift multi-select, top-level group bounds, batch move/delete, keyboard move/resize, and fit selection.
- Added node rename, explicit reparenting, deletion, and reducer guards for cross-page and cyclic hierarchy changes.
- Added page create/select/rename/delete and prototype flow-start controls; the final page cannot be deleted.
- Added deterministic text intrinsic sizing for Auto Layout hug. Auto Layout children cannot be freely dragged and surface a user-facing explanation.
- Added a narrow-screen Properties drawer and toolbar overflow behavior.
- Added initial-load retry, Korean validation messages, accessible import status/focus, and safe canonical document reload after creation.
- Added strict `.localframe.json` schema v1 import/export, canonical relative asset-path checks, revision-checked atomic document replacement, undo support, and asset-copy warnings. Proprietary Figma-file recovery guidance remains intact.

## TDD Evidence

The implementation was driven by failing tests for page commands, cross-page reparenting, toolbar creation, grouped transforms, Auto Layout drag prevention, narrow Properties behavior, load retry, canonical interchange, Korean errors, and the full UI CRUD path. Product fixes were then made until the focused suites passed.

Focused verification:

```text
6 test files passed
78 tests passed
```

Full verification:

```text
npm.cmd test             23 files, 304 tests passed
npm.cmd run typecheck    passed
npm.cmd run build        passed (Vite 117 modules + server TypeScript)
git diff --check         passed
```

## Intentional Boundaries

- Auto Layout child ordering is controlled by Layers reordering; arbitrary canvas positioning is disabled.
- Text hug uses a deterministic `0.6em` per-character fallback where browser font metrics are unavailable.
- `.localframe.json` contains canonical metadata, not asset bytes; referenced `workspace-data/assets` files must travel with the document.
- Rotated hierarchy transforms remain disabled because local-coordinate authoring would otherwise emit misleading commands.

## Follow-up Critical Review

The follow-up review removed the remaining authoring boundary mismatches:

- `reparentNode` now preserves its page/world x/y anchor by composing source ancestor transforms and applying the destination inverse transform. Translated and rotated ancestors are both covered; the UI sends only the semantic reparent command and no coordinate patch.
- Canvas creation uses the same inverse transform inside rotated Frame/Component parents. Rotation still disables drag/resize, but no longer blocks Delete or Backspace for otherwise editable selections.
- `createNode` accepts only Frame/Component parents. Reducer, canonical schema, invariants, public REST, and MCP regressions cover invalid leaf hierarchies.
- A canonical document has exactly one Prototype flow start. Imports reject zero or multiple starts, disabling the current start is rejected, and deleting it deterministically promotes the first remaining page.
- Node/page rename drafts synchronize external SSE/MCP/undo names while pristine, preserve dirty local text, and reconcile after submit.
- The export menu renders through a body portal, is clamped to the desktop viewport, and follows resize/scroll without toolbar overflow clipping.
- The authoring golden now drives the real React App through a loopback Express service and `HttpApiClient`, then reloads the revision-7 result from `JsonRepository` persistence.

Follow-up TDD evidence:

```text
Focused: 7 files, 110 tests passed
Full:    23 files, 317 tests passed
Typecheck passed
Build passed (Vite 118 modules + server TypeScript)
git diff --check passed
```
