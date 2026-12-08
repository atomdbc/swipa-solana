import { useEffect, useRef, useState } from 'react';
import type { PricePoint } from './live';
import { localTime } from './format';

type Props = {
  points: PricePoint[];
  target: number | null;
  startMs: number;
  endMs: number;
  now: number;
};

const PAD = { top: 14, right: 74, bottom: 22, left: 4 };

export function Chart({ points, target, startMs, endMs, now }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 360, h: 260 });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ w: width, h: height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { w, h } = size;
  const values = points.map((p) => p.p);
  if (target !== null) values.push(target);
  const last = points[points.length - 1] ?? null;
  const direction = last && target !== null ? (last.p >= target ? 'up' : 'down') : 'flat';

  let lo = values.length ? Math.min(...values) : 0;
  let hi = values.length ? Math.max(...values) : 1;
  const minSpan = Math.max(20, (target ?? hi) * 0.0006);
  if (hi - lo < minSpan) { const mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
  const padY = (hi - lo) * 0.12;
  lo -= padY; hi += padY;

  const innerW = w - PAD.left - PAD.right;
  const innerH = h - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - startMs) / (endMs - startMs)) * innerW;
  const y = (p: number) => PAD.top + (1 - (p - lo) / (hi - lo)) * innerH;

  const path = points
    .filter((p) => p.t >= startMs - 1000 && p.t <= endMs + 1000)
    .map((p, i) => `${i ? 'L' : 'M'}${x(Math.min(Math.max(p.t, startMs), endMs)).toFixed(1)},${y(p.p).toFixed(1)}`)
    .join('');

  const tagYs = [target, last?.p ?? null].filter((v): v is number => v !== null).map(y);
  const ticks = [hi - padY, (hi + lo) / 2, lo + padY].filter((t) => tagYs.every((ty) => Math.abs(y(t) - ty) > 16));
  const nowX = x(Math.min(Math.max(now, startMs), endMs));
  const midMs = startMs + (endMs - startMs) / 2;

  return (
    <div className="chart" ref={box}>
      <svg width={w} height={h} role="img" aria-label="Bitcoin price this round against the price to beat">
        {ticks.map((t) => (
          <g key={t}>
            <line className="chart-grid" x1={PAD.left} x2={w - PAD.right} y1={y(t)} y2={y(t)} />
            <text className="chart-axis" x={w - PAD.right + 8} y={y(t) + 4}>{Math.round(t).toLocaleString('en-US')}</text>
          </g>
        ))}
        {[startMs, midMs, endMs].map((t, i) => (
          <text key={t} className="chart-axis" x={x(t)} y={h - 4} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>
            {localTime(t / 1000)}
          </text>
        ))}
        {now > startMs && now < endMs && <line className="chart-now" x1={nowX} x2={nowX} y1={PAD.top} y2={h - PAD.bottom} />}
        {target !== null && (
          <g>
            <line className="chart-target" x1={PAD.left} x2={w - PAD.right} y1={y(target)} y2={y(target)} />
            <rect className="chart-tag is-target" x={w - PAD.right + 2} y={y(target) - 10} width={PAD.right - 4} height={20} rx={4} />
            <text className="chart-tag-text is-target" x={w - PAD.right + 8} y={y(target) + 4}>{Math.round(target).toLocaleString('en-US')}</text>
          </g>
        )}
        {path && <path className={`chart-trace is-${direction}`} d={path} />}
        {last && last.t >= startMs && (
          <g className={`chart-latest is-${direction}`}>
            <circle cx={x(Math.min(last.t, endMs))} cy={y(last.p)} r={4.5} />
            <rect x={w - PAD.right + 2} y={y(last.p) - 10} width={PAD.right - 4} height={20} rx={4} />
            <text x={w - PAD.right + 8} y={y(last.p) + 4}>{Math.round(last.p).toLocaleString('en-US')}</text>
          </g>
        )}
      </svg>
      {!points.length && <p className="chart-empty">Waiting for the first price of this round…</p>}
    </div>
  );
}
