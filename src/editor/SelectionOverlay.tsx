import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export interface SelectionGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SelectionOverlayProps {
  geometry: SelectionGeometry;
  zoom: number;
  onHandlePointerDown(
    handle: ResizeHandle,
    event: ReactPointerEvent<SVGRectElement>,
  ): void;
  onHandleKeyDown?(
    handle: ResizeHandle,
    event: ReactKeyboardEvent<SVGRectElement>,
  ): void;
  selectionCount?: number;
}

const handleLabels: Record<ResizeHandle, string> = {
  nw: '왼쪽 위 크기 조절',
  n: '위쪽 크기 조절',
  ne: '오른쪽 위 크기 조절',
  e: '오른쪽 크기 조절',
  se: '오른쪽 아래 크기 조절',
  s: '아래쪽 크기 조절',
  sw: '왼쪽 아래 크기 조절',
  w: '왼쪽 크기 조절',
};

const handleCursors: Record<ResizeHandle, string> = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize',
};

export function SelectionOverlay({
  geometry,
  zoom,
  onHandlePointerDown,
  onHandleKeyDown,
  selectionCount = 1,
}: SelectionOverlayProps) {
  const size = 8 / zoom;
  const half = size / 2;
  const centerX = geometry.x + geometry.width / 2;
  const centerY = geometry.y + geometry.height / 2;
  const points: Record<ResizeHandle, [number, number]> = {
    nw: [geometry.x, geometry.y],
    n: [centerX, geometry.y],
    ne: [geometry.x + geometry.width, geometry.y],
    e: [geometry.x + geometry.width, centerY],
    se: [geometry.x + geometry.width, geometry.y + geometry.height],
    s: [centerX, geometry.y + geometry.height],
    sw: [geometry.x, geometry.y + geometry.height],
    w: [geometry.x, centerY],
  };

  return (
    <g
      className="selection-overlay"
      data-testid="selection-overlay"
      data-selection-count={selectionCount}
    >
      <rect
        className="selection-outline"
        x={geometry.x}
        y={geometry.y}
        width={geometry.width}
        height={geometry.height}
        fill="none"
        strokeWidth={1.5 / zoom}
        pointerEvents="none"
      />
      {selectionCount === 1 && (Object.keys(points) as ResizeHandle[]).map((handle) => {
        const point = points[handle];
        return (
          <rect
            key={handle}
            data-testid={`resize-handle-${handle}`}
            aria-label={handleLabels[handle]}
            role="button"
            tabIndex={0}
            className="resize-handle"
            x={point[0] - half}
            y={point[1] - half}
            width={size}
            height={size}
            rx={2 / zoom}
            strokeWidth={1.25 / zoom}
            pointerEvents="all"
            style={{ cursor: handleCursors[handle] }}
            onPointerDown={(event) => onHandlePointerDown(handle, event)}
            onKeyDown={(event) => onHandleKeyDown?.(handle, event)}
          />
        );
      })}
    </g>
  );
}
