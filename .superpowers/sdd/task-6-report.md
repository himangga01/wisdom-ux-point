# Task 6 구현 보고서

## 결과

- PNG/JPG/WebP/SVG 로컬 자산을 magic-byte 검증 후 content-addressed 저장하고, SVG는 실행 코드·외부 참조를 제거한 뒤 canonical `registerAsset + createNode` batch로 한 revision에 등록한다.
- `.fig`, `.jam`, `.deck`은 브라우저 선택 단계와 서버 단계에서 `PROPRIETARY_FIGMA_FILE` 및 한국어 복구 안내로 차단한다.
- `figma.com/design|file|board` node URL만 허용하고 공식 Files/Images REST API 렌더를 가져온다. PAT는 공식 API 요청 헤더에서만 사용하며 렌더 다운로드에는 전달하지 않고, 결과·문서·저장 JSON에 포함하지 않는다.
- Figma 401/403/404/429를 한국어 복구 오류로 매핑하고 429 `Retry-After`를 응답 헤더와 JSON에 전달하며 자동 재시도하지 않는다.
- import provenance와 `lossWarnings`를 canonical node schema에 보존한다. Figma 렌더는 편집 가능한 왕복이 아닌 opaque asset임을 명시한다.
- canonical model 전용 SVG serializer와 `sharp` 기반 PNG/JPG export를 추가했다. 등록 asset은 data URL로 inline되며 결과는 `workspace-data/exports` 아래 opaque ID로만 조회한다.
- `ImportDialog`, PAT password 입력, 로컬 자산 선택, provenance/손실 경고, toolbar SVG/PNG/JPG export와 download UX를 추가했다.

## RED 근거

1. `npm.cmd test -- tests/server/svg-security.test.ts tests/server/figma.test.ts`
   - `server/figma.ts` 부재와 공개 `sanitizeSvg()` 부재로 2 files failed.
2. `npm.cmd test -- tests/server/figma.test.ts`
   - import route 404, `importFigmaRender()` 부재로 9 tests failed.
3. `npm.cmd test -- tests/server/exporter.test.ts`
   - `server/exporter.ts` 부재로 suite failed.
4. `npm.cmd test -- tests/editor/import.test.tsx`
   - `src/editor/ImportDialog.tsx` 부재로 suite failed.
5. 보안 후속 RED
   - credential/비표준 port Figma URL, generic MIME SVG, provenance query secret, embedded SVG data image에서 5 tests failed.
   - 429 API 테스트는 `Retry-After` header 부재로 1 test failed.

## GREEN 근거

- import/security 집중: Figma/SVG/asset suites 31 tests passed 및 exporter 8 tests passed.
- `npm.cmd test -- tests/server tests/editor/import.test.tsx`: 13 files, 125 tests passed.
- `npm.cmd test -- tests/editor`: 7 files, 58 tests passed.
- `npm.cmd test`: 25 files, 248 tests passed.
- `npm.cmd run typecheck`: app/server TypeScript exit 0.
- `npm.cmd run build`: TypeScript build, Vite production build, server build exit 0.
- `git diff --check`: exit 0.

## 보안 확인

- 허용 Figma URL: HTTPS, 기본 port, credential 없음, `figma.com`/`www.figma.com`, `design|file|board`, 유효 node-id.
- provenance source URL은 `node-id` 외 query와 fragment를 제거해 URL 내 secret을 저장하지 않는다.
- PAT가 result, in-memory document snapshot, persisted JSON, API error body에 남지 않는 회귀 테스트가 있다.
- local/remote SVG script, event handler, `foreignObject`, CSS escape URL, remote image를 제거한다. 안전한 fragment reference와 PNG/JPEG/WebP data image만 허용한다.
- export ID는 `[a-f0-9]{32}`만 허용하고 경로를 고정된 exports directory 내부로 재검증한다.

## 제한 및 우려

- 실제 Figma 네트워크 호출은 PAT가 필요한 외부 상태이므로 mock REST 응답으로 검증했다.
- Figma import는 공식 정적 SVG 렌더 한 장이며 편집 가능한 Figma layer round-trip이 아니다.
- MCP 노출은 Task 6 범위에서 의도적으로 추가하지 않았다.

## 리뷰 보완 (2026-07-16)

