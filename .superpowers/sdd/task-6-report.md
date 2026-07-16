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
