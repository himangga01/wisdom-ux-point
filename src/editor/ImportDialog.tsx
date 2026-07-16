import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { DocumentImportResult, ImportResult } from './api.js';

const PROPRIETARY_RECOVERY =
  'Figma의 .fig, .jam, .deck 파일은 직접 가져올 수 없습니다. Figma에서 SVG/PNG/JPG로 내보내거나 파일/노드 링크를 붙여넣어 주세요.';

interface ImportDialogProps {
  mutationDisabled: boolean;
  onClose(): void;
  onImportAsset(file: File, signal: AbortSignal): Promise<ImportResult>;
  onImportFigma(url: string, token: string, signal: AbortSignal): Promise<ImportResult>;
  onImportDocument?(document: unknown, signal: AbortSignal): Promise<DocumentImportResult>;
  onImported?(result: ImportResult): void;
}

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : '자산을 가져오지 못했습니다.';
}

export function ImportDialog({
  mutationDisabled,
  onClose,
  onImportAsset,
  onImportFigma,
  onImportDocument,
  onImported,
}: ImportDialogProps) {
  const [url, setUrl] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ sourceLabel?: string; lossWarnings: string[] } | null>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const disabled = mutationDisabled || pending;

  useEffect(() => {
    mountedRef.current = true;
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    closeRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        activeControllerRef.current?.abort();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? []);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      mountedRef.current = false;
      activeControllerRef.current?.abort();
      document.removeEventListener('keydown', handleKeyDown);
      previousFocus?.focus();
    };
  }, []);

  const cancelAndClose = (): void => {
    activeControllerRef.current?.abort();
    onCloseRef.current();
  };

  const complete = (nextResult: ImportResult): void => {
    setResult({
      sourceLabel: nextResult.provenance.sourceUrl ?? nextResult.provenance.sourceName,
      lossWarnings: nextResult.lossWarnings,
    });
    setError(null);
    onImported?.(nextResult);
  };

  const chooseDocument = async (file: File | undefined): Promise<void> => {
    if (file === undefined || onImportDocument === undefined) return;
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setPending(true);
    setError(null);
    try {
      const source = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('LocalFrame JSON 파일을 읽지 못했습니다.'));
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.readAsText(file);
      });
      let input: unknown;
      try {
        input = JSON.parse(source) as unknown;
      } catch {
        throw new Error('LocalFrame JSON 문법이 올바르지 않습니다. 원본 파일을 확인하세요.');
      }
      const nextResult = await onImportDocument(input, controller.signal);
      if (mountedRef.current) {
        setResult({ sourceLabel: file.name, lossWarnings: nextResult.lossWarnings });
        setError(null);
      }
    } catch (nextError) {
      if (mountedRef.current && !controller.signal.aborted) setError(messageFor(nextError));
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
      if (mountedRef.current) setPending(false);
    }
  };

  const submitFigma = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const tokenInput = tokenRef.current;
    const token = tokenInput?.value ?? '';
    if (url.trim() === '' || token.trim() === '') {
      setError('Figma 링크와 PAT를 모두 입력하세요.');
      return;
    }
    if (tokenInput !== null) tokenInput.value = '';
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setPending(true);
    setError(null);
    try {
      const nextResult = await onImportFigma(url.trim(), token, controller.signal);
      if (mountedRef.current) complete(nextResult);
    } catch (nextError) {
      if (mountedRef.current && !controller.signal.aborted) setError(messageFor(nextError));
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
      if (mountedRef.current) setPending(false);
    }
  };

  const chooseAsset = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return;
    if (/\.(?:fig|jam|deck)$/i.test(file.name)) {
      setError(PROPRIETARY_RECOVERY);
      setResult(null);
      return;
    }
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setPending(true);
    setError(null);
    try {
      const nextResult = await onImportAsset(file, controller.signal);
      if (mountedRef.current) complete(nextResult);
    } catch (nextError) {
      if (mountedRef.current && !controller.signal.aborted) setError(messageFor(nextError));
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
      if (mountedRef.current) setPending(false);
    }
  };

  const sourceLabel = result?.sourceLabel;

  return (
    <div className="modal-backdrop">
      <section ref={dialogRef} className="import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-dialog-title">
        <header className="import-dialog-header">
          <div>
            <h2 id="import-dialog-title">자산 가져오기</h2>
            <p>정적 렌더를 안전하게 가져오며 편집 가능한 Figma 왕복은 지원하지 않습니다.</p>
          </div>
          <button ref={closeRef} type="button" aria-label="가져오기 닫기" onClick={cancelAndClose}>×</button>
        </header>

        <div className="import-dialog-content">
          <section className="import-section">
            <h3>Figma 링크로 가져오기</h3>
            <p>공식 REST API가 노드를 SVG 한 장으로 렌더합니다. PAT는 이 요청에만 사용됩니다.</p>
            <form onSubmit={(event) => void submitFigma(event)}>
              <label>
                <span>Figma 링크</span>
                <input
                  type="url"
                  value={url}
                  disabled={disabled}
                  placeholder="https://www.figma.com/design/...?...node-id=..."
                  onChange={(event) => setUrl(event.target.value)}
                />
              </label>
              <label>
                <span>Figma PAT</span>
                <input ref={tokenRef} type="password" autoComplete="off" disabled={disabled} />
              </label>
              <button type="submit" disabled={disabled}>Figma 렌더 가져오기</button>
            </form>
          </section>

          {onImportDocument !== undefined && (
            <section className="import-section">
              <h3>LocalFrame 문서 열기</h3>
              <p>version 1 canonical JSON을 검증한 뒤 현재 문서를 한 번의 undo 가능한 변경으로 교체합니다.</p>
              <label className="file-picker">
                <span>LocalFrame JSON 파일</span>
                <input
                  className="file-input"
                  type="file"
                  accept=".localframe.json,.json,application/json"
                  disabled={disabled}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    void chooseDocument(file);
                  }}
                />
              </label>
            </section>
          )}

          <section className="import-section">
            <h3>Figma에서 내보낸 자산 가져오기</h3>
            <p>PNG, JPG, WebP 또는 SVG를 선택하세요. SVG의 실행 코드와 외부 참조는 제거됩니다.</p>
            <label className="file-picker">
              <span>SVG, PNG, JPG 또는 WebP 파일</span>
              <input
                className="file-input"
                type="file"
                accept=".svg,.png,.jpg,.jpeg,.webp,image/svg+xml,image/png,image/jpeg,image/webp"
                disabled={disabled}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  void chooseAsset(file);
                }}
              />
            </label>
          </section>

          {error !== null && <p className="import-message error" role="alert">{error}</p>}
          {result !== null && (
            <section className="import-result" aria-label="가져오기 정보" role="status" aria-live="polite">
              <strong>가져오기 완료</strong>
              {sourceLabel !== undefined && <p>{sourceLabel}</p>}
              {result.lossWarnings.length > 0 && (
                <div>
                  <h4>손실 경고</h4>
                  <ul>{result.lossWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                </div>
              )}
            </section>
          )}
          <button className="import-cancel" type="button" onClick={cancelAndClose}>
            {result === null ? '가져오기 취소' : '닫기'}
          </button>
        </div>
      </section>
    </div>
  );
}
