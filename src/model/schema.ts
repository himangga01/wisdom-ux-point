import { z } from 'zod';

import type { ProjectDocument } from './types.js';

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
});

const prototypeInteractionSchema = z.discriminatedUnion('action', [
  z.object({
    trigger: z.literal('click'),
    action: z.literal('navigate'),
    destinationPageId: z.string().min(1),
  }),
  z.object({
    trigger: z.literal('click'),
    action: z.literal('back'),
  }),
]);

const baseNodeShape = {
  id: z.string().min(1),
  type: nodeTypeSchema,
  name: z.string(),
  parentId: z.string().min(1).nullable(),
  children: z.array(z.string().min(1)),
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
};

const frameNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('frame'),
  autoLayout: autoLayoutSchema.nullable(),
  clipContent: z.boolean().optional(),
});

const rectNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('rect'),
});

const ellipseNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('ellipse'),
});

const textNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('text'),
  text: z.string(),
  fontFamily: z.string().min(1),
  fontSize: z.number().finite().positive(),
  fontWeight: z.number().finite().positive(),
  lineHeight: z.number().finite().positive(),
  textAlign: z.enum(['left', 'center', 'right']),
});

const imageNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('image'),
  assetId: z.string().min(1),
  fit: z.enum(['fill', 'fit', 'crop']),
});

const svgNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('svg'),
  assetId: z.string().min(1),
});

const componentNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('component'),
  componentKey: z.string().min(1),
  autoLayout: autoLayoutSchema.nullable(),
  clipContent: z.boolean().optional(),
});

const instanceOverrideSchema = z.object({
  text: z.string().optional(),
  fill: z.string().optional(),
  visible: z.boolean().optional(),
  assetId: z.string().min(1).optional(),
});

const instanceNodeSchema = z.object({
  ...baseNodeShape,
  type: z.literal('instance'),
  componentId: z.string().min(1),
  overrides: z.record(z.string(), instanceOverrideSchema),
});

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
  id: z.string().min(1),
  name: z.string(),
  rootIds: z.array(z.string().min(1)),
  flowStart: z.boolean().optional(),
});

const assetMetadataSchema = z.object({
  id: z.string().min(1),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']),
  size: z.number().int().nonnegative(),
  relativePath: z.string().min(1),
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
});

export const projectDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    name: z.string(),
    revision: z.number().int().nonnegative(),
    pageOrder: z.array(z.string().min(1)),
    pages: z.record(z.string(), documentPageSchema),
    nodes: z.record(z.string(), sceneNodeSchema),
    assets: z.record(z.string(), assetMetadataSchema),
  })
  .superRefine((document, context) => {
    for (const page of Object.values(document.pages)) {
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

  return projectDocumentSchema.parse(input) as ProjectDocument;
}
