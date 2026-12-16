'use client';

import { useId } from 'react';
import {
  ALLMOVA_COMPACT_BOX,
  ALLMOVA_FULL_BOX,
  ALLMOVA_LIME,
  ALLMOVA_LIME_BRIGHT,
  ALLMOVA_LIME_DEEP,
  ALLMOVA_MARK_CONTENT,
  ALLMOVA_MARK_LIME_PATHS,
  ALLMOVA_MARK_VIEWBOX,
  ALLMOVA_MARK_WHITE_PATHS,
  ALLMOVA_WHITE,
  ALLMOVA_WHITE_SHADE,
  ALLMOVA_WORDMARK,
  allmovaLambdaPath,
  type AllmovaLogoVariant,
} from '@/lib/allmovaBrand';

export {
  ALLMOVA_CHARCOAL,
  ALLMOVA_LIME,
  ALLMOVA_LIME_HOVER,
  ALLMOVA_OLIVE,
  ALLMOVA_SURFACE,
  allmovaFontStack,
  allmovaMarkDataUrl,
  allmovaMarkSvg,
  drawAllmovaLogoOnCanvas,
  drawAllmovaMarkOnCanvas,
} from '@/lib/allmovaBrand';
export type {
  AllmovaLogoDrawOptions,
  AllmovaLogoVariant,
  AllmovaMarkSvgOptions,
} from '@/lib/allmovaBrand';

const SVG_FONT_STACK = 'var(--font-plus-jakarta),"Plus Jakarta Sans","Segoe UI",sans-serif';
const LABEL = `${ALLMOVA_WORDMARK} — Every Move Matters`;
const WORDMARK_TEXT = ALLMOVA_WORDMARK.slice(1);
const wordmarkStyle = { fontFamily: SVG_FONT_STACK, fontStyle: 'normal' } as const;
const MARK_VIEWBOX = `${ALLMOVA_MARK_CONTENT.x} ${ALLMOVA_MARK_CONTENT.y} ${ALLMOVA_MARK_CONTENT.width} ${ALLMOVA_MARK_CONTENT.height}`;

function MarkDefs({ limeId, whiteId }: { limeId: string; whiteId: string }) {
  return (
    <defs>
      <linearGradient id={limeId} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor={ALLMOVA_LIME_BRIGHT} />
        <stop offset="100%" stopColor={ALLMOVA_LIME_DEEP} />
      </linearGradient>
      <linearGradient id={whiteId} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={ALLMOVA_WHITE} />
        <stop offset="100%" stopColor={ALLMOVA_WHITE_SHADE} />
      </linearGradient>
    </defs>
  );
}

function MarkPaths({ limeId, whiteId }: { limeId: string; whiteId: string }) {
  return (
    <>
      {ALLMOVA_MARK_LIME_PATHS.map((d) => (
        <path key={d} d={d} fill={`url(#${limeId})`} />
      ))}
      {ALLMOVA_MARK_WHITE_PATHS.map((d) => (
        <path key={d} d={d} fill={`url(#${whiteId})`} />
      ))}
    </>
  );
}

/** Aspect-fit artwork inside a lockup, using the tight icon viewBox. */
function MarkInBox({
  x,
  y,
  width,
  height,
  limeId,
  whiteId,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  limeId: string;
  whiteId: string;
}) {
  return (
    <svg
      x={x}
      y={y}
      width={width}
      height={height}
      viewBox={MARK_VIEWBOX}
      preserveAspectRatio="xMidYMid meet"
    >
      <MarkPaths limeId={limeId} whiteId={whiteId} />
    </svg>
  );
}

type Props = {
  variant?: AllmovaLogoVariant;
  className?: string;
  /** Overrides the default responsive height. */
  height?: number;
};

export default function AllmovaLogo({ variant = 'full', className, height }: Props) {
  const id = useId().replace(/:/g, '');
  const limeId = `allmova-lime-${id}`;
  const whiteId = `allmova-white-${id}`;

  if (variant === 'icon-only') {
    const offsetX = (ALLMOVA_MARK_VIEWBOX - ALLMOVA_MARK_CONTENT.width) / 2;
    const offsetY = (ALLMOVA_MARK_VIEWBOX - ALLMOVA_MARK_CONTENT.height) / 2;
    return (
      <svg
        viewBox={`0 0 ${ALLMOVA_MARK_VIEWBOX} ${ALLMOVA_MARK_VIEWBOX}`}
        role="img"
        aria-label={LABEL}
        className={className ?? 'h-10 w-10'}
        height={height}
      >
        <MarkDefs limeId={limeId} whiteId={whiteId} />
        <svg
          x={offsetX}
          y={offsetY}
          width={ALLMOVA_MARK_CONTENT.width}
          height={ALLMOVA_MARK_CONTENT.height}
          viewBox={MARK_VIEWBOX}
        >
          <MarkPaths limeId={limeId} whiteId={whiteId} />
        </svg>
      </svg>
    );
  }

  if (variant === 'compact') {
    return (
      <svg
        viewBox={`0 0 ${ALLMOVA_COMPACT_BOX.width} ${ALLMOVA_COMPACT_BOX.height}`}
        role="img"
        aria-label={LABEL}
        className={className ?? 'h-8 w-auto'}
        height={height}
      >
        <MarkDefs limeId={limeId} whiteId={whiteId} />
        <MarkInBox x={0} y={4} width={84} height={56} limeId={limeId} whiteId={whiteId} />
        <g transform="translate(100 48) skewX(-8)">
          <path d={allmovaLambdaPath(40)} fill={ALLMOVA_WHITE} />
          <text
            x={40 * 0.66}
            y="0"
            fill={ALLMOVA_WHITE}
            fontSize="40"
            fontWeight="800"
            letterSpacing="-0.5"
            style={wordmarkStyle}
          >
            {WORDMARK_TEXT}
          </text>
        </g>
      </svg>
    );
  }

  return (
    <svg
      viewBox={`0 0 ${ALLMOVA_FULL_BOX.width} ${ALLMOVA_FULL_BOX.height}`}
      role="img"
      aria-label={LABEL}
      className={className ?? 'h-20 w-auto'}
      height={height}
    >
      <MarkDefs limeId={limeId} whiteId={whiteId} />
      <MarkInBox x={0} y={10} width={108} height={72} limeId={limeId} whiteId={whiteId} />
      <g transform="translate(120 68) skewX(-8)">
        <path d={allmovaLambdaPath(52)} fill={ALLMOVA_WHITE} />
        <text
          x={52 * 0.66}
          y="0"
          fill={ALLMOVA_WHITE}
          fontSize="52"
          fontWeight="800"
          letterSpacing="-0.5"
          style={wordmarkStyle}
        >
          {WORDMARK_TEXT}
        </text>
      </g>
      <text
        x="122"
        y="102"
        fill={ALLMOVA_WHITE}
        fontSize="12"
        fontWeight="700"
        letterSpacing="5"
        style={wordmarkStyle}
      >
        EVERY <tspan fill={ALLMOVA_LIME}>MOVE</tspan> MATTERS.
      </text>
    </svg>
  );
}
