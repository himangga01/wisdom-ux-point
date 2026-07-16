// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Preview } from '../../src/editor/Preview.js';
import type { ComponentNode, FrameNode, InstanceNode, ProjectDocument, RectNode, TextNode } from '../../src/model/types.js';
import { expansionDocument, rectDocument } from './fixtures.js';

function prototypeDocument(): ProjectDocument {
  const document = rectDocument();
  const frameA = document.nodes['frame-1'] as FrameNode;
  frameA.id = 'frame-a';
  frameA.name = '상품 상세 화면';
  frameA.x = 0;
  frameA.y = 0;
  frameA.children = ['title-a', 'button-a'];
  const titleA: TextNode = {
    ...document.nodes['rect-1']!,
    id: 'title-a',
    type: 'text',
    name: '상품 상세 제목',
    parentId: frameA.id,
    text: '상품 상세',
    fontFamily: 'Inter',
    fontSize: 24,
    fontWeight: 700,
    lineHeight: 32,
    textAlign: 'left',
  };
  const buttonA: RectNode = {
    ...document.nodes['rect-1']!,
    id: 'button-a',
    name: '결제 버튼',
    parentId: frameA.id,
    y: 120,
    prototypeInteraction: {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-b',
    },
  };
  const frameB: FrameNode = {
    ...frameA,
    id: 'frame-b',
    name: '결제 완료 화면',
    children: ['title-b'],
  };
  const titleB: TextNode = {
    ...titleA,
    id: 'title-b',
    name: '결제 완료 제목',
    parentId: frameB.id,
    text: '결제 완료',
  };
  document.pageOrder = ['page-a', 'page-b'];
  document.pages = {
    'page-a': { id: 'page-a', name: '상품 상세', rootIds: [frameA.id], flowStart: true },
    'page-b': { id: 'page-b', name: '결제 완료', rootIds: [frameB.id] },
  };
  document.nodes = {
    [frameA.id]: frameA,
    [titleA.id]: titleA,
    [buttonA.id]: buttonA,
    [frameB.id]: frameB,
    [titleB.id]: titleB,
  };
  return document;
}

function clippedInstanceDocument(): ProjectDocument {
  const document = prototypeDocument();
  const frame = document.nodes['frame-a'] as FrameNode;
  const component: ComponentNode = {
    ...frame,
    id: 'component-clip',
    type: 'component',
    name: '클립 컴포넌트',
    children: ['master-button'],
    componentKey: 'clip-card',
    clipContent: true,
    height: 100,
  };
  const masterButton: RectNode = {
    ...(document.nodes['button-a'] as RectNode),
    id: 'master-button',
    parentId: component.id,
    y: 120,
  };
  const {
    componentKey: _componentKey,
    autoLayout: _autoLayout,
    clipContent: _clipContent,
    type: _type,
    ...base
  } = component;
  const instance: InstanceNode = {
    ...base,
    id: 'instance-clip',
    type: 'instance',
    name: '클립 인스턴스',
    children: [],
    componentId: component.id,
    overrides: {},
  };
  document.pages['page-a']!.rootIds = [instance.id];
  document.nodes = {
    [component.id]: component,
    [masterButton.id]: masterButton,
    [instance.id]: instance,
    'frame-b': document.nodes['frame-b']!,
    'title-b': document.nodes['title-b']!,
  };
  return document;
}

afterEach(cleanup);

