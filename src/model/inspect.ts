import type {
  AutoLayout,
  InspectPropertyGroup,
  NodeInspection,
  ProjectDocument,
  SceneNode,
} from './types.js';

function nodeOrThrow(document: ProjectDocument, nodeId: string): SceneNode {
  const node = document.nodes[nodeId];
  if (node === undefined) {
    throw new Error(`Node ${nodeId} was not found for inspection`);
  }
  return node;
}

function cssNumber(value: number): string {
  return Object.is(value, -0) ? '0' : String(value);
}

function px(value: number): string {
  return `${cssNumber(value)}px`;
}

function justifyContent(value: AutoLayout['mainAxisAlignment']): string {
  switch (value) {
    case 'start':
      return 'flex-start';
    case 'center':
      return 'center';
    case 'end':
      return 'flex-end';
    case 'space-between':
      return 'space-between';
  }
}

function alignItems(value: AutoLayout['crossAxisAlignment']): string {
  switch (value) {
    case 'start':
      return 'flex-start';
    case 'center':
      return 'center';
    case 'end':
      return 'flex-end';
  }
}

function layoutForNode(node: SceneNode): AutoLayout | null {
  return node.type === 'frame' || node.type === 'component' ? node.autoLayout : null;
}

function propertyGroups(node: SceneNode): InspectPropertyGroup[] {
  const groups: InspectPropertyGroup[] = [
    {
      id: 'geometry',
      label: 'Geometry',
      properties: {
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        rotation: node.rotation,
      },
    },
    {
      id: 'appearance',
      label: 'Appearance',
      properties: {
        visible: node.visible,
        opacity: node.opacity,
        fill: node.fill,
        stroke: node.stroke,
        strokeWidth: node.strokeWidth,
        cornerRadius: node.cornerRadius,
      },
    },
    {
      id: 'sizing',
      label: 'Sizing',
      properties: {
        horizontal: node.horizontalSizing,
        vertical: node.verticalSizing,
      },
    },
  ];

  if (node.type === 'text') {
    groups.push({
      id: 'typography',
      label: 'Typography',
      properties: {
        text: node.text,
        fontFamily: node.fontFamily,
        fontSize: node.fontSize,
        fontWeight: node.fontWeight,
        lineHeight: node.lineHeight,
        textAlign: node.textAlign,
      },
    });
  }

  const layout = layoutForNode(node);
  if (layout !== null) {
    groups.push({
      id: 'auto-layout',
      label: 'Auto layout',
      properties: {
        direction: layout.direction,
        paddingTop: layout.paddingTop,
        paddingRight: layout.paddingRight,
        paddingBottom: layout.paddingBottom,
        paddingLeft: layout.paddingLeft,
        gap: layout.gap,
        mainAxisAlignment: layout.mainAxisAlignment,
        crossAxisAlignment: layout.crossAxisAlignment,
      },
    });
  }

  if (node.type === 'image' || node.type === 'svg') {
    groups.push({
      id: 'asset',
      label: 'Asset',
      properties: {
        assetId: node.assetId,
        ...(node.type === 'image' ? { fit: node.fit } : {}),
      },
    });
  }

  if (node.type === 'component') {
    groups.push({
      id: 'component',
      label: 'Component',
      properties: { componentKey: node.componentKey },
    });
  } else if (node.type === 'instance') {
    groups.push({
      id: 'component',
      label: 'Component',
      properties: {
        componentId: node.componentId,
        overrideCount: Object.keys(node.overrides).length,
      },
    });
  }

  const interaction = node.prototypeInteraction;
  if (interaction !== undefined && interaction !== null) {
    groups.push({
      id: 'prototype',
      label: 'Prototype',
      properties: {
        trigger: interaction.trigger,
        action: interaction.action,
        ...(interaction.action === 'navigate'
          ? { destinationPageId: interaction.destinationPageId }
          : {}),
      },
    });
  }

  return groups;
}

function cssForNode(node: SceneNode): string {
  const declarations = [
    'position: absolute;',
    `left: ${px(node.x)};`,
    `top: ${px(node.y)};`,
    `width: ${px(node.width)};`,
    `height: ${px(node.height)};`,
    'box-sizing: border-box;',
  ];

  if (node.type === 'text') {
    declarations.push(
      `color: ${node.fill};`,
      `font-family: ${node.fontFamily};`,
      `font-size: ${px(node.fontSize)};`,
      `font-weight: ${cssNumber(node.fontWeight)};`,
      `line-height: ${px(node.lineHeight)};`,
      `text-align: ${node.textAlign};`,
    );
  } else if (node.type === 'svg') {
    declarations.push(`fill: ${node.fill};`);
  } else if (node.type !== 'image') {
    declarations.push(`background: ${node.fill};`);
  }

  if (node.strokeWidth > 0 && node.stroke.length > 0) {
    declarations.push(`border: ${px(node.strokeWidth)} solid ${node.stroke};`);
  }
  if (node.type === 'ellipse') {
    declarations.push('border-radius: 50%;');
  } else if (node.cornerRadius > 0) {
    declarations.push(`border-radius: ${px(node.cornerRadius)};`);
  }
  if (node.opacity !== 1) {
    declarations.push(`opacity: ${cssNumber(node.opacity)};`);
  }
  if (node.rotation !== 0) {
    declarations.push(`transform: rotate(${cssNumber(node.rotation)}deg);`);
  }

  if (node.type === 'image') {
    declarations.push(
      `object-fit: ${node.fit === 'fit' ? 'contain' : node.fit === 'crop' ? 'cover' : 'fill'};`,
    );
  }

  const layout = layoutForNode(node);
  if (layout !== null) {
    declarations.push(
      'display: flex;',
      `flex-direction: ${layout.direction === 'horizontal' ? 'row' : 'column'};`,
      `padding: ${px(layout.paddingTop)} ${px(layout.paddingRight)} ${px(layout.paddingBottom)} ${px(layout.paddingLeft)};`,
      `gap: ${px(layout.gap)};`,
      `justify-content: ${justifyContent(layout.mainAxisAlignment)};`,
      `align-items: ${alignItems(layout.crossAxisAlignment)};`,
    );
  }
  if ((node.type === 'frame' || node.type === 'component') && node.clipContent === true) {
    declarations.push('overflow: hidden;');
  }
  if (!node.visible) {
    declarations.push('display: none;');
  }
  return declarations.join('\n');
}

export function inspectNode(document: ProjectDocument, nodeId: string): NodeInspection {
  const node = nodeOrThrow(document, nodeId);
  return {
    nodeId: node.id,
    type: node.type,
    name: node.name,
    groups: propertyGroups(node),
    css: cssForNode(node),
  };
}
