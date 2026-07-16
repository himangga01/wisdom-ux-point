# LocalFrame Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Figma Design의 핵심 UI 설계 흐름과 공식 교환 경로, 동일 문서를 제어하는 외부 MCP를 로컬 단일 사용자 서비스로 구현한다.

**Architecture:** React SVG editor와 stdio MCP는 모두 `127.0.0.1`의 Local Document Service를 사용한다. 서비스만 버전형 JSON 문서와 asset을 쓰며, 모든 mutation은 Zod로 검증한 Command transaction과 optimistic revision을 거쳐 같은 undo/redo history에 기록된다.

**Tech Stack:** Node.js 24, TypeScript 5, React 19, Vite 8, Express 5, Zod 4, Zustand 5, Vitest 4, Testing Library, Supertest, `@modelcontextprotocol/sdk` 1.x, `sanitize-html`.

## Global Constraints

- 사용자 문서와 UI copy는 한국어를 우선하고 implementation identifier와 protocol field는 영어를 사용한다.
- `.fig`, `.jam`, `.deck` proprietary 파일을 직접 파싱하거나 생성하지 않는다.
- Figma URL import는 공식 REST API만 사용하고 token을 disk, localStorage, document, log, MCP response에 저장하지 않는다.
- Local Document Service가 문서의 유일한 writer이며 UI와 MCP는 동일 Command API, revision, undo/redo history를 사용한다.
- SVG import는 script, event handler, `foreignObject`, 외부 URL과 CSS import를 제거한다.
- 서비스는 `127.0.0.1:4310`에만 bind하고 asset과 export 경로를 `workspace-data/` 아래로 제한한다.
- MVP 문서는 page당 최대 500 scene node, asset당 최대 10MB로 제한한다.
- 모든 feature와 bugfix는 실패 테스트를 먼저 확인한 뒤 구현한다.

---

## File Map

```text
package.json                     npm scripts와 runtime/dev dependency
vite.config.ts                  React build, /api proxy
tsconfig.json                   공통 TypeScript 설정
tsconfig.app.json               browser build 설정
tsconfig.server.json            Node server/MCP build 설정
index.html                      editor entry
src/main.tsx                    React bootstrap
src/model/types.ts              문서·node·command discriminated union
src/model/schema.ts             Zod validation과 migration entry
src/model/factory.ts            default document와 stable ID factory
src/model/invariants.ts         tree/component 불변식 검증
src/model/reducer.ts            immutable command transaction 적용
src/model/history.ts            undo/redo와 revision 관리
src/model/layout.ts             nested H/V fixed/hug/fill layout
src/model/components.ts         master-instance resolve/override/detach
src/model/inspect.ts            CSS와 property projection
src/editor/api.ts               Local service HTTP client와 SSE
src/editor/store.ts             선택·tool·viewport·preview UI 상태
src/editor/App.tsx              editor shell
src/editor/Toolbar.tsx          생성·undo·redo·preview·import/export
src/editor/LayersPanel.tsx      page/layer tree와 reorder/hide/lock
src/editor/Canvas.tsx           SVG viewport, pan/zoom, gesture commit
src/editor/NodeView.tsx         canonical node SVG renderer
src/editor/SelectionOverlay.tsx resize handles
src/editor/PropertiesPanel.tsx  style/layout/component/prototype controls
src/editor/Preview.tsx          read-only click navigation
src/editor/ImportDialog.tsx     local asset/Figma URL import UX
src/editor/export.ts            browser download helpers
src/styles.css                  Figma형 3-panel layout와 visual tokens
server/app.ts                   Express app factory
server/main.ts                  loopback server entry와 static serving
server/documentService.ts       serialized writer, command/history/SSE
server/repository.ts            atomic JSON save, backup recovery
server/assets.ts                hash asset store와 MIME/size validation
server/figma.ts                 URL parser와 official REST render bridge
server/exporter.ts              model SVG serializer와 PNG/JPG raster export
server/mcp.ts                   stdio MCP entry
server/mcpTools.ts              MCP tool handlers와 service client
tests/model/*.test.ts           model/reducer/layout/component tests
tests/server/*.test.ts          repository/API/asset/Figma/MCP tests
tests/editor/*.test.tsx         editor interaction tests
tests/integration/golden.test.ts end-to-end API golden path
workspace-data/document.json    runtime document
workspace-data/assets/.gitkeep  local assets directory
workspace-data/exports/.gitkeep local exports directory
```

