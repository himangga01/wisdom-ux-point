import { describe, expect, it } from 'vitest';

import { createDefaultDocument } from '../../src/model/factory.js';
import { inspectNode } from '../../src/model/inspect.js';
import type {
  ComponentNode,
  EllipseNode,
  FrameNode,
  ImageNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  SvgNode,
  TextNode,
} from '../../src/model/types.js';

function commonNode(id: string, parentId: string | null) {
  return {
    id,
    name: id,
    parentId,
    children: [] as string[],
    x: 24,
    y: 36,
    width: 120,
    height: 80,
    rotation: 15,
    visible: true,
    locked: false,
    opacity: 0.75,
    fill: '#0ea5e9',
    stroke: '#082f49',
    strokeWidth: 2,
    cornerRadius: 12,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
}

function inspectFixture(): ProjectDocument {
  const document = createDefaultDocument('Inspect fixture');
  const parent = document.nodes['frame-product'] as FrameNode;
  const rect: RectNode = { ...commonNode('rect-1', parent.id), type: 'rect' };
  const text: TextNode = {
    ...commonNode('text-1', parent.id),
    type: 'text',
    text: 'Inspect me',
    fontFamily: 'Inter',
    fontSize: 18,
    fontWeight: 600,
    lineHeight: 28,
    textAlign: 'center',
  };
  parent.children = [rect.id, text.id];
  document.nodes[rect.id] = rect;
  document.nodes[text.id] = text;
  return document;
}

describe('inspectNode', () => {
  it('projects JSON-safe property groups and CSS from canonical geometry', () => {
    const inspection = inspectNode(inspectFixture(), 'rect-1');

    expect(inspection).toMatchObject({
      nodeId: 'rect-1',
      type: 'rect',
      name: 'rect-1',
      groups: expect.arrayContaining([
        {
          id: 'geometry',
          label: 'Geometry',
          properties: {
            x: 24,
            y: 36,
            width: 120,
            height: 80,
            rotation: 15,
          },
        },
      ]),
    });
    expect(inspection.css).toContain('left: 24px;');
    expect(inspection.css).toContain('top: 36px;');
    expect(inspection.css).toContain('width: 120px;');
    expect(inspection.css).toContain('height: 80px;');
    expect(inspection.css).toContain('background: #0ea5e9;');
    expect(inspection.css).toContain('border: 2px solid #082f49;');
    expect(inspection.css).toContain('border-radius: 12px;');
    expect(inspection.css).toContain('opacity: 0.75;');
    expect(inspection.css).toContain('transform: rotate(15deg);');
    expect(JSON.parse(JSON.stringify(inspection))).toEqual(inspection);
  });

  it('projects text typography as CSS', () => {
    const inspection = inspectNode(inspectFixture(), 'text-1');

    expect(inspection.css).toContain('color: #0ea5e9;');
    expect(inspection.css).toContain('font-family: Inter;');
    expect(inspection.css).toContain('font-size: 18px;');
    expect(inspection.css).toContain('font-weight: 600;');
    expect(inspection.css).toContain('line-height: 28px;');
    expect(inspection.css).toContain('text-align: center;');
  });

  it('projects Auto layout properties as flexbox CSS', () => {
    const document = inspectFixture();
    const frame = document.nodes['frame-product'] as FrameNode;
    frame.autoLayout = {
      direction: 'horizontal',
      paddingTop: 8,
      paddingRight: 12,
      paddingBottom: 16,
      paddingLeft: 20,
      gap: 6,
      mainAxisAlignment: 'space-between',
      crossAxisAlignment: 'center',
    };

    const inspection = inspectNode(document, frame.id);

    expect(inspection.css).toContain('display: flex;');
    expect(inspection.css).toContain('flex-direction: row;');
    expect(inspection.css).toContain('padding: 8px 12px 16px 20px;');
    expect(inspection.css).toContain('gap: 6px;');
    expect(inspection.css).toContain('justify-content: space-between;');
    expect(inspection.css).toContain('align-items: center;');

    frame.visible = false;
    expect(inspectNode(document, frame.id).css.trim()).toMatch(/display: none;$/);
  });

  it('projects ellipse shape, image fitting, SVG fill, and frame clipping CSS', () => {
    const document = inspectFixture();
    const frame = document.nodes['frame-product'] as FrameNode;
    const ellipse: EllipseNode = {
      ...commonNode('ellipse-1', frame.id),
      type: 'ellipse',
      cornerRadius: 0,
    };
    const image: ImageNode = {
      ...commonNode('image-1', frame.id),
      type: 'image',
      assetId: 'asset-1',
      fit: 'crop',
    };
    const svg: SvgNode = {
      ...commonNode('svg-1', frame.id),
      type: 'svg',
      assetId: 'asset-1',
    };
    frame.children.push(ellipse.id, image.id, svg.id);
    document.nodes[ellipse.id] = ellipse;
    document.nodes[image.id] = image;
    document.nodes[svg.id] = svg;
    document.assets['asset-1'] = {
      id: 'asset-1',
      mimeType: 'image/png',
      size: 10,
      relativePath: 'assets/asset-1.png',
    };

    expect(inspectNode(document, ellipse.id).css).toContain('border-radius: 50%;');
    expect(inspectNode(document, image.id).css).toContain('object-fit: cover;');
    expect(inspectNode(document, svg.id).css).toContain('fill: #0ea5e9;');
    expect(inspectNode(document, frame.id).css).toContain('overflow: hidden;');
  });

  it('projects component source metadata for masters and instances', () => {
    const document = inspectFixture();
    const frame = document.nodes['frame-product'] as FrameNode;
    const component: ComponentNode = {
      ...commonNode('component-1', frame.id),
      type: 'component',
      componentKey: 'button-primary',
      autoLayout: null,
    };
    const instance: InstanceNode = {
      ...commonNode('instance-1', frame.id),
      type: 'instance',
      componentId: component.id,
      overrides: { 'master-label': { text: 'Local label' } },
    };
    frame.children.push(component.id, instance.id);
    document.nodes[component.id] = component;
    document.nodes[instance.id] = instance;

    expect(inspectNode(document, component.id).groups).toContainEqual({
      id: 'component',
      label: 'Component',
      properties: { componentKey: 'button-primary' },
    });
    expect(inspectNode(document, instance.id).groups).toContainEqual({
      id: 'component',
      label: 'Component',
      properties: { componentId: 'component-1', overrideCount: 1 },
    });
  });

  it('projects prototype interaction without undefined JSON values', () => {
    const document = inspectFixture();
    const rect = document.nodes['rect-1'] as RectNode;
    rect.prototypeInteraction = {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-complete',
    };

    const inspection = inspectNode(document, rect.id);

    expect(inspection.groups).toContainEqual({
      id: 'prototype',
      label: 'Prototype',
      properties: {
        trigger: 'click',
        action: 'navigate',
        destinationPageId: 'page-complete',
      },
    });
    expect(JSON.parse(JSON.stringify(inspection))).toEqual(inspection);
  });

  it('rejects an unknown node id', () => {
    expect(() => inspectNode(inspectFixture(), 'missing')).toThrow(/missing|not found/i);
  });
});
