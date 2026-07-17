import { describe, expect, it } from 'vitest';

import { createDefaultDocument } from '../../src/model/factory.js';
import { layoutDocument } from '../../src/model/layout.js';
import { deepComponentMeasurementDocument } from './deepComponentFixture.js';
import type {
  AutoLayout,
  ComponentNode,
  FrameNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  SceneNode,
  SizingMode,
  TextNode,
} from '../../src/model/types.js';

function baseRect(
  id: string,
  parentId: string,
  options: Partial<Omit<RectNode, 'type'>> = {},
): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId,
    children: [],
    x: 0,
    y: 0,
    width: 40,
    height: 20,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: '',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
    ...options,
  };
}

function autoLayout(
  direction: AutoLayout['direction'],
  options: Partial<AutoLayout> = {},
): AutoLayout {
  return {
    direction,
    paddingTop: 0,
    paddingRight: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    gap: 0,
    mainAxisAlignment: 'start',
    crossAxisAlignment: 'start',
    ...options,
  };
}

function frame(
  id: string,
  parentId: string | null,
  children: string[],
  layout: AutoLayout,
  options: Partial<Omit<FrameNode, 'type'>> = {},
): FrameNode {
  return {
    ...baseRect(id, parentId ?? '', options),
    type: 'frame',
    parentId,
    children,
    width: 100,
    height: 100,
    autoLayout: layout,
    ...options,
  };
}

function documentWith(root: FrameNode, descendants: SceneNode[]): ProjectDocument {
  const document = createDefaultDocument('Layout fixture');
  document.pages['page-product']!.rootIds = [root.id];
  document.nodes = {
    [root.id]: root,
    'frame-complete': document.nodes['frame-complete']!,
  };
  for (const node of descendants) {
    document.nodes[node.id] = node;
  }
  return document;
}

function node(document: ProjectDocument, nodeId: string): SceneNode {
  const value = document.nodes[nodeId];
  if (value === undefined) {
    throw new Error(`Missing fixture node ${nodeId}`);
  }
  return value;
}