### Task 1: Project Foundation, Document Model, Commands, and History

**Files:**
- Create: `package.json`, `vite.config.ts`, `tsconfig.json`, `tsconfig.app.json`, `tsconfig.server.json`, `index.html`
- Create: `src/model/types.ts`, `src/model/schema.ts`, `src/model/factory.ts`, `src/model/invariants.ts`, `src/model/reducer.ts`, `src/model/history.ts`
- Test: `tests/model/document.test.ts`, `tests/model/reducer.test.ts`, `tests/model/history.test.ts`

**Interfaces:**
- Produces: `ProjectDocument`, `SceneNode`, `DocumentCommand`, `createDefaultDocument()`, `parseDocument()`, `validateInvariants()`, `applyCommand()`, `HistoryStore`.
- `applyCommand(document, command)` returns `{ document, changedNodeIds }` and increments revision once per top-level command, including `batch`.

- [ ] **Step 1: Create the package and test runner configuration**

Use scripts exactly as follows:

```json
{
  "scripts": {
    "dev": "concurrently \"vite\" \"tsx watch server/main.ts\"",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit -p tsconfig.app.json && tsc --noEmit -p tsconfig.server.json",
    "build": "tsc -b && vite build && tsc -p tsconfig.server.json",
    "start": "node dist-server/server/main.js",
    "mcp": "tsx server/mcp.ts"
  }
}
```

Install React, Express, Zod, Zustand, MCP SDK, sanitization/runtime dependencies and TypeScript, Vite, Vitest, Testing Library, Supertest, jsdom, tsx, concurrently development dependencies.

- [ ] **Step 2: Write the failing document and invariant tests**

```ts
it('creates a valid two-page document with stable root order', () => {
  const document = createDefaultDocument('제품 화면');
  expect(Object.keys(document.pages)).toHaveLength(2);
  expect(validateInvariants(document)).toEqual([]);
  expect(document.revision).toBe(0);
});

it('rejects a parent-child cycle', () => {
  const document = fixtureWithNestedFrames();
  document.nodes.parent.parentId = 'child';
  expect(validateInvariants(document)).toContainEqual(expect.objectContaining({ code: 'TREE_CYCLE' }));
});
```

- [ ] **Step 3: Run the focused test and verify RED**

Run: `npm test -- tests/model/document.test.ts`

Expected: FAIL because `src/model/factory.ts` and exported model functions do not exist.

- [ ] **Step 4: Implement the typed model, Zod schema, factory, and invariants**

The common node contract must be:

```ts
type NodeType = 'frame' | 'rect' | 'ellipse' | 'text' | 'image' | 'svg' | 'component' | 'instance';
type SizingMode = 'fixed' | 'hug' | 'fill';

interface BaseNode {
  id: string;
  type: NodeType;
  name: string;
  parentId: string | null;
  children: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  visible: boolean;
  locked: boolean;
  opacity: number;
  fill: string;
  stroke: string;
  strokeWidth: number;
  cornerRadius: number;
  horizontalSizing: SizingMode;
  verticalSizing: SizingMode;
}
```

Add discriminated fields for text, asset-backed image/SVG, frame Auto layout, component master, instance reference/overrides, and prototype interaction. `parseDocument()` accepts schema version 1 and rejects more than 500 nodes on any page.

- [ ] **Step 5: Run document tests and verify GREEN**

Run: `npm test -- tests/model/document.test.ts`

Expected: all document/schema/invariant tests PASS.

- [ ] **Step 6: Write failing reducer and history tests**

