import { z } from 'zod';

import { documentIdentifierSchema, sceneNodeSchema } from '../src/model/schema.js';

export const MAX_PUBLIC_COMMAND_REQUEST_BYTES = 1_000_000;
export const MAX_PUBLIC_TEXT_LENGTH = 100_000;

const identifierSchema = documentIdentifierSchema.max(256);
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
    text: z.string().max(MAX_PUBLIC_TEXT_LENGTH).optional(),
    fill: z.string().max(1_024).optional(),
    visible: z.boolean().optional(),
    assetId: identifierSchema.optional(),
  }).strict(),
);

const rootOverridesSchema = z.object({
  width: nonnegativeSchema.optional(),
  height: nonnegativeSchema.optional(),
  visible: z.boolean().optional(),
  opacity: finiteSchema.min(0).max(1).optional(),
  fill: z.string().max(1_024).optional(),
  stroke: z.string().max(1_024).optional(),
  strokeWidth: nonnegativeSchema.optional(),
  cornerRadius: nonnegativeSchema.optional(),
}).strict();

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
  text: z.string().max(MAX_PUBLIC_TEXT_LENGTH).optional(),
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
  rootOverrides: rootOverridesSchema.optional(),
}).strict();

const publicSceneNodeSchema = sceneNodeSchema.superRefine((node, context) => {
  const issue = (path: (string | number)[], message: string): void => {
    context.addIssue({ code: 'custom', path, message });
  };
  if (node.provenance !== undefined) issue(['provenance'], 'Public commands cannot create provenance records');
  if (node.id.length > 256) issue(['id'], 'Node id exceeds 256 characters');
  if (node.parentId !== null && node.parentId.length > 256) issue(['parentId'], 'Parent id exceeds 256 characters');
  node.children.forEach((childId, index) => {
    if (childId.length > 256) issue(['children', index], 'Child id exceeds 256 characters');
  });
  if (node.name.length > 1_024) issue(['name'], 'Node name exceeds 1,024 characters');
  if (node.fill.length > 1_024) issue(['fill'], 'Fill exceeds 1,024 characters');
  if (node.stroke.length > 1_024) issue(['stroke'], 'Stroke exceeds 1,024 characters');
  if (node.type === 'text') {
    if (node.text.length > MAX_PUBLIC_TEXT_LENGTH) {
      issue(['text'], `Text exceeds ${MAX_PUBLIC_TEXT_LENGTH.toLocaleString()} characters`);
    }
    if (node.fontFamily.length > 512) issue(['fontFamily'], 'Font family exceeds 512 characters');
  }
  if (node.type === 'image' || node.type === 'svg') {
    if (node.assetId.length > 256) issue(['assetId'], 'Asset id exceeds 256 characters');
  }
  if (node.type === 'component' && node.componentKey.length > 256) {
    issue(['componentKey'], 'Component key exceeds 256 characters');
  }
  if (node.type === 'instance') {
    if (node.componentId.length > 256) issue(['componentId'], 'Component id exceeds 256 characters');
    for (const [targetId, override] of Object.entries(node.overrides)) {
      if (targetId.length > 256) issue(['overrides', targetId], 'Override target id exceeds 256 characters');
      if (override.text !== undefined && override.text.length > MAX_PUBLIC_TEXT_LENGTH) {
        issue(['overrides', targetId, 'text'], 'Override text exceeds the public text limit');
      }
      if (override.fill !== undefined && override.fill.length > 1_024) {
        issue(['overrides', targetId, 'fill'], 'Override fill exceeds 1,024 characters');
      }
      if (override.assetId !== undefined && override.assetId.length > 256) {
        issue(['overrides', targetId, 'assetId'], 'Override asset id exceeds 256 characters');
      }
    }
    if (node.rootOverrides?.fill !== undefined && node.rootOverrides.fill.length > 1_024) {
      issue(['rootOverrides', 'fill'], 'Root override fill exceeds 1,024 characters');
    }
    if (node.rootOverrides?.stroke !== undefined && node.rootOverrides.stroke.length > 1_024) {
      issue(['rootOverrides', 'stroke'], 'Root override stroke exceeds 1,024 characters');
    }
  }
});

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
  z.object({
    type: z.literal('reparentNode'),
    nodeId: identifierSchema,
    pageId: identifierSchema,
    parentId: identifierSchema.nullable(),
    index: z.number().int().nonnegative().max(500),
  }).strict(),
  z.object({
    type: z.literal('createPage'),
    page: z.object({
      id: identifierSchema,
      name: z.string().max(1_024),
      rootIds: z.array(identifierSchema).max(0),
      flowStart: z.boolean().optional(),
    }).strict(),
    index: z.number().int().nonnegative().max(500).optional(),
  }).strict(),
  z.object({
    type: z.literal('updatePage'),
    pageId: identifierSchema,
    patch: z.object({
      name: z.string().max(1_024).optional(),
      flowStart: z.boolean().optional(),
      flowStartNodeId: identifierSchema.nullable().optional(),
    }).strict().refine((patch) => Object.keys(patch).length > 0, 'Page patch cannot be empty'),
  }).strict(),
  z.object({ type: z.literal('deletePage'), pageId: identifierSchema }).strict(),
]);

export const publicDocumentCommandSchema = z.union([
  publicAtomicCommandSchema,
  z.object({
    type: z.literal('batch'),
    operations: z.array(publicAtomicCommandSchema).min(1).max(100),
  }).strict(),
]);

export function publicCommandRequestBytes(input: unknown): number {
  return Buffer.byteLength(JSON.stringify(input), 'utf8');
}
