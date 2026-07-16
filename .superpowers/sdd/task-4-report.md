# Task 4 RED/GREEN Report

## 범위

- React 기반 한국어 3패널 편집기 셸, REST/SSE `ApiClient`, UI 전용 Zustand store
- 레이어 선택·Shift 선택·visibility·lock·z-order 명령
- React SVG primitive/asset/component resolved tree 렌더링과 중첩 Frame clip path
- 커서 중심 wheel zoom, Space/중간 버튼 pan
- drag transient preview, 8방향 resize, pointer-up당 단일 `updateNode` command

영구 문서는 React/Zustand에서 reducer로 수정하지 않는다. 명령 응답의 문서도 UI에 반영하지 않고 SSE revision 수신 시 `GET /api/document`로 다시 읽는다.

## RED 1 — 편집기 셸과 레이어

명령:

```text
npm.cmd test -- tests/editor/app.test.tsx tests/editor/layers.test.tsx
```

확인 결과:

- 2개 suite가 `src/editor/store.js`와 editor component 부재로 실패했다.
- 테스트 파일 자체 오타가 아닌 Task 4 production module 부재가 원인이었다.

## GREEN 1 — 편집기 셸과 레이어

같은 명령을 다시 실행해 2 files, 4 tests가 모두 통과했다.

구현한 경계:

- `ApiClient`는 document fetch, revisioned command/history, SSE revision 구독만 제공한다.
- store의 영속 가능한 데이터는 `selectedIds`, `activeTool`, `viewport`, `isPreviewOpen`, `transformPreview`로 제한했다.
- App은 SSE마다 service document를 다시 fetch한다.
- Layer reorder, visibility, lock 동작은 각각 단일 revisioned command를 전송한다.

## RED 2 — SVG renderer와 gesture transaction

명령:

```text
npm.cmd test -- tests/editor/canvas.test.tsx
```

확인 결과:

- 1 file, 6 tests가 모두 예상대로 실패했다.
- 실패 원인은 SVG node, selection, locked/hidden semantics, nested clipping, resolved Instance, resize handle, zoom/pan 구현 부재였다.

## GREEN 2 — SVG renderer와 gesture transaction

같은 명령을 다시 실행해 1 file, 6 tests가 모두 통과했다.

확인된 동작:

- 여러 pointer move 중 API call 0회, pointer-up에서 drag command 1회
- 단일 선택과 Shift add/remove 선택
- hidden node 미렌더링, locked node 무반응
- root/nested Frame clip path, asset `<image>`, Component override resolved text 렌더링
- 선택 시 8개 resize handle, resize pointer-up에서 command 1회
- pointer 기준 wheel zoom과 중간 버튼 pan

## Review 후속 RED/GREEN

독립 review에서 확인된 동시성·gesture lifecycle 경계를 각각 회귀 테스트로 먼저 고정했다.

RED 명령:

```text
npm.cmd test -- tests/editor
# 3 files, 8 failed / 8 passed
```

예상 실패를 확인한 항목:

- initial GET과 SSE GET이 역순 완료될 때 낮은 revision이 높은 revision을 덮어씀
- 빠른 layer command 두 개가 모두 revision 0을 사용함
- pointer capture/release와 unrelated pointer 필터 부재
- drag 중 SSE reload 후 gesture 시작 revision 대신 최신 revision을 사용함
- locked/hidden ancestor 아래 descendant의 Layers/overlay selection이 남음
- clipping Component의 Instance root에 clip path가 없음
- 회전 node/ancestor에 axis-aligned overlay와 잘못된 transform command를 제공함

GREEN 구현:

