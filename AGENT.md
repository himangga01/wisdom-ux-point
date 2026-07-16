# AGENT.md

## 프로젝트 원칙

- 사용자 문서와 UI copy는 한국어를 우선한다.
- 구현 식별자와 protocol field는 영어를 사용한다.
- 영구 문서는 Local Document Service만 수정한다.
- UI와 MCP는 같은 Command API와 revision/undo history를 사용한다.
- `.fig`, `.jam`, `.deck`을 직접 파싱하거나 생성하지 않는다.
- 기능 변경은 테스트 우선으로 진행하고 `work-log.md`에 검증 근거를 기록한다.
- 완료 전 전체 test, typecheck, build, MCP smoke를 새로 실행한다.
