# Extra Critical Review Round 1 — Fix Report

Base commit: `25398f0aa460bdf5294775ec358b609f88d2f455`

## Outcome

All 16 accepted findings were implemented without changing schema version 1 or the single-writer/revisioned service boundary. Legacy documents remain readable: missing instance root overrides are promoted during parsing by comparing the stored instance root with its master, and legacy page-only prototype starts use a deterministic root fallback.

## Focused RED → GREEN evidence

### Items 1–3: prototype start screen, instance root propagation, rotated-parent creation

Initial acceptance command:

```powershell
npm.cmd test -- tests/model/document.test.ts tests/model/components.test.ts tests/editor/preview.test.tsx tests/editor/layers.test.tsx tests/editor/canvas.test.tsx -t "validated page start|normalizes legacy instance|inherits master root|designated start root|marks an eligible root|previews a reverse drag"
```

- RED: 6/6 intended failures: unknown start field/root override data, preview rendered every root, Layers had no start-screen action, and transient creation ignored the full parent transform.
- GREEN: 5 files, 6 passed, 81 skipped.

Instance authoring sub-boundaries:

```powershell
npm.cmd test -- tests/model/reducer.test.ts tests/editor/propertyCommands.test.ts tests/editor/canvas.test.tsx tests/editor/properties.test.tsx -t "clears a page start|converts a Frame|writes instance resize|writes instance sizing"
```

- RED: 3 intended failures plus the already-green stale-start test: new instances lacked explicit overrides and Canvas/Properties wrote raw root fields.
- GREEN: 4 passed, 81 skipped.

Self-review found one more public-command path and reproduced it independently:

```powershell
npm.cmd test -- tests/model/reducer.test.ts -t "newly API-created instance"
```

- RED: 1 failed, 30 skipped.
- GREEN: 1 passed, 30 skipped.

Implementation details:

- `DocumentPage.flowStartNodeId` is optional, root-only, and limited to Frame/component/instance. Delete/reparent clears invalid references; direct invalid updates reject.
- Preview renders only the designated root, or the first eligible root in canonical root order for legacy pages. Navigation resolves the destination page independently.
- Instance root overrides cover size, visibility, opacity, fill, stroke, stroke width, and corner radius. Placement identity remains local. Raw reducer/MCP root edits are promoted into explicit overrides; drag changes only x/y; resize and Properties write root overrides.
- New UI and raw public-command instances normalize to `{}`. Legacy instances preserve intentional differences by promoting only master-different stored fields.
- Creation gestures and committed geometry use parent-local coordinates. The transient preview renders under the full affine parent world matrix, including reverse drags and arbitrary rotations.

### Items 4–6: narrow reachability, history capability, import placement

```powershell
npm.cmd test -- tests/editor/app.test.tsx tests/server/api.test.ts tests/server/figma.test.ts -t "narrow Layers|history actions|history capabilities|consecutive imports"
```

- RED: 4/4 intended failures: no Layers toggle, fresh undo enabled, no server capability fields, and repeated imports at `(40,40)`.
- GREEN: 3 files, 4 passed, 88 skipped.

Implementation details:

- At 640px and below Layers becomes an overlay drawer with toolbar toggle, `aria-expanded`, and a close control. The toolbar remains horizontally reachable at 320–390px.
- `canUndo`/`canRedo` are computed after bounded-history publication and included in status, execute/replace/import/undo/redo responses, and snapshot/commit SSE. The editor consumes all paths, including same-revision SSE capability updates.
- Local and Figma imports scan target-page roots deterministically for a non-overlapping bounded placement. Both import routes use the same revision snapshot and helper.

### Items 7–11: SVG and MCP external contracts

```powershell
npm.cmd test -- tests/server/svg-security.test.ts tests/server/mcp.test.ts -t "xlink|paginates list_nodes|typed (INVALID_EXPORT|EXPORT_LIMIT_EXCEEDED|EXPORT_TOO_LARGE|EXPORT_NOT_FOUND|EXPORT_ABORTED)|npm start recovery|missing MCP resources"
```

- RED: 2 files, 9 intended failures, 48 skipped.
- GREEN: 2 files, 9 passed, 48 skipped.

Implementation details:

- Safe fragment-only `xlink:href` is canonicalized to SVG2 `href`; the xlink namespace is removed. The sanitized result is parsed by Sharp. External references remain rejected.
- `list_nodes` has strict `limit` (1–500) and bounded opaque `cursor` inputs. Results preserve revision, canonical `pageOrder → rootIds → children` traversal, and include `nextCursor`. Cursor revision/filter/offset/checksum mismatches return `INVALID_MCP_CURSOR`.
- The MCP SDK high-level template list callback does not receive the request cursor. Registered resource templates/read handlers remain intact, while only the underlying official `ListResourcesRequestSchema` handler is replaced for bounded `resources/list` pagination. A real SDK test enumerates all nodes above 500 over two pages and still directly reads a registered node template.
- Missing/invalid resource reads throw MCP protocol errors containing safe structured code/details, not successful JSON error content.
- Public export codes remain top-level MCP tool error codes.
- Source `mcp` advises `npm run dev`; the built `dist-server/server/mcp.js` path configures `npm start` and runs without `tsx`. README contains separate client examples.

### Items 12 and 15: directory durability and root temp cleanup

```powershell
npm.cmd test -- tests/server/repository.test.ts -t "does not acknowledge|syncs the workspace|canonical root repository temp"
```

- RED: 1 file, 3 failed, 23 skipped.
- GREEN: 1 file, 3 passed, 23 skipped.

Implementation details:

