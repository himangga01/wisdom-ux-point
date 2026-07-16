# Extra Critical Review Round 2 Implementation Plan

> **For agentic workers:** Execute inline with systematic debugging, strict test-driven development, and verification-before-completion. Do not delegate; this task has one editor and one final commit.

**Goal:** Close all ten accepted Extra Critical Review Round 2 findings while preserving schema version 1, Round-1 behavior, the revisioned single-writer service, and existing public limits.

**Architecture:** Keep public commands routed through one Zod contract and all mutations through `DocumentService`. Replace recursive component graph work with explicit stacks, preflight expansions with a shared saturating occurrence/depth budget, and return bounded editor fallbacks on typed limit failures. Move MCP discovery cursor ownership into one synchronous service snapshot, make client history capabilities monotonic by revision, reserve SSE slots before headers, and model responsive drawers as breakpoint-aware modal regions.

**Tech Stack:** TypeScript 5.9, React 19, Express 5, Zod 4, Vitest/Testing Library, MCP SDK.

## Global Constraints

- Preserve schema version `1`, `8 MiB` canonical size, `10,000` document nodes, `500` reachable nodes per page, and `500` MCP resources per page.
- Use one observed failing focused test before each production change, then implement the minimum fix and rerun the focused test.
- Do not weaken existing assertions or add unrelated features; commit tracked changes once after full verification.

---

### Task 1: Public command parity

**Files:** Modify `server/publicCommands.ts`; test `tests/server/api.test.ts` and `tests/server/mcp.test.ts`.

**Interfaces:** `publicNodePatchSchema` accepts a strict bounded `rootOverrides`; `updatePage.patch.flowStartNodeId` accepts a bounded identifier or `null` while unknown keys remain invalid.

- [ ] Add real loopback tests that apply a designated start frame and instance size/appearance overrides over HTTP and MCP; assert overlong/unknown/invalid fields return `COMMAND_VALIDATION_ERROR` or `INVALID_TOOL_INPUT`.
- [ ] Run `npm.cmd test -- tests/server/api.test.ts tests/server/mcp.test.ts -t "public command parity"` and record the expected validation failures.
- [ ] Add the shared strict root-override schema and nullable start-node field to the public contract.
- [ ] Rerun the focused command and record GREEN.

### Task 2: Effective instance Auto Layout geometry

**Files:** Modify `src/model/layout.ts` and `src/model/components.ts`; test `tests/model/layout.test.ts`, `tests/model/components.test.ts`, and `tests/server/api.test.ts`.

**Interfaces:** `effectiveRootValue(document,node,key)` reads instance override, then master root, then stored legacy fallback; layout size setters write instance `rootOverrides` for fill but always keep `x/y` local.

- [ ] Add horizontal and vertical fixtures covering fixed/hug/fill effective sizes, cross/main placement, sibling non-overlap, service undo/redo, and detached geometry.
- [ ] Run the named focused tests and observe stale snapshot values or raw instance size writes.
- [ ] Route measurement/allocation helpers through effective sizes and explicit instance override setters.
- [ ] Rerun layout/component/API focused suites and record GREEN.

### Task 3: Revision-ordered capabilities

**Files:** Modify `src/editor/App.tsx`; test `tests/editor/app.test.tsx`.

**Interfaces:** one `acceptHistoryCapabilities(revision, canUndo, canRedo)` gate owns `capabilityRevisionRef`; document reloads advance the accepted revision floor without changing capability values.

- [ ] Add deterministic deferred-status and stale-SSE/mutation response tests.
- [ ] Observe revision 0 overwriting revision 1 in RED.
- [ ] Gate status, reload, SSE, mutation, asset/Figma import, and canonical import paths by revision; reject stale SSE before any state change.
- [ ] Rerun the focused tests and record GREEN.

### Task 4: Iterative graph validation and operational repository errors

**Files:** Modify `src/model/schema.ts`, `src/model/invariants.ts`, and `server/repository.ts`; test `tests/model/document.test.ts` and `tests/server/repository.test.ts`.

**Interfaces:** component dependency traversal uses explicit enter/exit frames and color state while retaining deterministic cycle paths; unexpected validator `RangeError` becomes an operational `RepositoryError` and never enters quarantine recovery.

- [ ] Add a valid acyclic near-10,000-node graph test, deterministic cycle diagnostic test, and injected `RangeError` canonical-file preservation test.
- [ ] Observe recursive overflow and quarantine behavior in RED.
- [ ] Replace both recursive dependency DFS implementations and classify `RangeError` separately from corrupt input.
- [ ] Rerun focused model/repository tests and record GREEN.

### Task 5: Bounded component expansion

**Files:** Modify `src/model/components.ts`, `server/exporter.ts`, `src/editor/Canvas.tsx`, `src/editor/Preview.tsx`, `src/editor/PropertiesPanel.tsx`, and `src/editor/errors.ts`; test `tests/model/components.test.ts`, `tests/server/exporter.test.ts`, `tests/editor/canvas.test.tsx`, `tests/editor/preview.test.tsx`, and `tests/editor/properties.test.tsx`.

