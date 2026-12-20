/**
 * Rising-bar SVG effort level glyph.
 * Adapted from MIT-licensed pingdotgg/t3code (`apps/web/src/components/chat/EffortGlyph.tsx`).
 */
import React from 'react';
import type { AgentSelectOption } from '../../types.js';

const GLYPH_HEIGHT_SM = 14;
const GLYPH_HEIGHT_XS = 12;
const BASELINE_INSET = 2;
const MAX_BARS = 7;

const NAMED_LEVELS = new Set(['ultracode', 'max', 'default', 'auto', 'ultra', 'persistent']);
const OFF_LEVELS = new Set(['off', 'none']);

export interface ResolvedEffortGlyph {
  count: number;
  filled: number;
  special: string | null;
  label: string;
}

/**
 * Maps an effort select list and current value to rising bars: one per ordinary level,
 * filled up to the current level, with an off/none level rendered as zero filled bars.
 */
export function resolveEffortGlyph(
  options: readonly AgentSelectOption[],
  current: string | null | undefined,
): ResolvedEffortGlyph | null {
  if (!current) return null;
  const listed = options.filter(option => !NAMED_LEVELS.has(option.value.toLowerCase()));
  if (listed.length < 2 || listed.length > MAX_BARS) return null;
  const levels = OFF_LEVELS.has(listed.at(-1)!.value.toLowerCase()) ? [...listed].reverse() : listed;
  const startsAtOff = OFF_LEVELS.has(levels[0]!.value.toLowerCase());
  const count = startsAtOff ? levels.length - 1 : levels.length;
  if (count < 1) return null;

  const lowerCurrent = current.toLowerCase();
  if (NAMED_LEVELS.has(lowerCurrent)) {
    const label = options.find(option => option.value === current)?.name ?? current;
    return { count, filled: count, special: label, label };
  }

  const index = levels.findIndex(option => option.value === current);
  if (index < 0) return null;
  return {
    count,
    filled: startsAtOff ? index : index + 1,
    special: null,
    label: levels[index]!.name,
  };
}

/** Bar heights that rise by whole-pixel steps so bars stay crisp on 1x displays. */
export function effortBarHeights(count: number, maxBar: number): number[] {
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)));
  return Array.from({ length: count }, (_, index) => Math.max(2, maxBar - (count - 1 - index) * step));
}

export interface EffortGlyphProps {
  count: number;
  filled: number;
  size?: 'xs' | 'sm';
}

export const EffortGlyph: React.FC<EffortGlyphProps> = ({ count, filled, size = 'sm' }) => {
  const height = size === 'xs' ? GLYPH_HEIGHT_XS : GLYPH_HEIGHT_SM;
  const step = 4;
  const width = step * count - 2;
  const maxBar = height - BASELINE_INSET;

  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width, height }}
      className="effort-glyph"
      data-composer-effort-glyph="true"
    >
      {effortBarHeights(count, maxBar).map((barHeight, index) => {
        const x = index * step;
        return (
          <rect
            key={x}
            x={x}
            y={maxBar - barHeight}
            width={2}
            height={barHeight}
            rx={0.5}
            fill="currentColor"
            opacity={index < filled ? 1 : 0.35}
          />
        );
      })}
    </svg>
  );
};