- revision 단조 적용과 authoritative GET 기반 mutation queue를 추가했다.
- pointer capture/release/cancel, active `pointerId` 추적, unrelated pointer 무시를 추가했다.
- gesture 시작 revision을 transaction에 저장해 pointer-up command가 그 revision으로 충돌 검증되게 했다.
- ancestor 전체의 effective visible/locked를 Layers, Canvas selection, overlay, command 시작에 공통 적용했다.
- Instance가 Component master의 `clipContent`를 상속해 resolved children을 clip한다.
- 승인된 rotation interaction 제외 범위를 명시해 회전 node/ancestor는 선택만 허용하고 overlay·drag·resize는 경고와 함께 비활성화했다.

추가 unrelated pointer-down 회귀는 먼저 1 test 실패를 확인한 뒤 active pointer guard로 GREEN 전환했다.

## 최종 검증

```text
npm.cmd test -- tests/editor
# 3 files, 16 tests passed

npm.cmd run typecheck
# app/server TypeScript checks exited 0

npm.cmd run build
# tsc build, Vite client build (108 modules), server build exited 0

npm.cmd test
# 전체 15 files, 149 tests passed
```

PowerShell execution policy가 `npm.ps1` 실행을 막아 동일한 공식 Windows shim인 `npm.cmd`로 모든 검증을 수행했다.

## Independent review 후속 RED/GREEN

두 번째 독립 review의 UI interaction·접근성·renderer 지적을 production 변경 전에 회귀 테스트로 추가했다.

RED:

```text
npm.cmd test -- tests/editor
# 3 files, 8 failed / 19 passed
```

예상 실패:

- authoritative reload가 끝나기 전 visibility/reorder를 두 번 누르면 동일 payload가 연속 예약됨
- page button이 첫 page만 표시하고 active page/selection을 전환하지 않음
- SVG에 `role=application`이 남고 focus/instruction/Arrow 이동 경로가 없음
- newline text가 단일 SVG text node로 렌더됨
- non-primary resize가 command를 만들고 lost capture/unmount가 preview를 남김
- Properties placeholder가 아직 제공하지 않는 편집 기능을 약속함

기존 north/west/clamp resize와 Space pan은 새 characterization test에서 즉시 통과해 구현을 변경하지 않고 회귀 범위만 추가했다.

GREEN:

- mutation/ref single-flight와 disabled layer/history controls로 duplicate action을 authoritative reload 완료 전 차단했다.
- UI-only `activePageId`와 page switching을 추가하고 page 변경 시 이전 selection을 비웠다.
- SVG를 focusable하게 만들고 설명 텍스트를 연결했으며 `role=application` 없이 Arrow/Shift+Arrow를 revisioned command로 전송한다.
- Space pan listener는 button/input/textarea/select/contenteditable의 기본 keyboard 동작을 소비하지 않는다.
- text newline을 `lineHeight` 간격의 `<tspan>`으로 렌더한다.
- primary-button resize, `lostpointercapture`, unrelated pointer, pointer cancel, unmount preview cleanup을 검증했다.
- right panel은 속성 편집이 다음 milestone임을 명시한다.

최종 검증:

```text
npm.cmd test -- tests/editor
# 3 files, 28 tests passed

npm.cmd test
# 15 files, 161 tests passed

npm.cmd run typecheck
# app/server TypeScript checks exited 0

npm.cmd run build
# tsc, Vite 108-module client build, server build exited 0
```

## Keyboard/pointer transaction race 후속

RED:

```text
npm.cmd test -- tests/editor/canvas.test.tsx -t "ignores keyboard movement"
# 1 failed: pointerDown → Arrow → pointerUp이 keyboard와 drag command 2개를 전송
```

GREEN:

- `gesture.current`가 존재하는 동안 Arrow/Shift+Arrow 이동을 무시한다.
- pointer-up만 단일 drag command를 authoritative 시작 revision으로 전송한다.

최종 검증:

```text
npm.cmd test -- tests/editor
# 3 files, 29 tests passed

npm.cmd test
# 15 files, 162 tests passed

npm.cmd run typecheck
# app/server TypeScript checks exited 0

npm.cmd run build
# tsc, Vite 108-module client build, server build exited 0
```
