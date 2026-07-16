# Work Log

- Extra Critical Review Round 1의 16개 accepted finding을 strict RED/GREEN으로 닫았다. 페이지별 시작 screen과 단일-root preview, instance root override 전파, rotated-parent 생성 preview, 320–390px Layers drawer, authoritative history capability, deterministic import placement를 추가했다. safe xlink canonicalization, canonical cursor pagination과 protocol resource pagination/error, typed export code, production MCP recovery 안내를 보강했다. repository directory fsync·canonical root temp cleanup, latest-only SSE backpressure, 단일 startup deadline/cleanup, request-ID 기반 secret-safe 500 logging을 구현했다. 최종 421-test suite, typecheck, clean production build, production HTTP와 built `mcp:prod` stdio smoke가 통과했고 4310/5173 listener가 종료되었다. focused 근거는 `.superpowers/sdd/extra-round1-fix-report.md`에 기록했다.

- Round 2 re-review follow-up removed stale lease-triggered asset deletion, applies quarantine retention on every startup path, cleans only aged canonical atomic-write orphans before quota checks, and stabilizes initial editor page selection. Two consecutive 376-test full runs passed.

- Round 2 review hardening prevents cross-page async selection leaks, cancels queued canonical imports before commit, serializes asset leases and GC per hash, and publishes asset/export bytes through fsynced temporary files. Reducer error codes now survive the HTTP/MCP boundary, MCP schemas advertise strict inputs, SSE teardown is close-safe, quarantine usage is bounded and observable, and production MCP runs from `dist-server`.

- Final Round 1 critical-review closure aligned persisted current/backup bytes with the compact 8 MiB canonical limit, bounded recovery metadata at 64 KiB with non-blocking path-free diagnostics, and closed the post-scan asset-GC/export-lease race. Focused 39 tests, the fresh default 360-test suite, typecheck, clean build, production HTTP, and real stdio MCP smokes passed.

- Task 7 legacy page-root review filters lone-surrogate `rootIds` consistently in service and adapter projections, keeps projection-compatible node/asset counts, and preserves valid root order plus emoji/Korean resource URIs. Actual loopback `listResources`, focused 36 tests, all 279 tests, typecheck, production build, and real npm stdio smoke passed.
- Task 7 final Unicode review added one shared well-formed identifier schema, rejects lone UTF-16 surrogates as MCP `INVALID_TOOL_INPUT` or HTTP `COMMAND_VALIDATION_ERROR` before commit, preserves emoji/Korean/opaque ID round-trip, and skips malformed legacy list entries without aborting all MCP resources. Focused 78 tests, all 277 tests, typecheck, build, and real npm stdio smoke passed.
- Task 7 final re-review closed listed `%xx`/dot-segment/backslash ID round-trip with a canonical opaque resource codec, routed the current-document resource through the typed 8 MiB MCP projection boundary, and made dry-run use the same bounded changed-ID metadata as commit. Real loopback regressions, all 269 tests, typecheck, production build, and npm stdio smoke passed.
- Task 7 review hardening added compact MCP projections/commands/export, service-lifetime idempotency, exactly-once resource ID decoding, a shared 1,000,000-byte command boundary with typed HTTP 413, and a real loopback export-resource E2E. Project-wide npm silence was removed in favor of `npm.cmd --silent run mcp`.
- Independent Task 7 review closed maximum-length encoded IDs, truncated retry metadata, compact legacy projection mismatches, and permanent idempotency-cache exhaustion with focused RED/GREEN regressions.

## 2026-07-16

