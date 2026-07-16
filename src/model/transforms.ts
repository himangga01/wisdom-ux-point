import type { ProjectDocument, SceneNode } from './types.js';

export interface Point {
  x: number;
  y: number;
}

export interface AffineTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

const identity: AffineTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function multiply(left: AffineTransform, right: AffineTransform): AffineTransform {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f,
  };
}

function translation(x: number, y: number): AffineTransform {
  return { ...identity, e: x, f: y };
}

function rotation(degrees: number): AffineTransform {
  const radians = degrees * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  return { a: cosine, b: sine, c: -sine, d: cosine, e: 0, f: 0 };
}

function nodeTransform(node: SceneNode): AffineTransform {
  const centerX = node.width / 2;
  const centerY = node.height / 2;
  return multiply(
    translation(node.x, node.y),
    multiply(
      translation(centerX, centerY),
      multiply(rotation(node.rotation), translation(-centerX, -centerY)),
    ),
  );
}

function apply(transform: AffineTransform, point: Point): Point {
  return {
    x: transform.a * point.x + transform.c * point.y + transform.e,
    y: transform.b * point.x + transform.d * point.y + transform.f,
  };
}

function invert(transform: AffineTransform): AffineTransform {
  const determinant = transform.a * transform.d - transform.b * transform.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < Number.EPSILON) {
    throw new Error('Coordinate transform is not invertible');
  }
  return {
    a: transform.d / determinant,
    b: -transform.b / determinant,
    c: -transform.c / determinant,
    d: transform.a / determinant,
    e: (transform.c * transform.f - transform.d * transform.e) / determinant,
    f: (transform.b * transform.e - transform.a * transform.f) / determinant,
  };
}

export function parentWorldTransform(
  document: ProjectDocument,
  parentId: string | null,
): AffineTransform {
  const ancestors: SceneNode[] = [];
  const visited = new Set<string>();
  let currentId = parentId;
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node = document.nodes[currentId];
    if (node === undefined) break;
    ancestors.push(node);
    currentId = node.parentId;
  }
  return ancestors.reverse().reduce(
    (world, node) => multiply(world, nodeTransform(node)),
    identity,
  );
}

/** Serializes the complete future-parent coordinate system for an SVG transform. */
export function parentWorldTransformMatrix(
  document: ProjectDocument,
  parentId: string | null,
): string {
  const transform = parentWorldTransform(document, parentId);
  return `matrix(${transform.a} ${transform.b} ${transform.c} ${transform.d} ${transform.e} ${transform.f})`;
}

/** Maps a page/world point into the local coordinate system of a future parent. */
export function worldPointToParent(
  document: ProjectDocument,
  parentId: string | null,
  point: Point,
): Point {
  return apply(invert(parentWorldTransform(document, parentId)), point);
}

/** Returns the node x/y anchor in page/world coordinates, excluding its own rotation. */
export function nodeWorldAnchor(document: ProjectDocument, nodeId: string): Point {
  const node = document.nodes[nodeId];
  if (node === undefined) throw new Error(`Node ${nodeId} is missing`);
  return apply(parentWorldTransform(document, node.parentId), { x: node.x, y: node.y });
}
