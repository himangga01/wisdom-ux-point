export type NodeType =
  | 'frame'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'image'
  | 'svg'
  | 'component'
  | 'instance';

export type SizingMode = 'fixed' | 'hug' | 'fill';

export type MainAxisAlignment = 'start' | 'center' | 'end' | 'space-between';
export type CrossAxisAlignment = 'start' | 'center' | 'end';

export interface AutoLayout {
  direction: 'horizontal' | 'vertical';
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  gap: number;
  mainAxisAlignment: MainAxisAlignment;
  crossAxisAlignment: CrossAxisAlignment;
}

export type PrototypeInteraction =
  | {
      trigger: 'click';
      action: 'navigate';
      destinationPageId: string;
    }
  | {
      trigger: 'click';
      action: 'back';
    };

export interface ImportProvenance {
  source: 'local-asset' | 'figma-rest-render';
  sourceName?: string;
  sourceUrl?: string;
  fileKey?: string;
  nodeId?: string;
  version?: string;
  fetchedAt: string;
  lossWarnings: string[];
}

export interface BaseNode {
  id: string;
  type: NodeType;
  name: string;
  parentId: string | null;
  children: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  visible: boolean;
  locked: boolean;
  opacity: number;
  fill: string;
  stroke: string;
  strokeWidth: number;
  cornerRadius: number;
  horizontalSizing: SizingMode;
  verticalSizing: SizingMode;
  prototypeInteraction?: PrototypeInteraction | null;
  provenance?: ImportProvenance;
}

export interface FrameNode extends BaseNode {
  type: 'frame';
  autoLayout: AutoLayout | null;
  clipContent?: boolean;
}

export interface RectNode extends BaseNode {
  type: 'rect';
}

export interface EllipseNode extends BaseNode {
  type: 'ellipse';
}

export interface TextNode extends BaseNode {
  type: 'text';
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  textAlign: 'left' | 'center' | 'right';
}

export interface ImageNode extends BaseNode {
  type: 'image';
  assetId: string;
  fit: 'fill' | 'fit' | 'crop';
}

export interface SvgNode extends BaseNode {
  type: 'svg';
  assetId: string;
}

export interface ComponentNode extends BaseNode {
  type: 'component';
  componentKey: string;
  autoLayout: AutoLayout | null;
  clipContent?: boolean;
}

export interface InstanceOverride {
  text?: string;
  fill?: string;
  visible?: boolean;
  assetId?: string;
}

export interface InstanceRootOverride {
  width?: number;
  height?: number;
  visible?: boolean;
  opacity?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  cornerRadius?: number;
}

export interface InstanceNode extends BaseNode {
  type: 'instance';
  componentId: string;
  overrides: Record<string, InstanceOverride>;
  /** Present on normalized documents; absent only while accepting legacy schema-v1 input. */
  rootOverrides?: InstanceRootOverride;
}

export type SceneNode =
  | FrameNode
  | RectNode
  | EllipseNode
  | TextNode
  | ImageNode
  | SvgNode
  | ComponentNode
  | InstanceNode;

export interface ResolvedBaseNode extends Omit<BaseNode, 'children'> {
  sourceId: string;
  children: ResolvedNode[];
}

type ResolvedNodeVariant<Node extends SceneNode> = ResolvedBaseNode &
  Pick<Node, 'type'> &
  Omit<Node, keyof BaseNode>;

export type ResolvedNode =
  | ResolvedNodeVariant<FrameNode>
  | ResolvedNodeVariant<RectNode>
  | ResolvedNodeVariant<EllipseNode>
  | ResolvedNodeVariant<TextNode>
  | ResolvedNodeVariant<ImageNode>
  | ResolvedNodeVariant<SvgNode>
  | ResolvedNodeVariant<ComponentNode>
  | ResolvedNodeVariant<InstanceNode>;

export type InspectPropertyValue = string | number | boolean | null;

export interface InspectPropertyGroup {
  id: string;
  label: string;
  properties: Record<string, InspectPropertyValue>;
}

export interface NodeInspection {
  nodeId: string;
  type: NodeType;
  name: string;
  groups: InspectPropertyGroup[];
  css: string;
}

export interface DocumentPage {
  id: string;
  name: string;
  rootIds: string[];
  flowStart?: boolean;
  flowStartNodeId?: string;
}

export interface AssetMetadata {
  id: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/svg+xml';
  size: number;
  relativePath: string;
  width?: number;
  height?: number;
}

export interface ProjectDocument {
  schemaVersion: 1;
  id: string;
  name: string;
  revision: number;
  pageOrder: string[];
  pages: Record<string, DocumentPage>;
  nodes: Record<string, SceneNode>;
  assets: Record<string, AssetMetadata>;
}

export type NodePatch = Partial<
  Omit<BaseNode, 'id' | 'type' | 'parentId' | 'children' | 'provenance'> & {
    autoLayout: AutoLayout | null;
    clipContent: boolean;
    text: string;
    fontFamily: string;
    fontSize: number;
    fontWeight: number;
    lineHeight: number;
    textAlign: TextNode['textAlign'];
    assetId: string;
    fit: ImageNode['fit'];
    componentKey: string;
    componentId: string;
    overrides: Record<string, InstanceOverride>;
    rootOverrides: InstanceRootOverride;
  }
>;

export interface CreateNodeCommand {
  type: 'createNode';
  pageId: string;
  node: SceneNode;
  index?: number;
}

export interface UpdateNodeCommand {
  type: 'updateNode';
  nodeId: string;
  patch: NodePatch;
}

export interface DeleteNodeCommand {
  type: 'deleteNode';
  nodeId: string;
}

export interface ReorderNodeCommand {
  type: 'reorderNode';
  nodeId: string;
  pageId: string;
  parentId: string | null;
  index: number;
}

export interface ReparentNodeCommand {
  /** Changes hierarchy while preserving the node x/y anchor in page/world coordinates. */
  type: 'reparentNode';
  nodeId: string;
  pageId: string;
  parentId: string | null;
  index: number;
}

export interface CreatePageCommand {
  type: 'createPage';
  page: DocumentPage;
  index?: number;
}

export interface UpdatePageCommand {
  type: 'updatePage';
  pageId: string;
  patch: {
    name?: string;
    flowStart?: boolean;
    flowStartNodeId?: string | null;
  };
}

export interface DeletePageCommand {
  type: 'deletePage';
  pageId: string;
}

export interface RegisterAssetCommand {
  type: 'registerAsset';
  asset: AssetMetadata;
}

export type AtomicDocumentCommand =
  | CreateNodeCommand
  | UpdateNodeCommand
  | DeleteNodeCommand
  | ReorderNodeCommand
  | ReparentNodeCommand
  | CreatePageCommand
  | UpdatePageCommand
  | DeletePageCommand
  | RegisterAssetCommand;

export interface BatchCommand {
  type: 'batch';
  operations: AtomicDocumentCommand[];
}

export type DocumentCommand = AtomicDocumentCommand | BatchCommand;

export interface ApplyCommandResult {
  document: ProjectDocument;
  changedNodeIds: string[];
}