**Interfaces:** `preflightComponentResolution(document, rootIds, limits?)` returns deterministic occurrence/depth counts or throws typed `COMPONENT_LIMIT_EXCEEDED`; `resolveNodeResult` returns either a resolved node or a bounded shallow fallback. Default editor limits are documented constants; export maps its existing stricter 1,000-node ceiling to `EXPORT_LIMIT_EXCEEDED`.

- [ ] Add the 18-component/two-child DAG, an over-depth chain, normal override/detach, export-limit, and three editor fallback tests with count/depth assertions.
- [ ] Observe recursive/exponential resolution failures in RED.
- [ ] Implement iterative preflight, iterative resolved-tree construction, and iterative detach materialization before wiring bounded fallbacks.
- [ ] Rerun all component/export/editor focused tests and record GREEN.

### Task 6: Atomic paged resource discovery

**Files:** Modify `server/documentService.ts`, `server/app.ts`, `server/mcpTools.ts`, and `server/mcp.ts`; test `tests/server/api.test.ts` and `tests/server/mcp.test.ts`.

**Interfaces:** `DocumentService.listMcpResources({cursor?})` synchronously returns `{revision,resources,nextCursor?}` in document/page/node order; cursor carries version/revision/offset/checksum, is at most 1,024 characters, and distinguishes invalid from stale revision.

- [ ] Add HTTP and real MCP pagination tests for canonical order, more than 500 entries, empty pages, tampering, and a mutation between pages; spy that discovery uses exactly one endpoint call per page.
- [ ] Observe the summary/list race and multi-call behavior in RED.
- [ ] Add `/api/mcp/resources/list`, its client response schema/method, and replace the protocol list handler with that one call while preserving templates/direct reads and `list_nodes`.
- [ ] Rerun focused API/MCP tests and record GREEN.

### Task 7: SSE capacity

**Files:** Modify `server/app.ts` and `README.md`; test `tests/server/api.test.ts`.

**Interfaces:** `SseClientRegistry` has documented default maximum `32`; `add()` atomically reserves or returns no client before headers; close/error/timeout/remove/closeAll release exactly once.

- [ ] Add fake-response lifecycle tests and a loopback excess-client test asserting typed `503 SSE_CAPACITY_EXCEEDED` without `text/event-stream` headers.
- [ ] Observe unlimited acceptance in RED.
- [ ] Add capacity accounting and all lifecycle listeners, then reserve before status/header flush.
- [ ] Rerun focused SSE tests and record GREEN.

### Task 8: Responsive drawer accessibility

**Files:** Modify `src/editor/App.tsx`, `src/editor/Toolbar.tsx`, `src/editor/LayersPanel.tsx`, `src/editor/PropertiesPanel.tsx`, and `src/styles.css`; test `tests/editor/app.test.tsx`.

**Interfaces:** breakpoint-aware overlay state makes drawers mutually exclusive, focuses the first enabled control, traps Tab, closes on Escape, inerts background regions, restores its trigger, and hides overlay triggers outside their media query.

- [ ] Add deterministic `matchMedia` tests for Layers and Properties focus, mutual exclusion, inert background, Tab wrap, Escape restore, and desktop trigger visibility contract.
- [ ] Observe missing focus/inert/trap behavior in RED.
- [ ] Add a small shared drawer focus handler and breakpoint state; keep click/touch controls and existing widths.
- [ ] Rerun the focused app test and record GREEN.

### Task 9: Export menu keyboard contract

**Files:** Modify `src/editor/Toolbar.tsx`; test `tests/editor/app.test.tsx`.

**Interfaces:** Enter/Space/click open and focus the first enabled item; Escape from trigger/menu restores trigger; Tab closes and allows deterministic forward/backward focus movement; Arrow/Home/End/outside click remain unchanged.

- [ ] Add keyboard and click focus tests, including disabled-item filtering and trigger Escape.
- [ ] Observe missing initial focus and Tab close in RED.
- [ ] Centralize open/close/focus behavior and implement the key contract.
- [ ] Rerun focused menu tests and record GREEN.

### Task 10: Test reliability, keyboard help, documentation, and verification

**Files:** Modify `tests/editor/import.test.tsx`, `src/editor/Canvas.tsx`, `tests/editor/canvas.test.tsx`, `README.md`, and `work-log.md`; write `.superpowers/sdd/extra-round2-fix-report.md`.

**Interfaces:** the canonical import test awaits `FileReader` completion; hidden canvas instructions name Delete/Backspace, Shift movement, and keyboard resize handles.

- [ ] Add/adjust deterministic import and accessible-description assertions, observe RED for incomplete help, then update copy and await behavior to GREEN.
- [ ] Document expansion bounds/fallback, atomic resource discovery, SSE capacity, drawers, and export menu keyboard behavior.
- [ ] Run `npm.cmd test`, `npm.cmd run typecheck`, `npm.cmd run clean:build`, `npm.cmd run build`, and `git diff --check`.
- [ ] Run built production HTTP on port `0` and real built `npm.cmd --silent run mcp:prod` stdio smoke; verify no listeners on `4310` or `5173` and remove temporary smoke state.
- [ ] Re-read every brief item, inspect the complete diff, write the RED/GREEN/report evidence, stage only intended files, and create one commit.
