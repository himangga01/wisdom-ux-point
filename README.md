# LocalFrame

LocalFrame은 Figma Design의 핵심 UI 설계 흐름을 로컬에서 제공하는 단일 사용자 에디터입니다. React SVG 캔버스, revision 기반 Local Document Service, 외부 stdio MCP가 하나의 canonical 문서를 공유합니다.

## 구현된 핵심 기능

- 페이지 생성·선택·이름 변경·삭제와 페이지별 Prototype 시작 Frame/component/instance 지정
- 무한형 pan/zoom 캔버스, Shift 다중 선택, 그룹 이동·삭제, 레이어 선택·이름·부모·순서·숨김·잠금
- 툴바에서 Frame, Rectangle, Ellipse, Text를 클릭/드래그 생성하고 Image, SVG와 함께 이동·8방향 크기 조절·undo/redo
- 수평/수직 Auto layout, padding·gap·정렬, fixed/hug/fill과 중첩 layout
- 로컬 Component master, master-root 전파와 명시적 Instance root/descendant override, detach
- 지정된 단일 시작 화면을 사용하는 click navigate/back Prototype preview와 Inspect/CSS 복사
- 안전한 SVG·PNG·JPG·WebP import, SVG·PNG·JPG export
- Figma Design/FigJam node URL의 공식 REST render import와 provenance·손실 경고
- 동일 HTTP Command API를 사용하는 조회·편집·export MCP 도구와 문서 리소스

실시간 다중 사용자 협업, 고급 Pen/vector network, variants, Smart Animate, variable modes는 현재 범위가 아닙니다.

## 설치와 실행

Node.js 24 환경에서 다음 명령을 실행합니다.

```powershell
npm install
npm run dev
# editor: http://127.0.0.1:5173
# service: http://127.0.0.1:4310
```

검증과 production build 명령은 다음과 같습니다.

```powershell
npm test
npm run typecheck
npm run build
```

production service는 build 후 `npm start`로 실행할 수 있습니다. 서비스와 editor는 로컬 loopback 주소만 사용합니다.

```powershell
npm run build
npm start
# production editor + service: http://127.0.0.1:4310
```

빌드된 MCP 서버는 TypeScript 런타임 없이 실행할 수 있습니다. 먼저 같은 빌드의 Local Document Service를 `npm start`로 실행합니다.

```powershell
npm run build
npm start
# 다른 프로세스에서
npm.cmd --silent run mcp:prod
```

## 로컬 데이터

서비스의 단일 writer가 프로젝트 루트의 `workspace-data`를 관리합니다.

```text
workspace-data/
├── document.json
├── document.backup.json
├── document.recovery.json
├── document.corrupt-<timestamp>-<id>.json  # 손상 시에만 생성
├── assets/
└── exports/
```

문서 mutation은 candidate를 검증한 뒤 atomic save가 성공해야만 메모리 revision, undo/redo, idempotency, SSE에 공개됩니다. 저장 실패는 `PERSISTENCE_FAILED` 503으로 반환되어 성공으로 오인되지 않습니다. 손상되거나 제한을 초과한 current/backup은 각각 원본 바이트를 quarantine에 보존하고, backup 복구 또는 새 문서 시작 상태와 격리 파일 목록을 `/api/status`에 표시합니다. API에는 절대 경로를 노출하지 않습니다.

문서·backup·복구 metadata·quarantine rename은 파일 fsync 뒤 workspace directory sync까지 끝나야 성공으로 응답합니다. Windows가 directory fsync에 `EPERM`을 반환하는 경우에는 이미 완료된 file fsync를 내구성 경계로 사용합니다. 복구 결정 뒤에는 정확히 `document.json.tmp`, `document.backup.json.tmp`, `document.recovery.json.tmp`인 일반 파일만 정리하며 비슷한 이름의 사용자 파일과 심볼릭 링크는 보존합니다. `/api/status`와 mutation/SSE 응답의 `canUndo`/`canRedo`가 현재 bounded history 상태를 나타냅니다.

canonical 문서는 직렬화 8 MiB, 노드 10,000개, asset metadata 10,000개로 제한됩니다. `.localframe.json` import는 별도 8 MiB+envelope body 경계를 사용하고 command/MCP body는 1,000,000 bytes로 제한합니다. history는 entry 크기를 한 번만 계산하며 최대 100개이면서 합계 64 MiB를 넘지 않습니다. workspace blob 기본 한도는 전체 1 GiB, asset 512 MiB, export 256 MiB/200개입니다. quota 압박 때 검증된 export만 LRU 제거합니다. asset은 current, undo/redo, durable backup, 진행 중 stage/export 어디에서도 참조하지 않을 때만 best-effort GC로 제거됩니다. quota 초과는 `WORKSPACE_QUOTA_EXCEEDED` 507입니다.

