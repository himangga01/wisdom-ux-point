import { z } from 'zod';

import { sceneNodeSchema } from '../src/model/schema.js';

const identifierSchema = z.string().min(1).max(256);
const finiteSchema = z.number().finite();
const nonnegativeSchema = finiteSchema.nonnegative();
const sizingSchema = z.enum(['fixed', 'hug', 'fill']);

const autoLayoutSchema = z.object({
  direction: z.enum(['horizontal', 'vertical']),
  paddingTop: nonnegativeSchema,
  paddingRight: nonnegativeSchema,
  paddingBottom: nonnegativeSchema,
  paddingLeft: nonnegativeSchema,
  gap: nonnegativeSchema,
  mainAxisAlignment: z.enum(['start', 'center', 'end', 'space-between']),
  crossAxisAlignment: z.enum(['start', 'center', 'end']),
}).strict();

const prototypeInteractionSchema = z.discriminatedUnion('action', [
  z.object({
    trigger: z.literal('click'),
    action: z.literal('navigate'),
    destinationPageId: identifierSchema,
  }).strict(),
  z.object({ trigger: z.literal('click'), action: z.literal('back') }).strict(),
]);

const overridesSchema = z.record(
  identifierSchema,
  z.object({
    text: z.string().max(100_000).optional(),
    fill: z.string().max(1_024).optional(),
    visible: z.boolean().optional(),
    assetId: identifierSchema.optional(),
  }).strict(),
);

export const publicNodePatchSchema = z.object({
  name: z.string().max(1_024).optional(),
  x: finiteSchema.optional(),
  y: finiteSchema.optional(),
  width: nonnegativeSchema.optional(),
  height: nonnegativeSchema.optional(),
  rotation: finiteSchema.optional(),
  visible: z.boolean().optional(),
  locked: z.boolean().optional(),
  opacity: finiteSchema.min(0).max(1).optional(),
  fill: z.string().max(1_024).optional(),
  stroke: z.string().max(1_024).optional(),
  strokeWidth: nonnegativeSchema.optional(),
  cornerRadius: nonnegativeSchema.optional(),
  horizontalSizing: sizingSchema.optional(),
  verticalSizing: sizingSchema.optional(),
  prototypeInteraction: prototypeInteractionSchema.nullable().optional(),
  autoLayout: autoLayoutSchema.nullable().optional(),
  clipContent: z.boolean().optional(),
  text: z.string().max(100_000).optional(),
  fontFamily: z.string().min(1).max(512).optional(),
  fontSize: finiteSchema.positive().optional(),
  fontWeight: finiteSchema.positive().optional(),
  lineHeight: finiteSchema.positive().optional(),
  textAlign: z.enum(['left', 'center', 'right']).optional(),
  assetId: identifierSchema.optional(),
  fit: z.enum(['fill', 'fit', 'crop']).optional(),
  componentKey: identifierSchema.optional(),
  componentId: identifierSchema.optional(),
  overrides: overridesSchema.optional(),
}).strict();

const publicSceneNodeSchema = sceneNodeSchema.refine(
  (node) => node.provenance === undefined,
  { message: 'Public commands cannot create provenance records' },
);

export const publicAtomicCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('createNode'),
    pageId: identifierSchema,
    node: publicSceneNodeSchema,
    index: z.number().int().nonnegative().max(500).optional(),
  }).strict(),
  z.object({
    type: z.literal('updateNode'),
    nodeId: identifierSchema,
    patch: publicNodePatchSchema,
  }).strict(),
  z.object({ type: z.literal('deleteNode'), nodeId: identifierSchema }).strict(),
  z.object({
    type: z.literal('reorderNode'),
    nodeId: identifierSchema,
    pageId: identifierSchema,
    parentId: identifierSchema.nullable(),
    index: z.number().int().nonnegative().max(500),
  }).strict(),
]);

export const publicDocumentCommandSchema = z.union([
  publicAtomicCommandSchema,
  z.object({
    type: z.literal('batch'),
    operations: z.array(publicAtomicCommandSchema).min(1).max(100),
  }).strict(),
]);
