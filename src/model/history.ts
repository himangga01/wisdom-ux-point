import { applyCommand } from './reducer.js';
import type { ApplyCommandResult, DocumentCommand, ProjectDocument } from './types.js';

const MAX_HISTORY_ENTRIES = 100;

interface HistoryEntry {
  document: ProjectDocument;
  changedNodeIds: string[];
}

function cloneDocument(document: ProjectDocument): ProjectDocument {
  return structuredClone(document);
}

export class HistoryStore {
  private readonly maxEntries: number;
  private past: HistoryEntry[] = [];
  private present: ProjectDocument;
  private future: HistoryEntry[] = [];

  constructor(initialDocument: ProjectDocument, maxEntries = MAX_HISTORY_ENTRIES) {
    this.present = cloneDocument(initialDocument);
    this.maxEntries = Math.min(
      MAX_HISTORY_ENTRIES,
      Math.max(1, Math.floor(Number.isFinite(maxEntries) ? maxEntries : MAX_HISTORY_ENTRIES)),
    );
  }

  getDocument(): ProjectDocument {
    return cloneDocument(this.present);
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  execute(command: DocumentCommand): ApplyCommandResult {
    const result = applyCommand(this.present, command);
    this.past.push({
      document: this.present,
      changedNodeIds: [...result.changedNodeIds],
    });
    if (this.past.length > this.maxEntries) {
      this.past.shift();
    }
    this.present = result.document;
    this.future = [];

    return {
      document: cloneDocument(this.present),
      changedNodeIds: [...result.changedNodeIds],
    };
  }

  undo(): ApplyCommandResult | null {
    const entry = this.past.pop();
    if (entry === undefined) {
      return null;
    }

    const previous = this.present;
    this.future.push({
      document: previous,
      changedNodeIds: [...entry.changedNodeIds],
    });
    this.present = cloneDocument(entry.document);
    this.present.revision = previous.revision + 1;

    return {
      document: cloneDocument(this.present),
      changedNodeIds: [...entry.changedNodeIds],
    };
  }

  redo(): ApplyCommandResult | null {
    const entry = this.future.pop();
    if (entry === undefined) {
      return null;
    }

    const previous = this.present;
    this.past.push({
      document: previous,
      changedNodeIds: [...entry.changedNodeIds],
    });
    if (this.past.length > this.maxEntries) {
      this.past.shift();
    }
    this.present = cloneDocument(entry.document);
    this.present.revision = previous.revision + 1;

    return {
      document: cloneDocument(this.present),
      changedNodeIds: [...entry.changedNodeIds],
    };
  }
}