Component/Instance 해석은 allocation 전에 반복형 preflight로 확장 occurrence 10,000개와 중첩 깊이 64를 검사합니다. Canvas와 Preview는 렌더할 모든 root를 하나의 aggregate budget으로 먼저 검사하고, 한도를 넘으면 어떤 root도 확장하지 않은 채 모든 root에 bounded fallback 하나를 적용합니다. 한도를 넘은 문서도 저장·로드는 가능하고 Properties는 기존 단일-root typed limit 결과를 유지합니다. export는 더 엄격한 기존 1,000-node 해석 한도를 유지하며, detach와 정상 범위 override는 같은 stack-safe resolver를 사용합니다. 9,999-node component measurement dependency도 layout/service에서 반복형 postorder로 처리합니다.

asset은 SHA-256 ID로 중복 제거하고 읽기·동일 해시 재사용 때 내용을 다시 검증합니다. export도 format+bytes 해시를 읽기와 쓰기 양쪽에서 확인하며, 임의 경로가 아닌 `workspace-data/exports`에만 저장합니다. raw `POST /api/assets`는 지원하지 않고 revisioned `/api/import/assets`만 사용합니다. 이 폴더는 로컬 작업 데이터이므로 필요한 경우 별도로 백업하세요.

서비스 시작 시 5분보다 오래된 자산/export 원자 저장 임시 파일을 정리합니다. LocalFrame의 정확한 hash·확장자·UUID 패턴과 일치하는 일반 파일만 대상으로 하며, 최근 파일·심볼릭 링크·임의 사용자 파일은 건드리지 않습니다.

서버는 요청 수락 전에 current 및 유효한 backup 문서가 참조하지 않는 자산을 정리합니다. directory setup, temp cleanup, repository open, 초기 GC/lease cleanup, listen은 기본 10초의 단일 monotonic startup deadline을 공유합니다. 실패나 timeout은 phase가 포함된 오류와 함께 생성된 service/server를 역순 정리하고 listen하지 않습니다. 종료 시에는 신규 HTTP 수락을 먼저 중지하고 SSE를 닫은 다음 진행 중 요청과 asset lease 정리를 기다린 뒤 문서 서비스를 닫습니다. HTTP drain, handler drain, asset cleanup, service close는 기본 5초의 단일 monotonic attempt budget을 공유하며, 초과하면 실패 phase가 포함된 shutdown 오류를 반환합니다. 이때 durable 작업이 아직 끝나지 않았다면 문서 서비스를 무기한 기다리지 않으며, 작업이 끝난 뒤 `close()`를 다시 호출하면 새 budget으로 남은 cleanup과 service close를 이어서 완료합니다. 다음 시작의 strict 정리는 비정상 종료에 남은 orphan도 다시 회수합니다.

SSE client가 backpressure를 알리면 커밋별 frame을 쌓지 않고 최신 revision 하나만 보류합니다. `drain`에서 최신 frame을 재개하며, pending frame 크기 또는 blocked 시간 한도를 넘긴 client는 닫힙니다. 동시 SSE 연결은 기본 32개(설정 가능, 최대 256개)이며, 초과 연결은 event-stream header를 보내기 전에 `SSE_CAPACITY_EXCEEDED` 503으로 거부됩니다. 예상하지 못한 HTTP 500은 body·token·asset bytes 없이 method, route, status, stack frame, request ID만 logger에 남기고 같은 request ID를 응답 header/body에 돌려줍니다.

격리 파일 사용량은 `/api/status`의 `recovery.quarantineCount`와 `recovery.quarantineBytes`로 관찰할 수 있습니다. 이름이 정확히 `document.corrupt-<timestamp>-<id>.json`인 일반 파일만 오래된 순서대로 정리하며 최신 복구 사건의 파일은 primary 우선 최대 2개까지 보호합니다. 기본 보존 한도는 20개 또는 총 128 MiB이고, 다른 사용자 파일·디렉터리·심볼릭 링크는 삭제하지 않습니다.

## Figma와 파일 교환

- 로컬 import: SVG, PNG, JPG/JPEG, WebP
- 로컬 export: SVG, PNG, JPG
- Figma link import: `figma.com/design`, `figma.com/file`, `figma.com/board`의 node URL
- LocalFrame JSON: 엄격한 `localframe-document` v1 canonical 문서의 가져오기·내보내기와 revision 기반 원자적 교체

Figma link import의 Personal Access Token은 요청 메모리에서만 사용하고 문서, 브라우저 저장소, 로그, MCP 응답에 저장하지 않습니다. 가져온 Figma 노드는 편집 가능한 원본 tree가 아니라 공식 REST API가 반환한 안전한 렌더 asset이며, provenance와 손실 경고를 함께 기록합니다.

툴바의 JSON 내보내기와 가져오기 대화상자로 `.localframe.json` 프로젝트를 교환할 수 있습니다. 문서가 로컬 asset을 참조하면 함께 복사해야 할 `workspace-data/assets` 경로를 경고로 안내하며, 절대 경로나 상위 경로를 포함한 안전하지 않은 asset 참조는 거부합니다.