- Figma 렌더 다운로드를 고정 공식 호스트 allowlist, HTTPS/기본 포트, 매 redirect 재검증, 공개 DNS 주소 검증, redirect 3회 제한, 응답 크기 제한, 요청 취소 및 15초 기본 timeout으로 강화했다. PAT는 계속 `api.figma.com` JSON 요청에만 전달된다.
- Figma JSON 응답도 5MB로 제한하고 transport, timeout, 비정상 JSON, 과대 응답을 구분된 한국어 오류 코드로 매핑했다. `Retry-After`는 초와 HTTP-date를 모두 초 단위로 정규화한다.
- revision/page preflight를 파일 처리와 PAT/network 사용 전에 수행한다. content-addressed blob staging은 신규 생성 여부를 기록하며, 이후 어느 단계에서든 실패하면 문서가 참조하지 않는 신규 blob만 rollback한다.
- 저장 직전 sanitize된 SVG byte 크기를 다시 검사한다. `sanitizeSvgDetailed()`가 script/style/foreignObject/event handler/remote reference/unsafe CSS/unsupported element 제거 이유를 구조적으로 반환하며 local/Figma import 경고에 사용된다.
- 공개 command API에서는 직접/중첩 `registerAsset`를 거부한다. 내부 등록도 64자리 소문자 SHA-256 ID, MIME-확장자 일치, 0~10MB 정수 크기, 정확한 `assets/<id>.<ext>` 경로만 허용한다.
- export는 선택 노드의 페이지 소속과 최소 root 집합을 검증하고, 조상 transform/회전, stroke, 투명 컨테이너, unclipped child, clip semantics를 반영해 visual bounds를 계산한다. resolved node 1,000개, 8,192px 축, 32M pixels, embedded data 40MB, 결과 50MB 제한을 Sharp 호출 전에 적용한다.
- PNG/JPG rasterization 및 JPG 흰 배경 합성 경고를 결과에 포함하고 App에서 표시한다. 모바일에서도 모든 형식을 선택할 수 있는 compact export menu로 교체했다.
- import dialog에 focus trap, opener focus 복구, Escape/명시적 취소, pending 요청 `AbortController` 취소를 추가했다. HTTP client는 abort/network/invalid JSON을 typed `ApiError`로 반환한다.

### 보완 RED/GREEN 근거

- SSRF/transport RED: arbitrary/private render host, redirect escape, transport/timeout/invalid JSON 테스트 5개 실패 후 통과.
- preflight/staging RED: stale revision/page, forced command failure rollback, public `registerAsset`, sanitize 후 10MB 재검사 테스트 실패 후 통과.
- export RED: cross-page 선택, duplicate descendant root, ancestor rotation, stroke/unclipped/clip bounds, 과대 dimension/embedded data, conversion warning 테스트 7개 실패 후 통과.
- UI RED: focus trap/복구, pending abort, typed transport error, compact export menu 및 App warning 표시 테스트 5개 실패 후 통과.
- 최종 `npm.cmd test`: 25 files, 280 tests passed.
- 최종 `npm.cmd run typecheck`: app/server TypeScript exit 0.
- 최종 `npm.cmd run build`: TypeScript build, Vite production build, server build exit 0.
- 최종 `git diff --check`: exit 0.

## 2차 리뷰 보완 (2026-07-16)

- export embedded-data 예산을 고유 asset 수가 아니라 resolved tree에서 실제 직렬화되는 참조 횟수로 계산한다. 동일한 대형 asset을 반복 배치해도 40MB 제한을 우회하지 못한다.
- rotated frame의 clip은 자식 bounds를 frame-local 좌표에서 먼저 자른 뒤 조상 회전을 적용해, 회전된 clip AABB 때문에 생기던 불필요한 여백을 제거했다.
- `AssetStore`에 hash별 비동기 mutex와 stage lease를 추가했다. 같은 hash의 생성 stage가 rollback되어도 동시 follower가 commit/rollback 결정을 마칠 때까지 blob을 삭제하지 않는다.
- local/Figma import는 request/response close signal을 관찰한다. stage 전, stage 직후, backing read 후 canonical execute 직전에 취소를 확인하고 신규 blob을 rollback하며, 성공 시 stage lease를 명시적으로 commit한다.
- Figma render host DNS lookup을 abort signal과 명시적으로 race시켜 resolver가 멈춰도 network timeout 안에 `FIGMA_TIMEOUT`으로 종료한다.
- HTTP client는 fetch뿐 아니라 `response.json()` body read 중 abort도 `REQUEST_ABORTED` typed error로 매핑한다.
- SVG allowlist가 제거한 unsupported attribute를 `unsupported-attribute` 구조화 reason으로 보고한다. export가 unsafe fill/stroke paint를 `none`으로 치환할 때도 실제 loss warning을 반환한다.
- Asset/Export 오류 메시지를 typed code와 함께 한국어 복구 안내로 정리했다.
- export popup을 ARIA `menu`/`menuitem` 의미에 맞추고 ArrowUp/ArrowDown/Home/End/Escape 키보드 이동과 trigger focus 복구를 추가했다.

