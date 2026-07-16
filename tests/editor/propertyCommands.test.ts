import { describe, expect, it } from 'vitest';

import {
  buildAutoLayoutCommand,
  buildComponentCommand,
  buildDetachCommand,
  buildGeometryCommand,
  buildInstanceCommand,
  buildOverrideCommand,
  buildPrototypeCommand,
} from '../../src/editor/propertyCommands.js';
import { applyCommand } from '../../src/model/reducer.js';
import type { ComponentNode, FrameNode, InstanceNode, ProjectDocument, TextNode } from '../../src/model/types.js';
import { rectDocument, twoPageDocument } from './fixtures.js';

function componentDocument(): ProjectDocument {
  const document = rectDocument();
  const frame = document.nodes['frame-1'] as FrameNode;
  const component: ComponentNode = {
    ...frame,
    type: 'component',
    name: '카드',
    componentKey: 'card',
    children: ['label-1'],
  };
  const label: TextNode = {
    ...document.nodes['rect-1']!,
    id: 'label-1',
    type: 'text',
    name: '제목',
    parentId: component.id,
    text: '기본 제목',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'left',
  };
  const instance: InstanceNode = {
    ...document.nodes['rect-1']!,
    id: 'instance-1',
    type: 'instance',
    name: '카드 인스턴스',
    parentId: null,
    componentId: component.id,
    overrides: { 'label-1': { text: '로컬 제목' } },
  };
  document.pages['page-1']!.rootIds = [component.id, instance.id];
  document.nodes = { [component.id]: component, [label.id]: label, [instance.id]: instance };
  return document;
}

describe('pure property command builders', () => {
  it('validates numeric geometry before creating a canonical patch', () => {
    expect(() => buildGeometryCommand('rect-1', {
      x: 'Infinity', y: '0', width: '120', height: '80', rotation: '0',
    })).toThrow('유한한 숫자');

    expect(buildGeometryCommand('rect-1', {
      x: '12', y: '8', width: '180', height: '90', rotation: '-5',
    })).toEqual({
      type: 'updateNode',
      nodeId: 'rect-1',
      patch: { x: 12, y: 8, width: 180, height: 90, rotation: -5 },
    });
  });

  it('builds Auto Layout and prototype commands only from valid semantic values', () => {
    const autoLayoutDocument = rectDocument();
    const withAutoLayout = applyCommand(
      autoLayoutDocument,
      buildAutoLayoutCommand(
        'frame-1',
        true,
        { horizontal: 'hug', vertical: 'fixed' },
        {
          direction: 'vertical',
          paddingTop: '8',
          paddingRight: '12',
          paddingBottom: '8',
          paddingLeft: '12',
          gap: '24',
          mainAxisAlignment: 'center',
          crossAxisAlignment: 'start',
        },
      ),
    ).document;
    expect(withAutoLayout.nodes['frame-1']).toMatchObject({
      horizontalSizing: 'hug',
      verticalSizing: 'fixed',
      autoLayout: { direction: 'vertical', gap: 24, mainAxisAlignment: 'center' },
    });

    const document = rectDocument();
    expect(() => buildPrototypeCommand('rect-1', 'navigate', 'outside', document)).toThrow(
      '문서 페이지',
    );

    const prototypeDocument = twoPageDocument();
    const withPrototype = applyCommand(
      prototypeDocument,
      buildPrototypeCommand('rect-1', 'navigate', 'page-2', prototypeDocument),
    ).document;
    expect(withPrototype.nodes['rect-1']?.prototypeInteraction).toEqual({
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-2',
    });
  });

  it('applies an Instance override through the reducer', () => {
    const document = componentDocument();
    const instance = document.nodes['instance-1'] as InstanceNode;
    const target = document.nodes['label-1'];
    const withOverride = applyCommand(
      document,
      buildOverrideCommand(instance, target, {
        text: '저장된 제목',
        fill: '#123456',
        visible: false,
      }),
    ).document;

    expect((withOverride.nodes['instance-1'] as InstanceNode).overrides['label-1']).toEqual({
      text: '저장된 제목',
      fill: '#123456',
      visible: false,
    });
  });

  it('converts a Frame and creates an Instance with reducer-valid commands', () => {
    const frameDocument = rectDocument();
    const converted = applyCommand(
      frameDocument,
      buildComponentCommand(frameDocument, frameDocument.nodes['frame-1'] as FrameNode),
    ).document;
    expect(converted.nodes['frame-1']).toMatchObject({ type: 'component', children: ['rect-1'] });

    const components = componentDocument();
    const withInstance = applyCommand(
      components,
      buildInstanceCommand(components, components.nodes['frame-1'] as ComponentNode),
    ).document;
    expect(Object.values(withInstance.nodes)).toContainEqual(
      expect.objectContaining({ type: 'instance', componentId: 'frame-1', rootOverrides: {} }),
    );
  });

  it('materializes detach as one reducer-valid batch', () => {
    const document = componentDocument();
    const detached = applyCommand(
      document,
      buildDetachCommand(document, document.nodes['instance-1'] as InstanceNode),
    ).document;
    expect(detached.nodes['instance-1']).toMatchObject({ type: 'frame' });
    expect(detached.nodes['instance-1']?.children).toHaveLength(1);
  });
});
