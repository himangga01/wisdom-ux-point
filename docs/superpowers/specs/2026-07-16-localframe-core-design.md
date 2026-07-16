# LocalFrame 핵심 디자인 서비스 설계

## 1. 목표

LocalFrame은 Figma Design의 핵심 작업 흐름을 로컬에서 제공하는 단일 사용자 UI 디자인 에디터다. 사용자는 화면을 Frame으로 구성하고, 기본 도형·텍스트·이미지를 배치하고, Auto layout과 Component로 반복 구조를 관리하고, 간단한 Prototype을 실행한 뒤 SVG·PNG·JPG 또는 LocalFrame JSON으로 결과를 교환할 수 있다. 외부 AI와 자동화 도구는 MCP를 통해 UI와 동일한 문서 명령을 실행한다.

이 프로젝트는 Figma, Inc.와 무관한 독립 구현이다. Figma의 상표·브랜드·비공개 파일 형식을 복제하지 않고, 공개 문서와 공식 API가 허용하는 상호운용 경로만 사용한다.

## 2. 현재 Figma 기능 검토와 범위 결정

2026-07-16 기준 공식 문서에서 확인한 Figma Design의 중심 구조는 레이어 트리, 캔버스, 속성 패널, Frame, Auto layout, Component·Instance, Variable·Style, Prototype, Dev Mode, 협업, Plugin·REST API, MCP다. Frame은 중첩·clip·constraints·Auto layout·Prototype의 기반이고, Auto layout은 방향·간격·패딩·정렬과 반응형 크기 규칙을 제공한다. Component는 main-instance 연결과 변경 전파를, Prototype은 Frame 사이 흐름을 제공한다. [Frames](https://help.figma.com/hc/en-us/articles/360041539473-Frames-in-Figma-Design), [Auto layout](https://help.figma.com/hc/en-us/articles/360040451373-Explore-auto-layout-properties), [Components](https://help.figma.com/hc/en-us/articles/360038665934-Edit-main-components), [Prototyping](https://help.figma.com/hc/en-us/articles/360040314193-Guide-to-prototyping-in-Figma)

MVP 우선순위:

| 분류 | 포함 범위 |
|---|---|
| 필수 | 로컬 문서 저장·복구, 페이지, 무한 캔버스 pan/zoom, 레이어 트리, Rectangle·Ellipse·Text·Image·SVG·Frame, 선택·이동·크기 조절, z-order, hide/lock, undo/redo |
| 필수 | H/V Auto layout, 중첩, padding·gap·alignment, fixed/hug/fill 크기 규칙 |
| 필수 | Component master, Instance, master 변경 전파, text/fill override, detach |
| 필수 | LocalFrame JSON, SVG·PNG·JPG import, SVG·PNG export, Figma URL의 공식 REST 렌더 import |
| 필수 | 동일 Command API를 사용하는 로컬 MCP 조회·편집·내보내기 |
| 얇게 포함 | 시작 Frame, click→navigate, back, Preview; 선택 노드 Inspect와 CSS 복사 |
| 제외 | 실시간 협업·댓글·권한, 고급 Pen·vector network·boolean, Auto layout grid·wrap, variants·slot·cross-file library, variable modes, Smart Animate·overlay·조건식, 전체 Dev Mode, Plugin sandbox |

협업은 Figma 전체 제품에서는 핵심이지만 로컬 단일 사용자 목적과 충돌하므로 제외한다. 반면 MCP는 Figma 공식 MCP가 design context와 canvas write를 제공한다는 현재 방향을 반영하되, LocalFrame 자체 문서만 다루는 독립 stdio 서버로 구현한다. [Figma MCP 소개](https://developers.figma.com/docs/figma-mcp-server/), [Figma MCP 도구](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/)

## 3. 검토한 구현 접근

### A. React SVG + 독립 문서 모델 — 채택

SVG DOM을 캔버스 투영으로 사용한다. 레이어 순서는 DOM 순서와 일치하고 pointer event로 선택할 수 있다. 동일한 geometry serializer로 화면과 SVG export를 만들 수 있어 초기 호환성 오류가 적다. 목표 문서를 500개 노드 이하로 제한한다. 단점은 고급 transform, 수천 노드, 복잡한 vector network 성능이지만 MVP 제외 범위다.

### B. React-Konva + 독립 문서 모델

Transformer, hit test, raster export가 강하다. 그러나 SVG export를 별도로 구현하고 두 renderer의 결과를 맞춰야 한다. 대형 문서가 실제 병목으로 확인될 때 `RendererAdapter` 뒤의 후속 교체 후보로 남긴다.

### C. Fabric.js 또는 tldraw 기반

초기 선택·변형 기능은 빠르지만 library object와 domain model의 양방향 동기화가 생기고, Figma식 Auto layout·Component·MCP 의미 모델이 라이브러리 상태에 묶인다. 이번 장기 구조에는 부적합하다.

## 4. 시스템 구조

```text
React SVG Editor ── HTTP + SSE ──┐
                                 ├─ Local Document Service
MCP stdio Adapter ──── HTTP ─────┘   ├─ command reducer + history
                                     ├─ document.json + backup
                                     ├─ assets/
                                     └─ exports/
```

브라우저와 MCP는 파일을 직접 수정하지 않는다. Local Document Service가 유일한 writer이며 모든 변경을 검증된 Command transaction으로 적용한다. 각 mutation은 `expectedRevision`을 받고, 성공 시 새 revision과 changed node ID를 반환한다. UI gesture는 pointer 이동 중 local preview만 갱신하고 pointer up에 하나의 command로 커밋한다.

클라이언트 전용 상태는 선택, 도구, viewport, drag preview, Preview의 현재 page다. 영구 문서, undo/redo history, asset, revision은 서비스가 소유한다. SSE는 revision 변경만 알리고 클라이언트가 문서를 재조회한다.

## 5. 문서 모델

`ProjectDocument`는 다음 불변식을 가진 버전형 JSON이다.

- `schemaVersion`, `revision`, `id`, `name`, `activePageId`
- `pages: Record<PageId, Page>`와 각 Page의 `rootIds`
- `nodes: Record<NodeId, SceneNode>`
- 모든 node는 stable ID, `parentId`, `children`, `visible`, `locked`, `opacity`, transform, style을 가진다.
- node 종류는 `frame`, `rect`, `ellipse`, `text`, `image`, `svg`, `component`, `instance`다.
- 자식 배열이 z-order의 유일한 진실이다.
- cycle, dangling parent/child, 존재하지 않는 component 참조를 거부한다.
- unknown future field는 import provenance의 `source` 안에서 보존하고 편집 모델에 섞지 않는다.

Command union은 `createNode`, `updateNode`, `deleteNodes`, `reparentNode`, `reorderNode`, `setAutoLayout`, `createComponent`, `createInstance`, `detachInstance`, `setPrototypeInteraction`, `importAsset`, `batch`다. `batch`는 여러 작업을 하나의 revision과 undo entry로 묶는다.

## 6. 에디터 동작

### 캔버스와 레이어

- 휠 zoom, Space/중간 버튼 pan, fit-to-selection을 제공한다.
- 단일 선택과 Shift 다중 선택을 제공한다. 단일 선택은 이동·8방향 resize, 다중 선택은 이동·삭제만 지원한다.
- 회전, snapping, guides, marquee, 깊은 회전 좌표계는 제외한다.
- Layers에서 rename, 선택, show/hide, lock, 위/아래 reorder, page 전환을 제공한다.
- Frame은 child clipping과 배경을 제공한다. child 위치는 parent-local 좌표다.

### Auto layout

- Frame·Component에 `direction: horizontal|vertical`, 4방향 padding, gap, main/cross alignment를 적용한다.
- 자식의 축별 sizing은 `fixed|hug|fill`이다.
- nested Auto layout을 허용하며 leaf부터 deterministic하게 측정한다.
- 텍스트 측정은 브라우저 canvas의 현재 font metric을 사용하고, font가 없으면 system sans fallback과 경고를 표시한다.
- wrap, grid, absolute child, min/max constraint는 제외한다.

### Component

- 선택한 Frame을 Component master로 전환한다.
- Instance는 master ID와 local overrides를 저장한다.
- master의 child geometry·style·text 변경은 instance 렌더링에 전파된다.
- instance는 text와 fill override를 지원하고 detach 시 현재 계산 결과를 일반 Frame tree로 materialize한다.
- variant, slot, nested instance, cross-file library는 제외한다.

### Prototype와 Inspect

- Frame을 flow 시작점으로 지정한다.
- node 한 개당 `onClick → navigateTo(pageId)` 하나를 설정한다.
- Preview는 동일 renderer를 read-only로 사용하고 navigation stack의 back을 지원한다.
- Inspect는 type/id/name, x/y/w/h, fill/stroke, typography, Auto layout, Component source를 표시하고 CSS를 복사한다.

## 7. Figma 교환과 파일 호환성

Figma는 `.fig`, `.jam`, `.deck`을 proprietary이며 변경 가능하다고 명시하고 제3자 도구에는 공식 API 사용을 권고한다. 따라서 직접 파싱·생성하지 않는다. 해당 파일을 drop하면 크래시하지 않고 Figma에서 다시 열어 SVG/PNG/JPG로 export하거나 file/node URL을 붙여넣으라는 복구 안내를 표시한다. [Figma 로컬 사본 안내](https://help.figma.com/hc/en-us/articles/8403626871063-Save-a-local-copy-of-files)

| 입력 | 동작 | 보존 수준 |
|---|---|---|
| `.localframe.json` | 전체 문서 검증·migration 후 열기 | 구조 보존 |
| SVG | script, event handler, `foreignObject`, 외부 URL 제거 후 opaque SVG asset 또는 지원 primitive | 시각 중심 |
| PNG/JPG/WebP | MIME·크기 검증 후 content-addressed asset | 시각 중심 |
| Figma Design/FigJam URL | file key/node ID를 해석하고 공식 REST Files/Images API로 SVG 또는 PNG 렌더 import | 시각 중심, provenance·loss warning 포함 |
| `.fig/.jam/.deck` | 미지원 안내와 공식 복구 경로 | 없음 |

Figma URL import는 사용자가 PAT를 매번 입력하는 비영속 세션 방식이다. 토큰은 요청 메모리에서만 사용하고 문서, 로그, localStorage, MCP 응답에 저장하지 않는다. REST의 `GET file/nodes`와 `GET images`를 사용하며 Figma의 scope·rate limit·권한 오류를 그대로 존중한다. URL import는 editable Figma round-trip을 약속하지 않는다. [Files API](https://developers.figma.com/docs/rest-api/file-endpoints/), [인증](https://developers.figma.com/docs/rest-api/authentication/)

Export는 현재 page/선택을 SVG로 serialize하고, SVG를 같은 origin canvas에서 rasterize해 PNG를 만든다. LocalFrame JSON에는 asset 상대 경로와 provenance를 포함한다. Figma 공식 정적 export 형식인 PNG/JPG/SVG/PDF 중 MVP는 PNG/JPG/SVG 입력과 PNG/SVG 출력을 우선한다. [Figma export 형식](https://help.figma.com/hc/en-us/articles/13402894554519-Export-formats-and-settings)

## 8. 외부 MCP

stdio MCP는 로컬 서비스의 HTTP client이며 자체 파일 writer가 아니다. stdout에는 JSON-RPC만 쓰고 log는 stderr로 보낸다.

Tools:

- `get_document_summary()`
- `list_nodes({ pageId?, parentId?, types? })`
- `get_node({ nodeId })`
- `apply_commands({ expectedRevision, operations, dryRun?, idempotencyKey? })`
- `export_document({ pageId?, nodeIds?, format: "svg"|"png" })`
- `import_figma_node({ url, token })` — token은 한 호출에서만 사용하고 결과에 포함하지 않는다.

Resources:

- `localframe://document/current`
- `localframe://pages/{pageId}`
- `localframe://nodes/{nodeId}`
- `localframe://exports/{exportId}`

`apply_commands`는 command allowlist와 Zod schema를 사용하고 arbitrary JavaScript, arbitrary path, arbitrary URL fetch를 금지한다. Export 경로는 workspace의 `workspace-data/exports` 내부로 제한한다.

## 9. 저장·보안·오류 처리

- command 성공 후 debounce 저장하되 응답 전 in-memory revision을 확정한다.
- 같은 디렉터리의 temp file에 기록하고 atomic replace하며 마지막 정상본 backup을 유지한다.
- 시작 시 현재 파일이 잘렸거나 schema validation에 실패하면 backup을 복원한다.
- asset은 SHA-256 파일명으로 중복 제거하고 MIME sniffing, 10MB 제한, SVG sanitization을 적용한다.
- service는 `127.0.0.1`에만 bind하고 허용된 editor origin만 받는다.
- revision mismatch는 409와 current revision을 반환한다.
- import 손실은 조용히 숨기지 않고 node provenance의 `lossWarnings`와 UI toast에 표시한다.
- Figma 401/403/404/429는 인증·권한·주소·rate limit별 한국어 복구 안내로 매핑한다.

## 10. 테스트와 완료 기준

순수 model/reducer/layout 테스트를 우선하고 screenshot 테스트는 smoke 수준으로 제한한다.

- schema migration, parent-child reachability, cycle, dangling reference
- create/update/delete/reparent/reorder/batch와 revision conflict
- 한 gesture 한 history, undo 이후 새 command가 redo 삭제
- H/V, padding, gap, alignment, nested fixed/hug/fill geometry
- master 변경 전파, override, detach, cycle 차단
- 악성 SVG fixture, MIME·size 제한, export serializer
- atomic save/reload, 잘린 JSON backup 복원
- Figma URL parsing, REST error mapping, token 비저장
- MCP tool schema, stdout 오염 방지, HTTP service failure
- UI smoke: create→drag→undo→reload, import→export, preview navigation

완료 판정은 다음 golden path로 한다.

1. 두 페이지 문서를 만들고 재시작 후 복원한다.
2. Rect·Text·Image·SVG·Frame을 만들고 Layers에서 reorder·hide·lock한다.
3. 한 번 drag/resize하고 undo/redo한다.
4. H/V nested Auto layout에서 fixed/hug/fill이 재계산된다.
5. Component master 수정이 Instance에 전파되고 override·detach가 동작한다.
6. SVG·PNG·JPG를 import하고 SVG·PNG를 export한다.
7. `.fig` drop이 안전한 복구 안내를 표시한다.
8. Figma node URL을 공식 API로 가져오고 손실 경고를 본다.
9. Preview에서 click으로 page를 이동하고 back한다.
10. MCP가 노드를 조회·batch 편집·export하고 열린 editor가 SSE로 갱신된다.

## 11. 에이전트 토론 결론

세 조사자는 UI layout 중심 범위, proprietary `.fig` 미파싱, 단일 writer·Command API, MCP의 얇은 adapter 원칙에 합의했다. 쟁점은 Konva 대 SVG와 Auto layout 깊이였다. 메인 판단은 이번 목표가 500노드 이하 UI 화면이고 SVG export가 필수이므로 React SVG를 선택했다. Auto layout의 `hug/fill`과 Component 전파를 빼면 Figma형 제품의 핵심 체감이 사라진다는 제품 비판을 받아들여 포함하되, 고급 transform·협업·vector 편집을 제외해 비용을 상쇄한다.