describe('layoutDocument', () => {
  it('measures a valid 9,999-node component dependency chain without the call stack', () => {
    const input = deepComponentMeasurementDocument();

    expect(() => layoutDocument(input)).not.toThrow();
  });

  it('measures a hug instance master before a hug parent regardless of storage order', () => {
    const root = frame(
      'root',
      null,
      ['instance', 'sibling'],
      autoLayout('horizontal', { gap: 10 }),
      { width: 1, height: 40, horizontalSizing: 'hug' },
    );
    const master: ComponentNode = {
      ...frame(
        'master',
        null,
        ['master-child'],
        autoLayout('horizontal'),
        { width: 1, height: 30, horizontalSizing: 'hug' },
      ),
      type: 'component',
      componentKey: 'hug-master',
    };
    const instance: InstanceNode = {
      ...baseRect('instance', root.id, { width: 1, height: 30 }),
      type: 'instance',
      componentId: master.id,
      overrides: {},
      rootOverrides: {},
    };
    const output = layoutDocument(documentWith(root, [
      instance,
      baseRect('sibling', root.id, { width: 40, height: 30 }),
      master,
      baseRect('master-child', master.id, { width: 80, height: 30 }),
    ]));

    expect(node(output, 'master')).toMatchObject({ width: 80 });
    expect(node(output, 'root')).toMatchObject({ width: 130 });
    expect(node(output, 'sibling')).toMatchObject({ x: 90 });
  });

  it('uses effective instance roots for horizontal fixed, hug, fill, and sibling placement', () => {
    const root = frame(
      'root',
      null,
      ['fixed-instance', 'hug-instance', 'fill-instance', 'sibling'],
      autoLayout('horizontal', {
        paddingTop: 10,
        paddingRight: 10,
        paddingBottom: 10,
        paddingLeft: 10,
        gap: 10,
      }),
      { width: 500, height: 200 },
    );
    const component = (id: string, width: number, height: number): ComponentNode => ({
      ...baseRect(id, '', { parentId: null, width, height }),
      type: 'component',
      componentKey: id,
      autoLayout: null,
    });
    const instance = (
      id: string,
      componentId: string,
      horizontalSizing: SizingMode,
      verticalSizing: SizingMode,
      rootOverrides: InstanceNode['rootOverrides'] = {},
    ): InstanceNode => ({
      ...baseRect(id, root.id, {
        width: 1,
        height: 1,
        horizontalSizing,
        verticalSizing,
      }),
      type: 'instance',
      componentId,
      overrides: {},
      rootOverrides,
    });
    const output = layoutDocument(documentWith(root, [
      component('fixed-master', 90, 40),
      component('hug-master', 70, 50),
      component('fill-master', 50, 60),
      instance('fixed-instance', 'fixed-master', 'fixed', 'fixed', { width: 100 }),
      instance('hug-instance', 'hug-master', 'hug', 'hug'),
      instance('fill-instance', 'fill-master', 'fill', 'fill'),
      baseRect('sibling', root.id, { width: 40, height: 30 }),
    ]));

    expect(node(output, 'fixed-instance')).toMatchObject({ x: 10, y: 10, width: 1, height: 1 });
    expect(node(output, 'hug-instance')).toMatchObject({ x: 120, y: 10, width: 1, height: 1 });
    expect(node(output, 'fill-instance')).toMatchObject({
      x: 200,
      y: 10,
      width: 1,
      height: 1,
      rootOverrides: { width: 240, height: 180 },
    });
    expect(node(output, 'sibling')).toMatchObject({ x: 450, y: 10, width: 40 });
  });

  it('uses effective instance roots for vertical allocation and cross-axis fill', () => {
    const root = frame(
      'root',
      null,
      ['fixed-instance', 'hug-instance', 'fill-instance'],
      autoLayout('vertical', {
        paddingTop: 10,
        paddingRight: 10,
        paddingBottom: 10,
        paddingLeft: 10,
        gap: 10,
      }),
      { width: 220, height: 400 },
    );
    const component = (id: string, width: number, height: number): ComponentNode => ({
      ...baseRect(id, '', { parentId: null, width, height }),
      type: 'component',
      componentKey: id,
      autoLayout: null,
    });
    const instance = (
      id: string,
      componentId: string,
      verticalSizing: SizingMode,
      horizontalSizing: SizingMode = 'fixed',
    ): InstanceNode => ({
      ...baseRect(id, root.id, { width: 1, height: 1, horizontalSizing, verticalSizing }),
      type: 'instance',
      componentId,
      overrides: {},
      rootOverrides: {},
    });
    const output = layoutDocument(documentWith(root, [
      component('fixed-master', 70, 60),
      component('hug-master', 90, 80),
      component('fill-master', 40, 20),
      instance('fixed-instance', 'fixed-master', 'fixed'),
      instance('hug-instance', 'hug-master', 'hug'),
      instance('fill-instance', 'fill-master', 'fill', 'fill'),
    ]));

    expect(node(output, 'fixed-instance')).toMatchObject({ x: 10, y: 10 });
    expect(node(output, 'hug-instance')).toMatchObject({ x: 10, y: 80 });
    expect(node(output, 'fill-instance')).toMatchObject({
      x: 10,
      y: 170,
      rootOverrides: { width: 200, height: 220 },
    });
  });

  it('measures leaf text hug sizing with a deterministic sans-serif fallback', () => {
    const root = frame(
      'root',
      null,
      ['label'],
      autoLayout('horizontal', { paddingLeft: 8, paddingRight: 8 }),
      { horizontalSizing: 'hug', verticalSizing: 'hug' },
    );
    const label: TextNode = {
      ...baseRect('label', 'root', {
        horizontalSizing: 'hug',
        verticalSizing: 'hug',
      }),
      type: 'text',
      text: 'LocalFrame',
      fontFamily: 'Missing Font',
      fontSize: 20,
      fontWeight: 400,
      lineHeight: 28,
      textAlign: 'left',
    };

    const output = layoutDocument(documentWith(root, [label]));

    expect(node(output, 'label')).toMatchObject({ width: 120, height: 28 });
    expect(node(output, 'root')).toMatchObject({ width: 136, height: 28 });
  });

  it('lays out horizontal fixed, hug, and fill children deterministically', () => {
    const root = frame(
      'root',
      null,
      ['fixed', 'hug', 'fill'],
      autoLayout('horizontal', {
        paddingTop: 16,
        paddingRight: 16,
        paddingBottom: 16,
        paddingLeft: 16,
        gap: 8,
      }),
      { width: 400, height: 100 },
    );
    const input = documentWith(root, [
      baseRect('fixed', 'root', { width: 80 }),
      baseRect('hug', 'root', { width: 56, horizontalSizing: 'hug' }),
      baseRect('fill', 'root', { width: 1, horizontalSizing: 'fill' }),
    ]);

    const output = layoutDocument(input);

    expect(node(output, 'fixed')).toMatchObject({ x: 16, width: 80 });
    expect(node(output, 'hug')).toMatchObject({ x: 104, width: 56 });
    expect(node(output, 'fill')).toMatchObject({ x: 168, width: 216 });
    expect(input.nodes.fill).toMatchObject({ x: 0, width: 1 });
  });

  it('measures nested hug frames from leaves upward', () => {
    const root = frame(
      'outer-frame',
      null,
      ['inner-frame'],
      autoLayout('horizontal', {
        paddingTop: 16,
        paddingRight: 16,
        paddingBottom: 16,
        paddingLeft: 16,
      }),
      { horizontalSizing: 'hug', verticalSizing: 'hug' },
    );
    const inner = frame(
      'inner-frame',
      'outer-frame',
      ['inner-a', 'inner-b'],
      autoLayout('horizontal', {
        paddingTop: 8,
        paddingRight: 10,
        paddingBottom: 8,
        paddingLeft: 10,
        gap: 12,
      }),
      { horizontalSizing: 'hug', verticalSizing: 'hug' },
    );
    const input = documentWith(root, [
      inner,
      baseRect('inner-a', 'inner-frame', { width: 40, height: 36 }),
      baseRect('inner-b', 'inner-frame', { width: 60, height: 28 }),
    ]);

    const output = layoutDocument(input);

    expect(node(output, 'inner-frame')).toMatchObject({ width: 132, height: 52 });
    expect(node(output, 'outer-frame')).toMatchObject({ width: 164, height: 84 });
  });

  it('lays out vertical fill and cross-axis fill using the inner bounds', () => {
    const root = frame(
      'root',
      null,
      ['fixed', 'fill'],
      autoLayout('vertical', {
        paddingTop: 10,
        paddingRight: 40,
        paddingBottom: 20,
        paddingLeft: 30,
        gap: 10,
        crossAxisAlignment: 'end',
      }),
      { width: 200, height: 300 },
    );
    const input = documentWith(root, [
      baseRect('fixed', 'root', { width: 40, height: 50 }),
      baseRect('fill', 'root', {
        width: 1,
        height: 1,
        horizontalSizing: 'fill',
        verticalSizing: 'fill',
      }),
    ]);

    const output = layoutDocument(input);

    expect(node(output, 'fixed')).toMatchObject({ x: 120, y: 10, width: 40, height: 50 });
    expect(node(output, 'fill')).toMatchObject({ x: 30, y: 70, width: 130, height: 210 });
  });

  it.each([
    ['start', 10, 70],
    ['center', 95, 155],
    ['end', 180, 240],
    ['space-between', 10, 240],
  ] as const)(
    'applies %s main-axis alignment',
    (mainAxisAlignment, firstX, secondX) => {
      const root = frame(
        'root',
        null,
        ['first', 'second'],
        autoLayout('horizontal', {
          paddingRight: 10,
          paddingLeft: 10,
          gap: 10,
          mainAxisAlignment,
        }),
        { width: 300, height: 100 },
      );
      const input = documentWith(root, [
        baseRect('first', 'root', { width: 50 }),
        baseRect('second', 'root', { width: 50 }),
      ]);

      const output = layoutDocument(input);

      expect(node(output, 'first').x).toBe(firstX);
      expect(node(output, 'second').x).toBe(secondX);
    },
  );

  it.each([
    ['start', 10],
    ['center', 40],
    ['end', 70],
  ] as const)('applies %s cross-axis alignment', (crossAxisAlignment, expectedY) => {
    const root = frame(
      'root',
      null,
      ['child'],
      autoLayout('horizontal', {
        paddingTop: 10,
        paddingBottom: 10,
        crossAxisAlignment,
      }),
      { width: 200, height: 100 },
    );
    const input = documentWith(root, [baseRect('child', 'root', { height: 20 })]);

    const output = layoutDocument(input);

    expect(node(output, 'child').y).toBe(expectedY);
  });

  it('rejects fill measurement on a hugging parent axis', () => {
    const root = frame(
      'root',
      null,
      ['fill'],
      autoLayout('horizontal'),
      { horizontalSizing: 'hug' },
    );
    const input = documentWith(root, [
      baseRect('fill', 'root', { horizontalSizing: 'fill' }),
    ]);

    expect(() => layoutDocument(input)).toThrow(/cyclic|fill.*hug/i);
  });

  it('rejects child cycles and non-finite geometry', () => {
    const cyclicRoot = frame('root', null, ['nested'], autoLayout('horizontal'));
    const nested = frame('nested', 'root', ['root'], autoLayout('vertical'));
    const cyclic = documentWith(cyclicRoot, [nested]);

    expect(() => layoutDocument(cyclic)).toThrow(/cycle/i);

    const nonFiniteRoot = frame('root', null, ['child'], autoLayout('horizontal'));
    const nonFinite = documentWith(nonFiniteRoot, [
      baseRect('child', 'root', { width: Number.POSITIVE_INFINITY }),
    ]);

    expect(() => layoutDocument(nonFinite)).toThrow(/finite|geometry/i);

    const nonFiniteRotation = documentWith(
      frame('root', null, ['child'], autoLayout('horizontal')),
      [baseRect('child', 'root', { rotation: Number.NaN })],
    );

    expect(() => layoutDocument(nonFiniteRotation)).toThrow(/finite|geometry/i);
  });

  it('splits remaining main-axis space evenly between fill children', () => {
    const root = frame(
      'root',
      null,
      ['fill-a', 'fill-b'],
      autoLayout('horizontal', { gap: 10 }),
      { width: 210 },
    );
    const fill = (id: string): RectNode =>
      baseRect(id, 'root', {
        width: 0,
        horizontalSizing: 'fill' as SizingMode,
      });
    const input = documentWith(root, [fill('fill-a'), fill('fill-b')]);

    const output = layoutDocument(input);

    expect(node(output, 'fill-a')).toMatchObject({ x: 0, width: 100 });
    expect(node(output, 'fill-b')).toMatchObject({ x: 110, width: 100 });
  });
});
