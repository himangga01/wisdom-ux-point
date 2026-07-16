const validationMessages: Array<[RegExp, string]> = [
  [/opacity.*(?:at most|less than or equal to).*1/i, '불투명도는 1 이하여야 합니다.'],
  [/opacity.*(?:at least|greater than or equal to).*0/i, '불투명도는 0 이상이어야 합니다.'],
  [/(?:node|layer).*(?:is )?locked/i, '잠긴 레이어는 변경할 수 없습니다.'],
  [/revision.*(?:conflict|stale)|stale.*revision/i, '문서가 다른 작업으로 변경되었습니다. 최신 문서를 다시 불러와 재시도하세요.'],
  [/(?:node|page).*(?:missing|not found)/i, '대상 레이어 또는 페이지를 찾을 수 없습니다. 문서를 다시 불러오세요.'],
  [/must be finite|non-finite/i, '값은 유한한 숫자여야 합니다.'],
  [/unrecognized key|unknown field/i, '지원하지 않는 문서 필드가 포함되어 있습니다.'],
];

export function koreanErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : '';
  if (message === '') return fallback;
  if (/[가-힣]/.test(message)) return message;
  const mapped = validationMessages.find(([pattern]) => pattern.test(message));
  return mapped?.[1] ?? `${fallback} (${message})`;
}
