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