- One exported directory-sync helper is shared by atomic file publication and repository document/backup/recovery/quarantine rename transactions.
- Success is not acknowledged until directory sync completes. Windows `EPERM` retains the documented file-fsync fallback.
- After recovery is decided, only regular files at the exact canonical root temp paths are removed. Similar user files, directories, and symlinks are not removed; a cleanup deletion is directory-synced.

### Items 13, 14, and 16: backpressure, startup lifecycle, observability

```powershell
npm.cmd test -- tests/server/api.test.ts -t "coalesces a blocked SSE|stays blocked|logs unexpected 500s|bounded startup deadline"
```

- RED: 1 file, 4 failed, 46 skipped.
- GREEN: 1 file, 4 passed, 46 skipped.

Implementation details:

- An SSE response that returns `false` from `write` retains at most one latest pending frame. `drain` sends that latest frame. Oversized pending frames and clients blocked beyond the time limit close. Drain listeners and timers are removed on drain/remove/timeout/closeAll.
- Directory setup, temp cleanup, repository open, initial retained-set GC, lease cleanup, and listen share one monotonic startup deadline. Errors are phase-specific. The cleanup stack is idempotent, closes partial service/server state, closes a service that resolves after its phase timed out, and never advances to listen after an earlier failure.
- Unexpected HTTP 500s receive a bounded request ID in header and body. The injectable logger gets only request ID, method, route, status, and stack frames; request/error messages, bodies, Figma tokens, and asset bytes are excluded. Logger/factory failures cannot replace the safe response.

## Documentation and compatibility

- README documents page start screens, root override propagation, history fields, directory durability, canonical cleanup, bounded startup/SSE behavior, request IDs, cursor pagination, resource failure semantics, typed export errors, and separate development/production MCP examples.
- `work-log.md` records this closure.
- `.localframe.json` schema remains version 1; `flowStart`, missing `flowStartNodeId`, and missing legacy `rootOverrides` remain compatible.

## Final verification

Fresh verification after the final self-review change:

- `npm.cmd run typecheck`: passed.
- `npm.cmd run build`: passed; clean client and server production output built.
- `npm.cmd test`: 24 files, 421 tests passed.
- `git diff --check`: passed (Git emitted only the repository's Windows LF/CRLF conversion warnings).
- Production HTTP smoke: requested port `0`, received an ephemeral loopback port, root `200`, document revision `0`; the isolated temporary workspace was removed after shutdown.
- Production status smoke: recovery `clean`; `canUndo=false`; `canRedo=false`.
- Real built `npm.cmd --silent run mcp:prod` stdio smoke: 5 tools; summary revision `0`; 5 resources; zero transport errors.
- Post-smoke listener audit: no listeners on ports 4310 or 5173.

## Accepted reviewer follow-up

The post-implementation review reported zero Critical findings and four accepted follow-ups (three Important, one Minor). All four were handled in one additional TDD pass.

### Follow-up RED → GREEN evidence

1. **MCP page resource schema parity**
   - RED command: `npm.cmd test -- tests/server/mcp.test.ts -t "reads a designated prototype start page"`.
   - RED result: 1 failed / 51 skipped. A real loopback service and linked MCP SDK client failed with protocol error `-32600` when the page contained `flowStartNodeId`.
   - Fix: the strict `pageResourceResponseSchema.page` now accepts the validated optional `flowStartNodeId` returned by the service.
   - GREEN result: 1 passed / 51 skipped.

2. **Transformed and resolved import occupancy**
   - RED command: `npm.cmd test -- tests/server/figma.test.ts -t "page-space AABB|larger resolved instance"`.
   - RED result after fixture validation: 2 failed / 34 skipped. The local asset overlapped a 45-degree root AABB, and consecutive Figma renders were placed at `(40,40)` and `(144,40)` inside a master-sized instance instead of the required `(456,40)` and `(560,40)`.
   - Fix: root occupancy now uses the four transformed corners in page space and bounded O(1) instance-root dimension resolution. Normalized instances inherit component root dimensions unless explicitly overridden; missing/invalid component resolution falls back to stored dimensions without recursion.
   - GREEN result: 2 passed / 34 skipped. Asset and Figma placements are non-overlapping; mocked Figma imports commit deterministic revisions 1 and 2.

3. **Guarded listen lifecycle**
   - RED command: `npm.cmd test -- tests/server/api.test.ts -t "wraps a synchronous listen failure"`.
   - RED result: 1 failed / 50 skipped. Invalid port startup leaked the raw `ERR_SOCKET_BAD_PORT` instead of a typed `listen` phase failure and bypassed service cleanup.
   - Fix: server creation and assignment now occur inside the `listen` startup phase promise, covering both synchronous throws and asynchronous listen errors before common cleanup.
   - GREEN result: 1 passed / 50 skipped. The result is `SERVER_STARTUP_FAILED` with `phase=listen`, preserves the safe cause code, and closes the opened service.

4. **Consecutive mocked Figma regression**
   - The resolved-instance RED/GREEN above performs two complete mocked Figma REST render imports, asserts exact deterministic coordinates, revisions `1` then `2`, and pairwise non-overlap with the resolved occupied root and each other.

### Follow-up verification

- Focused server suites, sequential: 3 files, 139 tests passed.
- A parallel focused run transiently exposed one pre-existing shutdown/export timing test; that test passed in isolation, the sequential 139-test run passed, and the subsequent full run passed.
- `npm.cmd run typecheck`: passed.
- `npm.cmd run build`: passed from a clean `dist`/`dist-server`; Vite transformed 118 modules.
- `npm.cmd test`: 24 files, 425 tests passed.
- Built production smoke: requested port `0`, received ephemeral loopback port `51145`, root returned `200`, revision was `0`, and built MCP exposed 5 tools plus the first 5-resource page without a tool error.
- Smoke cleanup: built MCP client closed, HTTP listener closed, and the isolated temporary workspace was removed.
