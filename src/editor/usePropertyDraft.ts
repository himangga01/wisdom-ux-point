import { useCallback, useEffect, useRef, useState } from 'react';

export type DraftSetter<T> = (next: T | ((current: T) => T)) => void;

export function usePropertyDraft<T extends Record<string, unknown>>(
  source: T,
): [T, DraftSetter<T>, (next: T) => void] {
  const [draft, setDraft] = useState(source);
  const dirtyFields = useRef(new Set<keyof T>());

  useEffect(() => {
    setDraft((current) => {
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(source) as Array<keyof T>) {
        if (!dirtyFields.current.has(key) && !Object.is(current[key], source[key])) {
          next[key] = source[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [source]);

  const update = useCallback<DraftSetter<T>>((nextValue) => {
    setDraft((current) => {
      const next = typeof nextValue === 'function'
        ? (nextValue as (current: T) => T)(current)
        : nextValue;
      for (const key of Object.keys(next) as Array<keyof T>) {
        if (!Object.is(current[key], next[key])) dirtyFields.current.add(key);
      }
      return next;
    });
  }, []);

  const reset = useCallback((next: T): void => {
    dirtyFields.current.clear();
    setDraft(next);
  }, []);

  return [draft, update, reset];
}
