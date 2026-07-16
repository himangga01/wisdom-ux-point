import { z } from 'zod';

import type { InstanceRootOverride, ProjectDocument } from './types.js';

export function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export const documentIdentifierSchema = z.string().min(1).refine(isWellFormedUnicode, {
  message: 'Identifier must contain well-formed Unicode',
});

const nodeTypeSchema = z.enum([
  'frame',
  'rect',
  'ellipse',
  'text',
  'image',
  'svg',
  'component',
  'instance',
]);

const sizingModeSchema = z.enum(['fixed', 'hug', 'fill']);

const autoLayoutSchema = z.object({
  direction: z.enum(['horizontal', 'vertical']),
  paddingTop: z.number().finite().nonnegative(),
  paddingRight: z.number().finite().nonnegative(),
  paddingBottom: z.number().finite().nonnegative(),
  paddingLeft: z.number().finite().nonnegative(),
  gap: z.number().finite().nonnegative(),
  mainAxisAlignment: z.enum(['start', 'center', 'end', 'space-between']),
  crossAxisAlignment: z.enum(['start', 'center', 'end']),
}).strict();

const prototypeInteractionSchema = z.discriminatedUnion('action', [
  z.object({
    trigger: z.literal('click'),
    action: z.literal('navigate'),
    destinationPageId: documentIdentifierSchema,
  }).strict(),
  z.object({
    trigger: z.literal('click'),
    action: z.literal('back'),
  }).strict(),
]);

const importProvenanceSchema = z.object({
  source: z.enum(['local-asset', 'figma-rest-render']),
  sourceName: z.string().min(1).optional(),
  sourceUrl: z.string().url().optional(),
  fileKey: documentIdentifierSchema.optional(),
  nodeId: documentIdentifierSchema.optional(),
  version: z.string().min(1).optional(),
  fetchedAt: z.string().datetime({ offset: true }),
  lossWarnings: z.array(z.string().min(1)),
}).strict();

const baseNodeShape = {
  id: documentIdentifierSchema,
  type: nodeTypeSchema,
  name: z.string(),
  parentId: documentIdentifierSchema.nullable(),
  children: z.array(documentIdentifierSchema),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  rotation: z.number().finite(),
  visible: z.boolean(),
  locked: z.boolean(),
  opacity: z.number().finite().min(0).max(1),
  fill: z.string(),
  stroke: z.string(),
  strokeWidth: z.number().finite().nonnegative(),
  cornerRadius: z.number().finite().nonnegative(),
  horizontalSizing: sizingModeSchema,
  verticalSizing: sizingModeSchema,
  prototypeInteraction: prototypeInteractionSchema.nullable().optional(),
  provenance: importProvenanceSchema.optional(),
};

const frameNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('frame'),
  autoLayout: autoLayoutSchema.nullable(),
  clipContent: z.boolean().optional(),
}).strict();

const rectNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('rect'),
}).strict();

const ellipseNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('ellipse'),
}).strict();

const textNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('text'),
  text: z.string(),
  fontFamily: z.string().min(1),
  fontSize: z.number().finite().positive(),
  fontWeight: z.number().finite().positive(),
  lineHeight: z.number().finite().positive(),
  textAlign: z.enum(['left', 'center', 'right']),
}).strict();

const imageNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('image'),
  assetId: documentIdentifierSchema,
  fit: z.enum(['fill', 'fit', 'crop']),
}).strict();

const svgNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('svg'),
  assetId: documentIdentifierSchema,
}).strict();

const componentNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('component'),
  componentKey: documentIdentifierSchema,
  autoLayout: autoLayoutSchema.nullable(),
  clipContent: z.boolean().optional(),
}).strict();

const instanceOverrideSchema = z.object({
  text: z.string().optional(),
  fill: z.string().optional(),
  visible: z.boolean().optional(),
  assetId: documentIdentifierSchema.optional(),
}).strict();

const instanceRootOverrideSchema = z.object({
  width: z.number().finite().nonnegative().optional(),
  height: z.number().finite().nonnegative().optional(),
  visible: z.boolean().optional(),
  opacity: z.number().finite().min(0).max(1).optional(),
  fill: z.string().optional(),
  stroke: z.string().optional(),
  strokeWidth: z.number().finite().nonnegative().optional(),
  cornerRadius: z.number().finite().nonnegative().optional(),
}).strict();

const instanceNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('instance'),
  componentId: documentIdentifierSchema,
  overrides: z.record(documentIdentifierSchema, instanceOverrideSchema),
  rootOverrides: instanceRootOverrideSchema.optional(),
}).strict();