describe('prototype preview', () => {
  it('shows a bounded fallback when component expansion exceeds the editor budget', () => {
    expect(() => render(
      <Preview document={expansionDocument()} startPageId="page-1" onClose={vi.fn()} />,
    )).not.toThrow();

    expect(screen.getByTestId('node-expansion-root')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('컴포넌트 확장이 안전 한도');
  });

  it('renders only each page designated start root across navigation', async () => {
    const document = prototypeDocument();
    const alternateA = structuredClone(document.nodes['frame-a'] as FrameNode);
    alternateA.id = 'frame-a-alt';
    alternateA.name = '숨겨진 A 루트';
    alternateA.children = [];
    const alternateB = structuredClone(document.nodes['frame-b'] as FrameNode);
    alternateB.id = 'frame-b-alt';
    alternateB.name = '숨겨진 B 루트';
    alternateB.children = [];
    document.nodes[alternateA.id] = alternateA;
    document.nodes[alternateB.id] = alternateB;
    document.pages['page-a']!.rootIds.push(alternateA.id);
    document.pages['page-a']!.flowStartNodeId = 'frame-a';
    document.pages['page-b']!.rootIds.push(alternateB.id);
    document.pages['page-b']!.flowStartNodeId = 'frame-b';

    render(<Preview document={document} startPageId="page-a" onClose={() => {}} />);

    expect(screen.queryByTestId('node-frame-a-alt')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('preview-hotspot'));
    expect(screen.getByTestId('node-frame-b')).toBeInTheDocument();
    expect(screen.queryByTestId('node-frame-b-alt')).not.toBeInTheDocument();
  });
  it('focuses inside, traps Tab, and closes with Escape', async () => {
    const onClose = vi.fn();
    render(<Preview document={prototypeDocument()} startPageId="page-a" onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: '프로토타입 미리보기' });
    const close = screen.getByRole('button', { name: '미리보기 닫기' });
    const hotspot = screen.getByTestId('preview-hotspot');

    await waitFor(() => expect(close).toHaveFocus());
    hotspot.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(hotspot).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('navigates on click and returns with back', async () => {
    const user = userEvent.setup();
    render(<Preview document={prototypeDocument()} startPageId="page-a" onClose={() => {}} />);

    await user.click(screen.getByTestId('preview-hotspot'));
    expect(screen.getByText('결제 완료')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '뒤로' }));
    expect(screen.getByText('상품 상세')).toBeInTheDocument();
  });

  it('keeps same-page and rapid duplicate navigation out of back history', async () => {
    const document = prototypeDocument();
    const button = document.nodes['button-a'] as RectNode;
    button.prototypeInteraction = {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-a',
    };
    const view = render(<Preview document={document} startPageId="page-a" onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('preview-hotspot'));
    expect(screen.getByRole('button', { name: '뒤로' })).toBeDisabled();

    const navigationDocument = prototypeDocument();
    view.rerender(<Preview document={navigationDocument} startPageId="page-a" onClose={() => {}} />);
    const hotspot = screen.getByTestId('preview-hotspot');
    fireEvent.click(hotspot);
    fireEvent.click(hotspot);
    expect(screen.getByText('결제 완료')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '뒤로' }));
    expect(screen.getByText('상품 상세')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '뒤로' })).toBeDisabled();
  });

  it('clips Frame and Instance hotspots to the same child bounds as NodeView', () => {
    const frameDocument = prototypeDocument();
    (frameDocument.nodes['frame-a'] as FrameNode).height = 100;
    const view = render(<Preview document={frameDocument} startPageId="page-a" onClose={() => {}} />);
    const frameClip = screen.getByTestId('preview-hotspot-clip-frame-a');
    expect(frameClip).toHaveAttribute('clip-path', expect.stringContaining('preview-hotspot-clip'));
    expect(frameClip).toContainElement(screen.getByTestId('preview-hotspot'));

    view.unmount();
    render(<Preview document={clippedInstanceDocument()} startPageId="page-a" onClose={() => {}} />);
    const instanceClip = screen.getByTestId('preview-hotspot-clip-instance-clip');
    expect(instanceClip).toHaveAttribute('clip-path', expect.stringContaining('preview-hotspot-clip'));
    expect(instanceClip).toContainElement(screen.getByTestId('preview-hotspot'));
  });

  it('uses the flow start when the requested page is unavailable and renders NodeView read-only', () => {
    render(<Preview document={prototypeDocument()} startPageId="missing-page" onClose={() => {}} />);

    expect(screen.getByText('상품 상세')).toBeInTheDocument();
    expect(screen.getByTestId('node-frame-a')).toHaveAttribute('pointer-events', 'none');
  });

  it('blocks prototype destinations outside the document page whitelist', () => {
    const document = prototypeDocument();
    (document.nodes['button-a'] as RectNode).prototypeInteraction = {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'https://example.com',
    };
    render(<Preview document={document} startPageId="page-a" onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('preview-hotspot'));

    expect(screen.getByRole('alert')).toHaveTextContent('문서 안의 페이지로만 이동할 수 있습니다');
    expect(screen.getByText('상품 상세')).toBeInTheDocument();
  });
});