### 2차 보완 RED/GREEN 근거

- repeated asset budget와 rotated clip bounds 테스트 2개가 기존 구현에서 실패한 뒤 통과했다.
- same-hash concurrent stage rollback 테스트가 조기 unlink를 재현한 뒤 hash lease 구현으로 통과했다.
- staged Figma abort, stalled DNS, local request close, client body-read abort 테스트가 각각 기존 commit/대기/오분류를 재현한 뒤 통과했다.
- unsupported attribute, unsafe paint warning, 한국어 Asset/Export recovery, ARIA menu keyboard 테스트가 RED 후 통과했다.
- Task 6 집중 회귀: 5 files, 79 tests passed.
- 전체 workspace 회귀: 29 files, 365 tests passed.
- `npm.cmd run typecheck`: app/server TypeScript exit 0.
- `npm.cmd run build`: TypeScript/Vite/server production build exit 0.
- `git diff --check`: exit 0.

## 3차 리뷰 보완 (2026-07-16)

- `AssetStore` stage lease에 committed 상태를 보존해, 동일 hash follower가 먼저 commit하고 creator가 나중에 rollback하는 순서에서도 blob을 삭제하지 않는다. creator rollback이 먼저인 반대 순서도 계속 보존한다.
- `DocumentService.execute()`가 선택적 abort signal을 serialized mutation 내부에서 확인하고, projection 뒤 비동기 commit barrier에서 다시 확인한다. queue 대기 중 또는 projection 시작 뒤 취소된 import는 document/history/persistence를 commit하지 않는다.
- local asset import와 Figma render import가 request signal을 canonical execute까지 전달한다. commit barrier에서 취소되면 기존 catch 경로가 staged blob lease를 rollback한다.
- export asset-reference 예산과 unsafe-paint 탐색이 SVG serializer와 동일하게 hidden node에서 subtree 전체를 prune한다. 보이지 않는 대형 asset은 40MB 예산을 소모하거나 read되지 않고, 보이지 않는 unsafe paint는 loss warning을 만들지 않는다.
- Figma 테스트 harness가 각 `DocumentService`를 workspace 삭제 전에 close해 delayed persistence와 임시 디렉터리 cleanup 경합을 제거했다.

### 3차 보완 RED/GREEN 근거

- follower-first commit/creator-later rollback 회귀는 기존 구현에서 creator rollback이 `true`를 반환하며 blob을 삭제한 뒤, committed lease 상태 추가 후 양방향 ordering 테스트가 통과했다.
- queue 대기 중 abort와 projection 중 abort 회귀는 기존 구현에서 revision 2/1로 각각 commit된 뒤, signal-aware commit barrier 추가 후 document revision/history가 그대로 유지되며 통과했다.
- Figma commit-barrier abort 회귀는 document revision 0, undo history 없음, staged asset directory 비어 있음을 함께 확인했다.
- hidden unsafe paint와 hidden repeated 8MB asset 회귀는 기존 구현에서 warning/`EXPORT_LIMIT_EXCEEDED`를 재현한 뒤 subtree prune 추가 후 통과했다.
- Task 6 집중 회귀: 4 files, 89 tests passed.
- 전체 workspace 회귀: 29 files, 377 tests passed.
- `npm.cmd run typecheck`: app/server TypeScript exit 0.
- `npm.cmd run build`: TypeScript/Vite/server production build exit 0.
- `git diff --check`: exit 0.
