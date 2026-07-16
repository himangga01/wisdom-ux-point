import type { ProjectDocument } from './types.js';

export interface ComponentDependencyCycle {
  componentId: string;
  path: string[];
}

function componentDependencies(document: ProjectDocument, componentId: string): string[] {
  const component = document.nodes[componentId];
  if (component?.type !== 'component') return [];
  const dependencies = new Set<string>();
  const visitedDescendants = new Set<string>();
  const pending = [...component.children];
  while (pending.length > 0) {
    const descendantId = pending.pop();
    if (descendantId === undefined || visitedDescendants.has(descendantId)) continue;
    visitedDescendants.add(descendantId);
    const descendant = document.nodes[descendantId];
    if (descendant === undefined) continue;
    if (descendant.type === 'instance') dependencies.add(descendant.componentId);
    pending.push(...descendant.children);
  }
  return [...dependencies];
}

interface VisitFrame {
  componentId: string;
  dependencies: string[];
  nextDependency: number;
}

export function componentDependencyCycles(
  document: ProjectDocument,
): ComponentDependencyCycle[] {
  const state = new Map<string, 'visiting' | 'visited'>();
  const path: string[] = [];
  const reported = new Set<string>();
  const cycles: ComponentDependencyCycle[] = [];

  for (const node of Object.values(document.nodes)) {
    if (node.type !== 'component' || state.has(node.id)) continue;
    state.set(node.id, 'visiting');
    path.push(node.id);
    const stack: VisitFrame[] = [{
      componentId: node.id,
      dependencies: componentDependencies(document, node.id),
      nextDependency: 0,
    }];
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const dependencyId = frame.dependencies[frame.nextDependency];
      if (dependencyId === undefined) {
        stack.pop();
        path.pop();
        state.set(frame.componentId, 'visited');
        continue;
      }
      frame.nextDependency += 1;
      const dependency = document.nodes[dependencyId];
      if (dependency?.type !== 'component') continue;
      const dependencyState = state.get(dependencyId);
      if (dependencyState === 'visited') continue;
      if (dependencyState === 'visiting') {
        if (!reported.has(dependencyId)) {
          const cycleStart = path.indexOf(dependencyId);
          cycles.push({
            componentId: dependencyId,
            path: [...path.slice(Math.max(0, cycleStart)), dependencyId],
          });
          reported.add(dependencyId);
        }
        continue;
      }
      state.set(dependencyId, 'visiting');
      path.push(dependencyId);
      stack.push({
        componentId: dependencyId,
        dependencies: componentDependencies(document, dependencyId),
        nextDependency: 0,
      });
    }
  }
  return cycles;
}