```ts
it('applies a batch as one revision and reports changed nodes', () => {
  const result = applyCommand(document, {
    type: 'batch',
    operations: [createRect('rect-1'), updateNode('rect-1', { x: 48 })]
  });
  expect(result.document.revision).toBe(document.revision + 1);
  expect(result.document.nodes['rect-1'].x).toBe(48);
  expect(result.changedNodeIds).toEqual(['rect-1']);
});

it('undoes one gesture and clears redo after a new command', () => {
  const history = new HistoryStore(document);
  history.execute(transformCommand('rect-1', { x: 80, y: 40 }));
  history.undo();
  history.execute(updateNode('rect-1', { fill: '#ff0000' }));
  expect(history.canRedo()).toBe(false);
});
```

- [ ] **Step 7: Run reducer/history tests and verify RED**

Run: `npm test -- tests/model/reducer.test.ts tests/model/history.test.ts`

Expected: FAIL because reducer and history are not implemented.

- [ ] **Step 8: Implement immutable commands and snapshot history**

Validate `expectedRevision` outside the reducer, reject locked-node mutation, delete descendants atomically, keep page `rootIds` and parent `children` synchronized, and deduplicate `changedNodeIds`. For this MVP, history stores bounded document snapshots with a maximum of 100 entries.

- [ ] **Step 9: Run Task 1 verification and commit**

Run: `npm test -- tests/model && npm run typecheck`

Expected: model tests PASS and TypeScript reports no errors.

Commit: `git commit -am "feat: add document model and command history"` after adding new files.

### Task 2: Auto Layout, Components, Prototype Semantics, and Inspect

**Files:**
- Create: `src/model/layout.ts`, `src/model/components.ts`, `src/model/inspect.ts`
- Modify: `src/model/reducer.ts`, `src/model/schema.ts`, `src/model/types.ts`
- Test: `tests/model/layout.test.ts`, `tests/model/components.test.ts`, `tests/model/inspect.test.ts`

**Interfaces:**
- Consumes: `ProjectDocument`, `SceneNode`, `applyCommand()` from Task 1.
- Produces: `layoutDocument(document): ProjectDocument`, `resolveNode(document, nodeId)`, `detachInstance(document, nodeId)`, `inspectNode(document, nodeId)`.

- [ ] **Step 1: Write failing nested Auto layout tests**

```ts
it('lays out horizontal fixed, hug, and fill children deterministically', () => {
  const output = layoutDocument(autoLayoutFixture({ width: 400, padding: 16, gap: 8 }));
  expect(rect(output, 'fixed')).toMatchObject({ x: 16, width: 80 });
  expect(rect(output, 'hug')).toMatchObject({ x: 104, width: 56 });
  expect(rect(output, 'fill')).toMatchObject({ x: 168, width: 216 });
});

it('measures nested hug frames from leaves upward', () => {
  const output = layoutDocument(nestedHugFixture());
  expect(rect(output, 'inner-frame')).toMatchObject({ width: 132, height: 52 });
  expect(rect(output, 'outer-frame').width).toBe(164);
});
```

- [ ] **Step 2: Run layout test and verify RED**

Run: `npm test -- tests/model/layout.test.ts`

Expected: FAIL because `layoutDocument` does not exist.

- [ ] **Step 3: Implement the pure two-pass layout engine**

Measure leaf and nested hug sizes bottom-up, then assign positions and fill sizes top-down. Support horizontal/vertical, four paddings, gap, `start|center|end|space-between` main alignment, `start|center|end` cross alignment, and fixed/hug/fill. Reject cyclic measurement and non-finite geometry.

- [ ] **Step 4: Verify layout GREEN**

Run: `npm test -- tests/model/layout.test.ts`

Expected: all layout geometry tests PASS.

- [ ] **Step 5: Write failing component and inspect tests**