900px 이하의 Properties와 640px 이하의 Layers는 서로 배타적인 modal drawer로 동작합니다. 열리면 내부로 focus를 옮기고 Tab을 가두며, Escape로 닫고 툴바 trigger에 focus를 되돌립니다. 내보내기 menu는 click/Enter/Space로 첫 enabled 항목에 진입하고 Arrow/Home/End, Escape, Tab/Shift+Tab을 지원합니다. 캔버스의 숨은 keyboard 안내는 이동, Shift 10px step, Delete/Backspace, resize handle 조작을 함께 설명합니다.

`.fig`, `.jam`, `.deck`은 Figma의 비공개 파일 형식이므로 직접 파싱하지 않습니다. 해당 파일은 Figma에서 연 뒤 SVG/PNG/JPG로 export하거나, node URL과 일회성 PAT로 가져오세요.

## 외부 MCP 연결

MCP를 사용하기 전에 Local Document Service가 `http://127.0.0.1:4310`에서 실행 중이어야 합니다.

```powershell
npm run dev
# 별도 MCP client가 다음 명령을 실행
npm.cmd --silent run mcp
```

Windows MCP client 설정 예시입니다. `cwd`는 이 로컬 workspace의 절대 경로입니다.

개발 service(`npm run dev`)와 TypeScript MCP entry 설정:

```json
{
  "mcpServers": {
    "localframe": {
      "command": "npm.cmd",
      "args": ["--silent", "run", "mcp"],
      "cwd": "C:\\Users\\루루체\\Documents\\아이디어 1",
      "env": {
        "LOCALFRAME_SERVICE_URL": "http://127.0.0.1:4310"
      }
    }
  }
}
```

production build에서는 먼저 `npm start`를 실행하고 다음처럼 빌드된 MCP entry를 사용합니다. 연결 실패 안내도 `npm start`를 제시하며 `tsx`에 의존하지 않습니다.

```json
{
  "mcpServers": {
    "localframe-production": {
      "command": "npm.cmd",
      "args": ["--silent", "run", "mcp:prod"],
      "cwd": "C:\\Users\\루루체\\Documents\\아이디어 1",
      "env": {
        "LOCALFRAME_SERVICE_URL": "http://127.0.0.1:4310"
      }
    }
  }
}
```

제공 도구:

- `get_document_summary()`
- `list_nodes({ pageId?, parentId?, types?, limit?, cursor? })`
- `get_node({ nodeId })`
- `apply_commands({ expectedRevision, operations, dryRun?, idempotencyKey? })`
- `export_document({ pageId?, nodeIds?, format })`

제공 리소스:

- `localframe://document/current`
- `localframe://pages/{pageId}`
- `localframe://nodes/{nodeId}`
- `localframe://exports/{exportId}`

MCP는 임의 파일 경로·URL fetch·script·raw token 입력을 받지 않으며, 직접 파일을 수정하지 않습니다. 모든 mutation은 service의 revision/validation/history 경계를 통과합니다. 서비스가 실행되지 않았으면 `SERVICE_UNAVAILABLE`과 실행 entry에 맞는 시작 명령을 구조화해 반환합니다. Figma PAT import는 MCP에 노출하지 않습니다. 리소스 조회 실패는 성공한 JSON content가 아니라 MCP protocol error이며, safe code/details를 보존합니다. export의 `INVALID_EXPORT`, `EXPORT_LIMIT_EXCEEDED`, `EXPORT_TOO_LARGE`, `EXPORT_NOT_FOUND`, `EXPORT_ABORTED`도 top-level tool error code로 유지됩니다.

서비스는 Host/Origin allowlist를 JSON body와 multipart parsing보다 먼저 검사합니다. 브라우저 Origin은 configured editor origin과 정확히 일치해야 하며, originless MCP 요청은 loopback socket, 허용 Host, 내부 고정 `X-LocalFrame-Client: mcp` 헤더를 모두 만족해야 합니다. public MCP `list_nodes`는 canonical `pageOrder → rootIds → children` 순서로 페이지당 최대 500개를 반환하고, 더 있으면 revision/filter-bound opaque `nextCursor`를 제공합니다. `limit`은 1–500이며 stale·변조·filter 불일치 cursor는 `INVALID_MCP_CURSOR`입니다. resource discovery는 한 번의 `/api/mcp/resources/list` snapshot 호출로 current document, pages, nodes 순서의 descriptor를 최대 500개 반환합니다. opaque cursor는 revision/checksum과 section/source index에 묶여 이전 page descriptor prefix를 다시 훑지 않으며, 페이지 사이 mutation은 top-level `STALE_MCP_RESOURCE_CURSOR`를 반환합니다. 빈 page가 많아도 summary 전체를 다시 직렬화하지 않으며, resource template/direct read와 `list_nodes` pagination은 독립적으로 유지됩니다. projection 자체는 최대 8 MiB입니다.

## 프로젝트 문서

- [핵심 설계](docs/superpowers/specs/2026-07-16-localframe-core-design.md)
- [구현 계획](docs/superpowers/plans/2026-07-16-localframe-core.md)
- [작업 기록](work-log.md)

LocalFrame은 Figma, Inc.와 관련이 없으며 Figma의 상표·비공개 파일 형식을 복제하지 않습니다.
