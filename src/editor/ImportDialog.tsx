import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { ImportResult } from './api.js';

const PROPRIETARY_RECOVERY =
  'Figma의 .fig, .jam, .deck 파일은 직접 가져올 수 없습니다. Figma에서 SVG/PNG/JPG로 내보내거나 파일/노드 링크를 붙여넣어 주세요.';

interface ImportDialogProps {
  mutationDisabled: boolean;
  onClose(): void;
  onImportAsset(file: File): Promise<ImportResult>;
  onImportFigma(url: string, token: string): Promise<ImportResult>;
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
  onImported,
}: ImportDialogProps) {
  const [url, setUrl] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const disabled = mutationDisabled || pending;

  useEffect(() => {
    closeRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !pending) onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, pending]);

  const complete = (nextResult: ImportResult): void => {
    setResult(nextResult);
    setError(null);
    onImported?.(nextResult);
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
    setPending(true);
    setError(null);
    try {
      complete(await onImportFigma(url.trim(), token));
    } catch (nextError) {
      setError(messageFor(nextError));
    } finally {
      setPending(false);
    }
  };

  const chooseAsset = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return;
    if (/\.(?:fig|jam|deck)$/i.test(file.name)) {
      setError(PROPRIETARY_RECOVERY);
      setResult(null);
      return;
    }
    setPending(true);
    setError(null);
    try {
      complete(await onImportAsset(file));
    } catch (nextError) {
      setError(messageFor(nextError));
    } finally {
      setPending(false);
    }
  };

  const sourceLabel = result?.provenance.sourceUrl ?? result?.provenance.sourceName;

  return (
    <div className="modal-backdrop">
      <section className="import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-dialog-title">
        <header className="import-dialog-header">
          <div>
            <h2 id="import-dialog-title">자산 가져오기</h2>
            <p>정적 렌더를 안전하게 가져오며 편집 가능한 Figma 왕복은 지원하지 않습니다.</p>
          </div>
          <button ref={closeRef} type="button" aria-label="가져오기 닫기" disabled={pending} onClick={onClose}>×</button>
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

          <section className="import-section">
            <h3>Figma에서 내보낸 자산 가져오기</h3>
            <p>PNG, JPG, WebP 또는 SVG를 선택하세요. SVG의 실행 코드와 외부 참조는 제거됩니다.</p>
            <label className="file-picker">
              <span>SVG, PNG, JPG 또는 WebP 파일</span>
              <input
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
            <section className="import-result" aria-label="가져오기 정보">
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
        </div>
      </section>
    </div>
  );
}