```ts
it('propagates master changes while keeping instance text and fill overrides', () => {
  const changed = applyCommand(componentFixture(), updateNode('master-label', { text: '구매하기', width: 120 })).document;
  const resolved = resolveNode(changed, 'instance-1');
  expect(findResolved(resolved, 'master-label')).toMatchObject({ text: '장바구니', width: 120, fill: '#0ea5e9' });
});

it('detaches an instance into an ordinary frame tree', () => {
  const detached = detachInstance(componentFixture(), 'instance-1');
  expect(detached.nodes['instance-1'].type).toBe('frame');
  expect(detached.nodes['instance-1'].children.length).toBeGreaterThan(0);
});

it('projects inspect data and CSS from canonical geometry', () => {
  expect(inspectNode(document, 'rect-1').css).toContain('border-radius: 12px');
});
```

- [ ] **Step 6: Run component/inspect tests and verify RED**

Run: `npm test -- tests/model/components.test.ts tests/model/inspect.test.ts`

Expected: FAIL because component resolution and inspect projection do not exist.

- [ ] **Step 7: Implement component resolution, overrides, detach, and inspect**

Overrides are keyed by master child ID and may contain `text`, `fill`, `visible`, or `assetId`. Resolve without mutating the master. Detach clones resolved descendants with new IDs and clears component metadata. Inspect returns JSON-safe property groups and CSS for supported primitives.

- [ ] **Step 8: Run Task 2 verification and commit**

Run: `npm test -- tests/model && npm run typecheck`

Expected: all model tests PASS.

Commit: `git commit -am "feat: add layout and reusable components"` after adding new files.

### Task 3: Local Document Service, Persistence, Assets, and SSE

**Files:**
- Create: `server/repository.ts`, `server/assets.ts`, `server/documentService.ts`, `server/app.ts`, `server/main.ts`
- Create: `workspace-data/assets/.gitkeep`, `workspace-data/exports/.gitkeep`
- Test: `tests/server/repository.test.ts`, `tests/server/assets.test.ts`, `tests/server/api.test.ts`

**Interfaces:**
- Consumes: Task 1/2 model, reducer, layout, history.
- Produces: `createApp(options)`, `DocumentService.execute(command, expectedRevision)`, REST `/api/document`, `/api/commands`, `/api/history/undo`, `/api/history/redo`, `/api/events`, `/api/assets`.

- [ ] **Step 1: Write failing persistence and recovery tests**

```ts
it('atomically reloads the last valid document', async () => {
  const repo = new JsonRepository(tempDir);
  await repo.save(validDocument);
  await writeFile(repo.documentPath, '{broken');
  expect(await repo.load()).toEqual(validDocument);
});

it('rejects stale revisions without mutating history', async () => {
  const response = await request(app).post('/api/commands').send({ expectedRevision: 9, command: createRectCommand });
  expect(response.status).toBe(409);
  expect(response.body.currentRevision).toBe(0);
});
```

- [ ] **Step 2: Run server tests and verify RED**

Run: `npm test -- tests/server/repository.test.ts tests/server/api.test.ts`

Expected: FAIL because server modules do not exist.

- [ ] **Step 3: Implement repository and serialized DocumentService**

Write `document.json.tmp`, fsync/close, move the current valid file to `document.backup.json`, then replace the current file. Use one promise queue for mutations. Layout and invariant validation run before committing a command; persistence is debounced but `flush()` is exposed for tests and shutdown.

- [ ] **Step 4: Implement REST and SSE routes**

Use these response contracts:

```ts
type CommandResponse = { revision: number; changedNodeIds: string[]; document: ProjectDocument };
type ConflictResponse = { error: 'REVISION_CONFLICT'; currentRevision: number };
type RevisionEvent = { revision: number; changedNodeIds: string[] };
```

SSE emits `event: revision` and JSON data. CORS accepts only the configured editor origin in development; production is same-origin.

- [ ] **Step 5: Write failing asset security tests**