- 1차 resilience 재검토 후속으로 repository commit point를 명확히 하고 current/backup 양쪽 quarantine, persisted stat·bounded read·canonical limit, route별 JSON body limit을 추가했다. 실제 참조 기반 asset metadata/blob GC는 durable backup·active stage·active export lease를 보호하며 quota를 회수한다. history byte accounting은 entry cache와 past/future counter로 바꿨고, 500개 초과 MCP 문서도 bounded resource discovery가 실패하지 않도록 보강했다. 과거 모순 검증 숫자를 정리했으며 전체 355개 테스트, typecheck, clean build, 실제 production/MCP smoke를 통과했다.
- 1차 architecture/resilience 비판을 반영해 durable save-before-publish mutation, 고정 Host/Origin·MCP 헤더 경계, 손상 파일 quarantine과 `/api/status`/한국어 복구 경고, SSE initial snapshot·revision ID·단일-flight reload를 구현했다. 8 MiB/10,000-node/10,000-asset canonical limit, 64 MiB history, 조상 lock guard, asset+export 공유 quota와 export LRU·양방향 hash 검증, raw asset upload 제거, production static editor/start와 server build test 제외를 테스트 우선으로 보강했다. 전체 341개 테스트, typecheck, clean production build, 실제 production/MCP smoke를 통과했다.
- 작성 기능 재검토 후속으로 affine ancestor transform을 도입해 reparent world anchor와 회전 부모 내부 생성을 보존하고, leaf parent를 reducer/schema/invariant/REST/MCP에서 차단했다. 회전 선택 삭제, 정확히 하나인 Prototype 시작 페이지, 외부 revision rename draft 동기화, toolbar 밖 export portal을 보강했다.
- mock reducer 기반 authoring 골든을 실제 Express loopback `HttpApiClient`와 `JsonRepository` 영속화 경로로 교체해 page/shape/text CRUD와 revision 7 reload를 검증했다. 후속 전체 317개 테스트를 통과했다.
- 1차 비판 검토의 작성 흐름 보강으로 Frame/Rectangle/Ellipse/Text 캔버스 생성, Shift 다중 선택과 그룹 이동·삭제, 레이어 이름·부모·삭제, 페이지 CRUD와 Prototype 시작 페이지, 반응형 속성 drawer를 구현했다. Auto layout text hug에 결정적 측정 fallback을 추가하고 child 자유 이동은 안내와 함께 차단했다.
- `.localframe.json` v1 strict import/export 경계, 안전한 상대 asset 경로 검증, revision 기반 문서 원자 교체와 undo 복구, 한국어 오류·손실 경고를 추가했다. 실제 툴바 CRUD 골든 테스트와 모델·서버·편집기 회귀 테스트를 테스트 우선으로 보강했다.
- Task 1 문서 모델, 명령 리듀서, 불변식 검사, 100개 제한 undo/redo 기록을 테스트 우선으로 구현하고 모델 테스트 16개와 앱/서버 TypeScript 검사를 통과했다.
- Figma 공식 기능·export·REST·MCP 문서를 조사했다.
- 세 에이전트가 핵심 기능, 파일 호환성, 로컬 아키텍처를 독립 조사하고 두 차례 교차 비판했다.
- React SVG, 독립 문서 모델, 단일 Local Document Service, stdio MCP adapter 구조를 채택했다.
- `.fig/.jam/.deck` 직접 파싱 대신 공식 REST render import와 SVG/PNG/JPG 교환을 채택했다.
- Task 3 Local Document Service를 테스트 우선으로 구현했다. 원자적 JSON/backup 복구, 직렬화된 revision 명령과 undo/redo, Auto Layout 사전 검증, SSE, 개발 origin 제한, SHA-256 asset 저장·SVG 정제·10MB 제한, `127.0.0.1` 전용 entry를 추가했다.
- Task 3 검증에서 모델·서버 집중 테스트 89개, 앱 TypeScript 검사, 서버 TypeScript 검사를 통과했다.
- Task 3 review 후속으로 queued mutation 종료 경쟁, active SSE shutdown, origin 사전 차단, multipart 제한, CSS escape SVG URL 정제, repository corruption/operational error 분리를 실패 테스트로 재현하고 보강했다.
- Task 3 persistence follow-up에서 pending save 실패와 concurrent close의 false-success 경쟁을 재현하고, dirty 검사를 persistence tail 내부로 직렬화해 close가 retry 또는 reject하도록 수정했다.
- Task 4 React SVG 편집기를 테스트 우선으로 구현했다. 서비스 문서 재조회형 REST/SSE client, UI 전용 store, 한국어 3패널 shell, 레이어 reorder/hide/lock, primitive·asset·resolved Instance renderer, 중첩 clip path, 선택·Shift 선택, wheel zoom, Space/중간 버튼 pan, 단일 drag/8방향 resize transaction을 추가했다.
- Task 4 검증에서 editor 테스트 10개, 앱/서버 TypeScript 검사, Vite/서버 build를 통과했다. RED/GREEN 근거는 `.superpowers/sdd/task-4-report.md`에 기록했다.
- Task 4 review 후속으로 GET 역순 revision race, 연속 mutation revision queue, pointer capture/cancel, gesture 시작 revision, ancestor hide/lock, Instance clip 상속을 실패 테스트로 재현하고 보강했다. 제외 범위인 회전 좌표 gesture는 잘못된 command 대신 overlay와 transform을 명시적으로 비활성화했다.
- Task 4 최종 검증에서 editor 16개와 전체 149개 테스트, 앱/서버 typecheck, Vite/서버 build가 통과했다.
- Task 4 두 번째 review에서 rapid duplicate mutation, page switching, canvas keyboard 접근성, multiline text, pointer-loss cleanup, resize 경계의 회귀 테스트를 추가했다. editor 28개와 전체 161개 테스트, typecheck, build를 통과했다.
- Task 4 마지막 후속으로 pointer gesture 중 keyboard 이동이 single-flight를 선점하는 경쟁을 실패 테스트로 재현하고, gesture 동안 Arrow 이동을 차단해 pointer-up의 단일 command를 보장했다. editor 29개와 전체 162개 테스트를 통과했다.
- Task 6 자산 교환을 테스트 우선으로 구현했다. 안전한 PNG/JPG/WebP/SVG import, proprietary Figma 파일 복구 안내, 비영속 PAT를 사용하는 공식 Figma REST 렌더 import, provenance·손실 경고, canonical SVG serializer, `sharp` PNG/JPG export, opaque export download, ImportDialog와 toolbar UX를 추가했다. 최종 검증에서 server/import 125개, editor 58개, 전체 248개 테스트와 app/server typecheck, production build를 통과했다. RED/GREEN 근거는 `.superpowers/sdd/task-6-report.md`에 기록했다.
- Task 7 외부 stdio MCP를 테스트 우선으로 구현했다. 다섯 core tool과 document/page/node/export resource, loopback-only bounded HTTP client, strict command allowlist, dry-run, process-lifetime idempotency, 구조화된 서비스 오류와 stdout 무오염을 추가했다.
- MCP dry-run은 Local Document Service mutation queue에서 동일 reducer·layout 검증을 실행하되 revision/history/SSE/persistence를 바꾸지 않으며, commit과의 queue ordering race도 회귀 테스트로 고정했다.
- 골든 통합 테스트에서 두 페이지, create/move/undo/redo, Auto Layout, Component resolve/detach, 악성 SVG 정제, SVG/PNG export, HTTP MCP mutation, persisted reload를 revision 10까지 검증했다.
- Task 7 최종 검증에서 당시 전체 회귀 테스트, app/server typecheck, Vite/server production build를 통과했다. 실제 `npm.cmd run mcp` client에서 summary·dry-run·commit·resource read가 성공했고 stdout parse 오류는 0건이었다. RED/GREEN 근거는 `.superpowers/sdd/task-7-report.md`에 기록했다.
