import { createElement, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { IconNode } from './icons.js';
import './icons.css';

export function renderIconNodes(nodes: readonly IconNode[], instanceId: string): ReactNode[] {
  return nodes.map((node, index) => {
    const attributes = Object.fromEntries(
      Object.entries(node.attributes).map(([key, value]) => [
        key,
        key === 'id'
          ? `${instanceId}-${value}`
          : value.replace(/url\(#([^)]*)\)/g, `url(#${instanceId}-$1)`),
      ]),
    );
    return createElement(
      node.tag,
      { ...attributes, key: index },
      node.children && renderIconNodes(node.children, instanceId),
    );
  });
}

let iconViewportObserver: ResizeObserver | undefined;

/** 同时覆盖主题参数和局部 CSS 尺寸，使用实际 SVG 视口换算 CSS 像素。 */
export function useIconViewport(viewBox: string | undefined) {
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg || !viewBox) return;
    iconViewportObserver ??= new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (contentRect.width <= 0 || contentRect.height <= 0) continue;
        const icon = target as SVGSVGElement;
        const box = icon.viewBox.baseVal;
        const unitsPerPixel = Math.max(
          box.width / contentRect.width,
          box.height / contentRect.height,
        );
        icon.style.setProperty('--hh-icon-units-per-pixel', String(unitsPerPixel));
      }
    });
    const observer = iconViewportObserver;
    observer.observe(svg);
    return () => observer.unobserve(svg);
  }, [viewBox]);
  return ref;
}

/** 原图用填充轮廓画线。正值沿边外扩，负值用亮度遮罩沿边扣除。 */
export function FilledIconOutline({ id, children }: { id: string; children: ReactNode }) {
  const geometryId = `${id}-geometry`;
  const maskId = `${id}-outline-mask`;

  return (
    <>
      <defs>
        <g id={geometryId}>{children}</g>
        <mask
          id={maskId}
          maskUnits="userSpaceOnUse"
          x="-16"
          y="-16"
          width="48"
          height="48"
          style={{ maskType: 'luminance' }}
        >
          <rect x="-16" y="-16" width="48" height="48" fill="#fff" stroke="none" />
          <use
            href={`#${geometryId}`}
            color="#fff"
            stroke="#000"
            style={{ strokeWidth: 'max(0px, calc(0px - var(--hh-icon-outline-adjustment)))' }}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </mask>
      </defs>
      <use
        href={`#${geometryId}`}
        mask={`url(#${maskId})`}
        stroke="currentColor"
        style={{ strokeWidth: 'max(0px, var(--hh-icon-outline-adjustment))' }}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  );
}