```ts
it('deduplicates same bytes and rejects executable MIME', async () => {
  const first = await store.put(pngBytes, 'image/png');
  const second = await store.put(pngBytes, 'image/png');
  expect(second.id).toBe(first.id);
  await expect(store.put(scriptBytes, 'text/javascript')).rejects.toMatchObject({ code: 'UNSUPPORTED_ASSET' });
});
```

- [ ] **Step 6: Implement SHA-256 asset storage and static serving**

Allow PNG, JPEG, WebP, and sanitized SVG only; enforce 10MB before hashing. Store metadata without absolute paths and serve with `nosniff`, immutable ETag, and same-origin URLs.

- [ ] **Step 7: Run Task 3 verification and commit**

Run: `npm test -- tests/model tests/server/repository.test.ts tests/server/assets.test.ts tests/server/api.test.ts && npm run typecheck`

Expected: all focused suites PASS.

Commit: `git commit -am "feat: add local document service"` after adding new files.

### Task 4: React SVG Editor, Layers, Selection, and Gestures

**Files:**
- Create: `src/main.tsx`, `src/editor/api.ts`, `src/editor/store.ts`, `src/editor/App.tsx`, `src/editor/Toolbar.tsx`, `src/editor/LayersPanel.tsx`, `src/editor/Canvas.tsx`, `src/editor/NodeView.tsx`, `src/editor/SelectionOverlay.tsx`, `src/styles.css`
- Test: `tests/editor/app.test.tsx`, `tests/editor/canvas.test.tsx`, `tests/editor/layers.test.tsx`

**Interfaces:**
- Consumes: REST/SSE contracts from Task 3 and resolved/layout document from Tasks 1/2.
- Produces: working 3-panel editor, `ApiClient`, UI store, SVG renderer and pointer gesture transaction.

- [ ] **Step 1: Write failing editor shell and layer tests**

```tsx
it('renders pages, layers, canvas, and inspect panel from the service document', async () => {
  render(<App api={fixtureApi()} />);
  expect(await screen.findByText('모바일 앱')).toBeInTheDocument();
  expect(screen.getByLabelText('디자인 캔버스')).toBeInTheDocument();
  expect(screen.getByText('속성')).toBeInTheDocument();
});

it('sends one reorder command from the layer control', async () => {
  const api = fixtureApi();
  render(<App api={api} />);
  await user.click(await screen.findByLabelText('Rectangle 위로 이동'));
  expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'reorderNode' }), 0);
});
```

- [ ] **Step 2: Run editor tests and verify RED**

Run: `npm test -- tests/editor/app.test.tsx tests/editor/layers.test.tsx`

Expected: FAIL because editor components do not exist.

- [ ] **Step 3: Implement API client, UI store, shell, toolbar, and layers**

The store keeps only `selectedIds`, `activeTool`, `viewport`, `isPreviewOpen`, and transient transform preview. On SSE revision, fetch `/api/document`; do not reduce the command optimistically into a second document copy.

- [ ] **Step 4: Write failing gesture tests**

```tsx
it('commits one transform command after a complete drag gesture', async () => {
  const api = fixtureApi(rectDocument());
  render(<CanvasHarness api={api} />);
  fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 10, clientY: 10 });
  fireEvent.pointerMove(screen.getByLabelText('디자인 캔버스'), { clientX: 70, clientY: 40 });
  fireEvent.pointerUp(screen.getByLabelText('디자인 캔버스'));
  expect(api.execute).toHaveBeenCalledTimes(1);
  expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'updateNode', patch: { x: 60, y: 30 } }), 0);
});
```

- [ ] **Step 5: Run gesture test and verify RED**

Run: `npm test -- tests/editor/canvas.test.tsx`

Expected: FAIL because SVG rendering and gesture handling are not implemented.

- [ ] **Step 6: Implement SVG viewport and selection overlay**

Render supported primitives, nested frame clip paths, component resolved trees, and asset `<image>` nodes. Implement wheel zoom around the cursor, Space/middle-button pan, select/Shift-select, single-node drag, and eight resize handles. Pointer move updates transient preview only; pointer up sends one `updateNode` command. Locked and hidden nodes are not interactive.