export const sceneNodeSchema = z.discriminatedUnion('type', [
  frameNodeSchema,
  rectNodeSchema,
  ellipseNodeSchema,
  textNodeSchema,
  imageNodeSchema,
  svgNodeSchema,
  componentNodeSchema,
  instanceNodeSchema,
]);

const documentPageSchema = z.object({
  id: documentIdentifierSchema,
  name: z.string(),
  rootIds: z.array(documentIdentifierSchema),
  flowStart: z.boolean().optional(),
  flowStartNodeId: documentIdentifierSchema.optional(),
}).strict();

export const assetMetadataSchema = z.object({
  id: documentIdentifierSchema,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']),
  size: z.number().int().nonnegative(),
  relativePath: z.string().min(1),
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
}).strict();

export const projectDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: documentIdentifierSchema,
    name: z.string(),
    revision: z.number().int().nonnegative(),
    pageOrder: z.array(documentIdentifierSchema).min(1),
    pages: z.record(documentIdentifierSchema, documentPageSchema),
    nodes: z.record(documentIdentifierSchema, sceneNodeSchema),
    assets: z.record(documentIdentifierSchema, assetMetadataSchema),
  })
  .strict()
  .superRefine((document, context) => {
    const flowStartCount = Object.values(document.pages)
      .filter((page) => page.flowStart === true).length;
    if (flowStartCount !== 1) {
      context.addIssue({
        code: 'custom',
        message: `Document must contain exactly one prototype flow start; found ${flowStartCount}`,
        path: ['pages'],
      });
    }
    for (const [pageKey, page] of Object.entries(document.pages)) {
      if (page.id !== pageKey) {
        context.addIssue({
          code: 'custom',
          message: `Page record key ${pageKey} must match embedded id ${page.id}`,
          path: ['pages', pageKey, 'id'],
        });
      }

      if (new Set(page.rootIds).size !== page.rootIds.length) {
        context.addIssue({
          code: 'custom',
          message: `Page ${pageKey} contains duplicate root ids`,
          path: ['pages', pageKey, 'rootIds'],
        });
      }

      if (page.flowStartNodeId !== undefined) {
        const startNode = document.nodes[page.flowStartNodeId];
        if (
          !page.rootIds.includes(page.flowStartNodeId) ||
          (startNode?.type !== 'frame' && startNode?.type !== 'component' && startNode?.type !== 'instance')
        ) {
          context.addIssue({
            code: 'custom',
            message: `Page ${pageKey} start node must be a root frame, component, or instance`,
            path: ['pages', pageKey, 'flowStartNodeId'],
          });
        }
      }

      const visited = new Set<string>();
      const pending = [...page.rootIds];

      while (pending.length > 0) {
        const nodeId = pending.pop();
        if (nodeId === undefined || visited.has(nodeId)) {
          continue;
        }

        visited.add(nodeId);
        const node = document.nodes[nodeId];
        if (node !== undefined) {
          pending.push(...node.children);
        }
      }

      if (visited.size > 500) {
        context.addIssue({
          code: 'custom',
          message: 'A page cannot contain more than 500 nodes',
          path: ['pages', page.id, 'rootIds'],
        });
      }
    }

    for (const [nodeKey, node] of Object.entries(document.nodes)) {
      if (node.id !== nodeKey) {
        context.addIssue({
          code: 'custom',
          message: `Node record key ${nodeKey} must match embedded id ${node.id}`,
          path: ['nodes', nodeKey, 'id'],
        });
      }

      if (node.children.length > 0 && node.type !== 'frame' && node.type !== 'component') {
        context.addIssue({
          code: 'custom',
          message: `Node ${nodeKey} is not a container and cannot have children`,
          path: ['nodes', nodeKey, 'children'],
        });
      }

      if (
        (node.type === 'image' || node.type === 'svg') &&
        document.assets[node.assetId] === undefined
      ) {
        context.addIssue({
          code: 'custom',
          message: `Asset ${node.assetId} does not exist`,
          path: ['nodes', nodeKey, 'assetId'],
        });
      }

      if (node.type === 'instance') {
        for (const [masterNodeId, override] of Object.entries(node.overrides)) {
          if (override.assetId !== undefined && document.assets[override.assetId] === undefined) {
            context.addIssue({
              code: 'custom',
              message: `Asset ${override.assetId} does not exist`,
              path: ['nodes', nodeKey, 'overrides', masterNodeId, 'assetId'],
            });
          }
        }

        const component = document.nodes[node.componentId];
        if (component?.type === 'component') {
          const descendants = new Map<string, (typeof document.nodes)[string]>();
          const pending = [...component.children];
          while (pending.length > 0) {
            const descendantId = pending.pop();
            if (descendantId === undefined || descendants.has(descendantId)) {
              continue;
            }
            const descendant = document.nodes[descendantId];
            if (descendant !== undefined) {
              descendants.set(descendantId, descendant);
              pending.push(...descendant.children);
            }
          }

          for (const [masterNodeId, override] of Object.entries(node.overrides)) {
            const target = descendants.get(masterNodeId);
            if (target === undefined) {
              context.addIssue({
                code: 'custom',
                message: `Override target ${masterNodeId} is outside component ${component.id}`,
                path: ['nodes', nodeKey, 'overrides', masterNodeId],
              });
              continue;
            }
            if (override.text !== undefined && target.type !== 'text') {
              context.addIssue({
                code: 'custom',
                message: `Text override cannot target ${target.type} node ${target.id}`,
                path: ['nodes', nodeKey, 'overrides', masterNodeId, 'text'],
              });
            }
            if (
              override.assetId !== undefined &&
              target.type !== 'image' &&
              target.type !== 'svg'
            ) {
              context.addIssue({
                code: 'custom',
                message: `assetId override cannot target ${target.type} node ${target.id}`,
                path: ['nodes', nodeKey, 'overrides', masterNodeId, 'assetId'],
              });
            }
          }
        }
      }
    }

    const componentVisitState = new Map<string, 'visiting' | 'visited'>();
    const componentStack: string[] = [];
    const reportedComponentCycles = new Set<string>();
    const visitComponent = (componentId: string): void => {
      const state = componentVisitState.get(componentId);
      if (state === 'visiting') {
        if (!reportedComponentCycles.has(componentId)) {
          const cycleStart = componentStack.indexOf(componentId);
          const cycle = [...componentStack.slice(Math.max(0, cycleStart)), componentId];
          context.addIssue({
            code: 'custom',
            message: `Component reference cycle detected: ${cycle.join(' -> ')}`,
            path: ['nodes', componentId, 'componentId'],
          });
          reportedComponentCycles.add(componentId);
        }
        return;
      }
      if (state === 'visited') {
        return;
      }

      const component = document.nodes[componentId];
      if (component?.type !== 'component') {
        return;
      }

      componentVisitState.set(componentId, 'visiting');
      componentStack.push(componentId);
      const pending = [...component.children];
      const visitedDescendants = new Set<string>();
      const dependencies = new Set<string>();
      while (pending.length > 0) {
        const descendantId = pending.pop();
        if (descendantId === undefined || visitedDescendants.has(descendantId)) {
          continue;
        }
        visitedDescendants.add(descendantId);
        const descendant = document.nodes[descendantId];
        if (descendant !== undefined) {
          if (descendant.type === 'instance') {
            dependencies.add(descendant.componentId);
          }
          pending.push(...descendant.children);
        }
      }

      for (const dependencyId of dependencies) {
        visitComponent(dependencyId);
      }
      componentStack.pop();
      componentVisitState.set(componentId, 'visited');
    };

    for (const node of Object.values(document.nodes)) {
      if (node.type === 'component') {
        visitComponent(node.id);
      }
    }

    for (const [assetKey, asset] of Object.entries(document.assets)) {
      if (asset.id !== assetKey) {
        context.addIssue({
          code: 'custom',
          message: `Asset record key ${assetKey} must match embedded id ${asset.id}`,
          path: ['assets', assetKey, 'id'],
        });
      }
    }
  });

export function parseDocument(input: unknown): ProjectDocument {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('schemaVersion' in input) ||
    input.schemaVersion !== 1
  ) {
    throw new Error('Only schema version 1 is supported');
  }

  const document = projectDocumentSchema.parse(input) as ProjectDocument;
  const rootKeys = [
    'width',
    'height',
    'visible',
    'opacity',
    'fill',
    'stroke',
    'strokeWidth',
    'cornerRadius',
  ] as const;
  for (const node of Object.values(document.nodes)) {
    if (node.type !== 'instance' || node.rootOverrides !== undefined) continue;
    const component = document.nodes[node.componentId];
    const rootOverrides: InstanceRootOverride = {};
    if (component?.type === 'component') {
      for (const key of rootKeys) {
        if (node[key] !== component[key]) {
          Object.assign(rootOverrides, { [key]: node[key] });
        }
      }
    }
    node.rootOverrides = rootOverrides;
  }
  return document;
}
