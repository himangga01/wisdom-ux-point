import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

import type { ProjectDocument, ResolvedNode } from '../model/types.js';
import type { TransformPreview } from './store.js';

interface NodeViewProps {
  document: ProjectDocument;
  node: ResolvedNode;
  preview: TransformPreview | null;
  previews?: TransformPreview[];
  renderPath: string;
  interactive?: boolean;
  instanceOwnerId?: string;
  onNodePointerDown(nodeId: string, event: ReactPointerEvent<SVGGElement>): void;
}

function paint(value: string): string {
  return value.trim() === '' ? 'none' : value;
}

function assetUrl(assetId: string): string {
  return `/api/assets/${encodeURIComponent(assetId)}`;
}

function shapeFor(node: ResolvedNode, width: number, height: number): ReactNode {
  const common = {
    fill: paint(node.fill),
    stroke: paint(node.stroke),
    strokeWidth: node.strokeWidth,
  };

  switch (node.type) {
    case 'frame':
    case 'component':
    case 'instance':
    case 'rect':
      return (
        <rect
          width={width}
          height={height}
          rx={Math.min(node.cornerRadius, width / 2, height / 2)}
          {...common}
        />
      );
    case 'ellipse':
      return <ellipse cx={width / 2} cy={height / 2} rx={width / 2} ry={height / 2} {...common} />;
    case 'text': {
      const x = node.textAlign === 'left' ? 0 : node.textAlign === 'center' ? width / 2 : width;
      const lines = node.text.split('\n');
      return (
        <text
          x={x}
          y={0}
          fill={paint(node.fill)}
          stroke={paint(node.stroke)}
          strokeWidth={node.strokeWidth}
          dominantBaseline="text-before-edge"
          textAnchor={node.textAlign === 'left' ? 'start' : node.textAlign === 'center' ? 'middle' : 'end'}
          fontFamily={node.fontFamily}
          fontSize={node.fontSize}
          fontWeight={node.fontWeight}
        >
          {lines.map((line, index) => (
            <tspan key={index} x={x} dy={index === 0 ? 0 : node.lineHeight}>
              {line === '' ? '\u00a0' : line}
            </tspan>
          ))}
        </text>
      );
    }
    case 'image':
      return (
        <image
          href={assetUrl(node.assetId)}
          width={width}
          height={height}
          preserveAspectRatio={
            node.fit === 'fill' ? 'none' : node.fit === 'fit' ? 'xMidYMid meet' : 'xMidYMid slice'
          }
        />
      );
    case 'svg':
      return (
        <image
          href={assetUrl(node.assetId)}
          width={width}
          height={height}
          preserveAspectRatio="xMidYMid meet"
        />
      );
  }
}

function safeDomId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function NodeView({
  document,
  node,
  preview,
  previews = preview === null ? [] : [preview],
  renderPath,
  interactive = true,
  instanceOwnerId,
  onNodePointerDown,
}: NodeViewProps) {
  if (!node.visible) return null;

  const geometry = previews.find((candidate) => candidate.nodeId === node.id) ?? node;
  const canInteract = interactive && !node.locked;
  const ownerId = instanceOwnerId ?? (node.type === 'instance' ? node.id : undefined);
  const selectionId = ownerId ?? node.id;
  const instanceMaster = node.type === 'instance' ? document.nodes[node.componentId] : undefined;
  const hasClip =
    ((node.type === 'frame' || node.type === 'component') && node.clipContent === true) ||
    (node.type === 'instance' &&
      instanceMaster?.type === 'component' &&
      instanceMaster.clipContent === true);
  const clipId = `clip-${safeDomId(renderPath)}-${safeDomId(node.id)}`;
  const transform = node.rotation === 0
    ? `translate(${geometry.x} ${geometry.y})`
    : `translate(${geometry.x} ${geometry.y}) rotate(${node.rotation} ${geometry.width / 2} ${geometry.height / 2})`;

  const children = node.children.map((child, index) => (
    <NodeView
      key={`${child.id}-${index}`}
      document={document}
      node={child}
      preview={preview}
      previews={previews}
      renderPath={`${renderPath}-${index}`}
      interactive={canInteract}
      instanceOwnerId={ownerId}
      onNodePointerDown={onNodePointerDown}
    />
  ));

  return (
    <g
      data-testid={`node-${node.id}`}
      data-node-id={node.id}
      data-source-id={node.sourceId}
      transform={transform}
      opacity={node.opacity}
      pointerEvents={canInteract ? 'visiblePainted' : 'none'}
      onPointerDown={canInteract
        ? (event) => onNodePointerDown(selectionId, event)
        : (event) => event.stopPropagation()}
    >
      {hasClip && (
        <defs>
          <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
            <rect
              width={geometry.width}
              height={geometry.height}
              rx={Math.min(node.cornerRadius, geometry.width / 2, geometry.height / 2)}
            />
          </clipPath>
        </defs>
      )}
      {shapeFor(node, geometry.width, geometry.height)}
      {hasClip ? <g clipPath={`url(#${clipId})`}>{children}</g> : children}
    </g>
  );
}