- [ ] **Step 7: Run Task 4 verification and commit**

Run: `npm test -- tests/editor && npm run typecheck && npm run build`

Expected: editor tests PASS, typecheck and build exit 0.

Commit: `git commit -am "feat: add svg design editor"` after adding new files.

### Task 5: Properties, Auto Layout Controls, Components, Prototype Preview, and Inspect

**Files:**
- Create: `src/editor/PropertiesPanel.tsx`, `src/editor/Preview.tsx`
- Modify: `src/editor/App.tsx`, `src/editor/Toolbar.tsx`, `src/editor/NodeView.tsx`, `src/styles.css`
- Test: `tests/editor/properties.test.tsx`, `tests/editor/preview.test.tsx`

**Interfaces:**
- Consumes: model semantics from Task 2 and API/store from Task 4.
- Produces: editable geometry/style/typography/layout controls, component actions, read-only Inspect/CSS copy, page-navigation Preview.

- [ ] **Step 1: Write failing property and component action tests**

```tsx
it('updates auto layout gap and sizing through one batch command', async () => {
  const api = fixtureApi(autoLayoutDocument());
  render(<PropertiesHarness api={api} selectedId="frame-1" />);
  await user.clear(screen.getByLabelText('간격'));
  await user.type(screen.getByLabelText('간격'), '24');
  await user.click(screen.getByRole('button', { name: '레이아웃 적용' }));
  expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'setAutoLayout', layout: expect.objectContaining({ gap: 24 }) }), 0);
});

it('creates, instantiates, overrides, and detaches a local component', async () => {
  const api = fixtureApi(componentDocument());
  render(<PropertiesHarness api={api} selectedId="frame-1" />);
  await user.click(screen.getByRole('button', { name: '컴포넌트 만들기' }));
  expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'createComponent' }), 0);
});
```

- [ ] **Step 2: Run property tests and verify RED**

Run: `npm test -- tests/editor/properties.test.tsx`

Expected: FAIL because PropertiesPanel is missing.

- [ ] **Step 3: Implement property groups and semantic actions**

Provide geometry, fill/stroke/opacity/radius, text, Auto layout, child sizing, Component, Prototype, and Inspect groups. Numeric fields reject non-finite input and display service validation errors in Korean. CSS copy uses `inspectNode()` output.

- [ ] **Step 4: Write failing Preview navigation test**

```tsx
it('navigates on click and returns with back', async () => {
  render(<Preview document={prototypeDocument()} startPageId="page-a" onClose={() => {}} />);
  await user.click(screen.getByTestId('preview-hotspot'));
  expect(screen.getByText('결제 완료')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '뒤로' }));
  expect(screen.getByText('상품 상세')).toBeInTheDocument();
});
```

- [ ] **Step 5: Run Preview test and verify RED**

Run: `npm test -- tests/editor/preview.test.tsx`

Expected: FAIL because Preview is missing.

- [ ] **Step 6: Implement read-only Preview and flow controls**

Reuse `NodeView` with selection and pointer gestures disabled. Start from the page flow start or active page, navigate only through whitelisted internal page IDs, and keep a local back stack.

- [ ] **Step 7: Run Task 5 verification and commit**

Run: `npm test -- tests/model tests/editor && npm run typecheck && npm run build`

Expected: all model/editor tests PASS and build exits 0.

Commit: `git commit -am "feat: add layout components and prototype ui"` after adding new files.

### Task 6: Asset Import/Export and Official Figma REST Bridge

**Files:**
- Create: `server/figma.ts`, `server/exporter.ts`, `src/editor/ImportDialog.tsx`, `src/editor/export.ts`
- Modify: `server/app.ts`, `src/editor/App.tsx`, `src/editor/Toolbar.tsx`, `src/styles.css`
- Test: `tests/server/figma.test.ts`, `tests/server/exporter.test.ts`, `tests/server/svg-security.test.ts`, `tests/editor/import.test.tsx`

