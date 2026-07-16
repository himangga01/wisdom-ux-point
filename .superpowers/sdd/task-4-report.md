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

## 최종 검증

```text
npm.cmd test -- tests/editor
# 3 files, 10 tests passed

npm.cmd run typecheck
# app/server TypeScript checks exited 0

npm.cmd run build
# tsc build, Vite client build (108 modules), server build exited 0
```

PowerShell execution policy가 `npm.ps1` 실행을 막아 동일한 공식 Windows shim인 `npm.cmd`로 모든 검증을 수행했다.
