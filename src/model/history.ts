import { applyCommand } from './reducer.js';
import type { ApplyCommandResult, DocumentCommand, ProjectDocument } from './types.js';

const MAX_HISTORY_ENTRIES = 100;

function cloneDocument(document: ProjectDocument): ProjectDocument {
  return structuredClone(document);
}

function changedNodeIdsBetween(
  previous: ProjectDocument,
  next: ProjectDocument,
): string[] {
  const nodeIds = new Set([...Object.keys(previous.nodes), ...Object.keys(next.nodes)]);
  const changedNodeIds: string[] = [];

  for (const nodeId of nodeIds) {
    if (JSON.stringify(previous.nodes[nodeId]) !== JSON.stringify(next.nodes[nodeId])) {
      changedNodeIds.push(nodeId);
    }
  }

  return changedNodeIds;
}

export class HistoryStore {
  private readonly maxEntries: number;
  private past: ProjectDocument[] = [];
  private present: ProjectDocument;
  private future: ProjectDocument[] = [];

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
    this.past.push(this.present);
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
    const snapshot = this.past.pop();
    if (snapshot === undefined) {
      return null;
    }

    const previous = this.present;
    this.future.push(previous);
    this.present = cloneDocument(snapshot);
    this.present.revision = previous.revision + 1;

    return {
      document: cloneDocument(this.present),
      changedNodeIds: changedNodeIdsBetween(previous, this.present),
    };
  }

  redo(): ApplyCommandResult | null {
    const snapshot = this.future.pop();
    if (snapshot === undefined) {
      return null;
    }

    const previous = this.present;
    this.past.push(previous);
    if (this.past.length > this.maxEntries) {
      this.past.shift();
    }
    this.present = cloneDocument(snapshot);
    this.present.revision = previous.revision + 1;

    return {
      document: cloneDocument(this.present),
      changedNodeIds: changedNodeIdsBetween(previous, this.present),
    };
  }
}