**Interfaces:**
- Consumes: AssetStore and DocumentService from Task 3.
- Produces: `/api/import/assets`, `/api/import/figma`, `/api/export`, `parseFigmaUrl()`, `importFigmaRender()`, `serializeSvg()`.

- [ ] **Step 1: Write failing SVG security and Figma URL tests**

```ts
it('removes executable and remote SVG content', () => {
  const safe = sanitizeSvg('<svg><script>alert(1)</script><image href="https://evil.test/a.png"/><path onclick="x()" d="M0 0L1 1"/></svg>');
  expect(safe).not.toMatch(/script|onclick|https:/i);
  expect(safe).toContain('<path');
});

it('normalizes a Figma node URL', () => {
  expect(parseFigmaUrl('https://www.figma.com/design/abc123/App?node-id=1-42')).toEqual({ fileKey: 'abc123', nodeId: '1:42', editorType: 'design' });
});
```

- [ ] **Step 2: Run import tests and verify RED**

Run: `npm test -- tests/server/svg-security.test.ts tests/server/figma.test.ts`

Expected: FAIL because sanitizer and Figma bridge do not exist.

- [ ] **Step 3: Implement safe local asset import and proprietary-file recovery**

Accept PNG/JPG/WebP/SVG, inspect magic bytes, sanitize SVG, store via AssetStore, and create an image or SVG node. Detect `.fig`, `.jam`, `.deck` before upload and return `PROPRIETARY_FIGMA_FILE` with the Korean recovery message from the design spec.

- [ ] **Step 4: Implement the non-persistent official Figma render bridge**

Accept `{ url, token, expectedRevision }` over loopback only. Parse allowlisted `figma.com/design|file|board` URLs, call `GET /v1/files/:key/nodes?ids=...` for metadata and `GET /v1/images/:key?ids=...&format=svg` with `X-Figma-Token`. Download the temporary rendered asset immediately, store it locally, create one opaque SVG/image node, and record `sourceUrl`, `fileKey`, `nodeId`, `version`, `fetchedAt`, and `lossWarnings`. Never retain the token after request completion. Map 401/403/404/429 to Korean recovery errors and honor `Retry-After` without automatic busy retry.

- [ ] **Step 5: Write failing serializer/export tests**

```ts
it('serializes canonical geometry without editor overlays', () => {
  const svg = serializeSvg(exportFixture(), { pageId: 'page-1' });
  expect(svg).toContain('viewBox="0 0 390 844"');
  expect(svg).toContain('data-node-id="frame-1"');
  expect(svg).not.toContain('selection-handle');
});
```

- [ ] **Step 6: Implement SVG, PNG, and JPG export**

Serialize supported nodes from the canonical model, inline same-origin assets as data URLs in exported SVG, and rasterize with `sharp` on the local service for PNG/JPG. Store outputs under `workspace-data/exports`, return opaque export IDs and download URLs, and include loss warnings for unsupported effects.

- [ ] **Step 7: Implement ImportDialog and toolbar export UX**

Separate `Figma 링크로 가져오기` and `Figma에서 내보낸 자산 가져오기`. PAT input uses `type=password`, is cleared immediately after submit, and is never stored in React state beyond the active request. Display provenance and loss warnings after import.

- [ ] **Step 8: Run Task 6 verification and commit**

Run: `npm test -- tests/server tests/editor/import.test.tsx && npm run typecheck && npm run build`

Expected: all server/import/export tests PASS and build exits 0.

Commit: `git commit -am "feat: add figma asset interchange"` after adding new files.

### Task 7: External MCP, Integration Verification, and Operator Documentation

**Files:**
- Create: `server/mcpTools.ts`, `server/mcp.ts`, `tests/server/mcp.test.ts`, `tests/integration/golden.test.ts`, `.env.example`
- Modify: `server/app.ts`, `README.md`, `work-log.md`

**Interfaces:**
- Consumes: Local service HTTP contracts from Tasks 3/6.
- Produces: stdio MCP tools/resources, end-to-end golden flow, local run and MCP client configuration docs.

- [ ] **Step 1: Write failing MCP handler tests**

```ts
it('applies MCP commands through the same revisioned HTTP endpoint', async () => {
  const tools = createMcpTools(serviceClient);
  const result = await tools.applyCommands({
    expectedRevision: 0,
    idempotencyKey: 'test-create-1',
    operations: [createRect('mcp-rect')]
  });
  expect(result.revision).toBe(1);
  expect(serviceClient.post).toHaveBeenCalledWith('/api/commands', expect.any(Object));
});

it('never accepts arbitrary paths, URLs, scripts, or raw tokens', async () => {
  await expect(callTool('export_document', { path: 'C:\\outside.svg', format: 'svg' })).rejects.toMatchObject({ code: 'INVALID_TOOL_INPUT' });
});
```

- [ ] **Step 2: Run MCP tests and verify RED**

Run: `npm test -- tests/server/mcp.test.ts`

Expected: FAIL because MCP handlers and server do not exist.

- [ ] **Step 3: Implement MCP tools and resources**

Register:

```text
get_document_summary()
list_nodes(pageId?, parentId?, types?)
get_node(nodeId)
apply_commands(expectedRevision, operations, dryRun?, idempotencyKey?)
export_document(pageId?, nodeIds?, format: svg|png|jpg)
```

Expose `localframe://document/current`, `localframe://pages/{pageId}`, `localframe://nodes/{nodeId}`, and `localframe://exports/{exportId}` resources. MCP calls the loopback service and never falls back to direct file mutation. `dryRun` validates and returns projected changed IDs without committing. Cache idempotency keys for the process lifetime. Do not expose raw-token Figma import over MCP in this MVP.

- [ ] **Step 4: Implement stdio transport without stdout noise**

Use `McpServer` with `StdioServerTransport`; send operational logs to `console.error` only. If the Local Document Service is unavailable, return a structured `SERVICE_UNAVAILABLE` tool error with the required start command.

- [ ] **Step 5: Write and verify the golden integration test**

The test must create a two-page document, create and move a node, undo/redo, apply Auto layout, create/resolve/detach an Instance, import sanitized SVG, export SVG/PNG, apply one MCP command through HTTP, and reload persisted data.

Run: `npm test -- tests/integration/golden.test.ts`

Expected: PASS with no warnings or open handles.

- [ ] **Step 6: Document operation and MCP configuration**

README must include:

```text
npm install
npm run dev
# editor: http://127.0.0.1:5173
# service: http://127.0.0.1:4310
npm test
npm run typecheck
npm run build
npm.cmd --silent run mcp
```

Add a JSON MCP client example that runs `npm.cmd run mcp` in this absolute workspace and state the service prerequisite, local data paths, Figma PAT non-persistence, supported formats, and `.fig/.jam/.deck` limitation.

- [ ] **Step 7: Run full verification and commit**

Run: `npm test && npm run typecheck && npm run build`

Expected: all tests PASS, typecheck has zero errors, Vite and server builds exit 0.

Run an MCP smoke request against `npm.cmd --silent run mcp` and confirm stdout contains JSON-RPC only.

Commit: `git commit -am "feat: add LocalFrame MCP integration"` after adding new files.

---

## Plan Self-Review Result

- 설계의 모든 필수 golden path가 Tasks 1–7 중 하나에 배정됐다.
- `.fig/.jam/.deck` 직접 파싱, collaboration, 고급 vector, variant, Smart Animate는 어떤 task에도 암묵적으로 포함하지 않았다.
- `ProjectDocument`, `DocumentCommand`, `applyCommand`, `DocumentService`, REST revision contract의 이름과 방향을 모든 task에서 일치시켰다.
- UI와 MCP가 별도 저장소를 만들지 않고 Local Document Service만 통과하도록 모든 interface를 고정했다.
- 각 task는 실패 확인과 성공 확인을 분리하고 독립 commit·review가 가능한 단위다.
