// Minimal SVG chart kit following the dataviz method: single-hue series, thin marks, 4px rounded data-ends
// anchored at the baseline, 2px gaps, recessive grid, one y-axis, hover tooltips, legend only for 2+ series.

import { useMemo, useRef, useState, type ReactNode } from 'react';

export const SERIES = ['#2a78d6', '#eb6834', '#1baf7a']; // validated reference slots 1–3 (all-pairs safe)
const GRID = '#e8eaee';
const AXIS = '#64748b';

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function Tooltip({ x, y, children, width }: { x: number; y: number; children: ReactNode; width: number }) {
  const left = Math.min(Math.max(x, 70), width - 70);
  return (
    <div className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-lg bg-ink px-2.5 py-1.5 text-xs text-white shadow-lg" style={{ left, top: y - 8 }}>
      {children}
    </div>
  );
}

export function BarChart({ data, format = (v) => String(v), height = 200, ariaLabel }: { data: Array<{ label: string; value: number; sub?: string }>; format?: (v: number) => string; height?: number; ariaLabel: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const width = 640;
  const pad = { l: 56, r: 8, t: 12, b: 26 };
  const max = niceMax(Math.max(...data.map((d) => d.value), 0));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const slot = innerW / Math.max(1, data.length);
  const bw = Math.max(4, Math.min(36, slot - 2)); // 2px surface gap between adjacent bars
  const ticks = [0, 0.5, 1].map((f) => f * max);
  const every = Math.ceil(data.length / 8);
  if (!data.length) return <div className="py-10 text-center text-sm text-ink-3">No data yet</div>;
  return (
    <div ref={ref} className="relative w-full">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={ariaLabel}>
        {ticks.map((t) => {
          const y = pad.t + innerH - (t / max) * innerH;
          return (
            <g key={t}>
              <line x1={pad.l} x2={width - pad.r} y1={y} y2={y} stroke={GRID} strokeWidth={1} />
              <text x={pad.l - 6} y={y + 4} textAnchor="end" fontSize={11} fill={AXIS}>{format(t)}</text>
            </g>
          );
        })}
        {data.map((d, i) => {
          const h = (d.value / max) * innerH;
          const x = pad.l + i * slot + (slot - bw) / 2;
          const y = pad.t + innerH - h;
          const r = Math.min(4, bw / 2, h);
          // Rounded data-end (top) only; the base stays square on the baseline.
          const path = h <= 0 ? '' : `M${x},${pad.t + innerH} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${pad.t + innerH} Z`;
          return (
            <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={pad.l + i * slot} y={pad.t} width={slot} height={innerH} fill="transparent" />
              {path && <path d={path} fill={SERIES[0]} opacity={hover === null || hover === i ? 1 : 0.45} />}
              {i % every === 0 && <text x={x + bw / 2} y={height - 8} textAnchor="middle" fontSize={11} fill={AXIS}>{d.label}</text>}
            </g>
          );
        })}
      </svg>
      {hover !== null && ref.current && (
        <Tooltip x={((pad.l + hover * slot + slot / 2) / width) * ref.current.clientWidth} y={((pad.t + innerH - (data[hover]!.value / max) * innerH) / height) * ref.current.clientHeight} width={ref.current.clientWidth}>
          <div className="font-semibold">{format(data[hover]!.value)}</div>
          <div className="opacity-80">{data[hover]!.label}{data[hover]!.sub ? ` · ${data[hover]!.sub}` : ''}</div>
        </Tooltip>
      )}
    </div>
  );
}

export interface LineSeries {
  name: string;
  values: number[];
  band?: Array<[number, number]>;
}

export function LineChart({ labels, series, format = (v) => String(v), height = 220, ariaLabel }: { labels: string[]; series: LineSeries[]; format?: (v: number) => string; height?: number; ariaLabel: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const width = 640;
  const pad = { l: 56, r: series.length > 1 ? 70 : 12, t: 12, b: 26 };
  const all = series.flatMap((s) => [...s.values, ...(s.band?.flat() ?? [])]);
  const max = niceMax(Math.max(...all, 0));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const x = (i: number) => pad.l + (labels.length <= 1 ? innerW / 2 : (i / (labels.length - 1)) * innerW);
  const y = (v: number) => pad.t + innerH - (v / max) * innerH;
  const every = Math.ceil(labels.length / 7);
  const paths = useMemo(() => series.map((s) => s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')), [series, labels, max]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!labels.length) return <div className="py-10 text-center text-sm text-ink-3">No data yet</div>;
  return (
    <div ref={ref} className="relative w-full">
      {series.length > 1 && (
        <div className="mb-2 flex flex-wrap gap-3 text-xs text-ink-2">
          {series.map((s, i) => (
            <span key={s.name} className="inline-flex items-center gap-1.5"><span className="h-0.5 w-4 rounded" style={{ background: SERIES[i] }} />{s.name}</span>
          ))}
        </div>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto w-full"
        role="img"
        aria-label={ariaLabel}
        onMouseMove={(e) => {
          const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = ((e.clientX - rect.left) / rect.width) * width;
          const i = Math.round(((px - pad.l) / innerW) * (labels.length - 1));
          setHover(Math.max(0, Math.min(labels.length - 1, i)));
        }}
        onMouseLeave={() => setHover(null)}
      >
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={width - pad.r} y1={y(f * max)} y2={y(f * max)} stroke={GRID} />
            <text x={pad.l - 6} y={y(f * max) + 4} textAnchor="end" fontSize={11} fill={AXIS}>{format(f * max)}</text>
          </g>
        ))}
        {series.map((s, si) =>
          s.band ? <path key={`b${si}`} d={`${s.band.map(([, hi], i) => `${i ? 'L' : 'M'}${x(i)},${y(hi)}`).join(' ')} ${s.band.map(([lo], i) => `L${x(s.band!.length - 1 - i)},${y(s.band![s.band!.length - 1 - i]![0])}`).join(' ')} Z`} fill={SERIES[si]} opacity={0.12} /> : null,
        )}
        {paths.map((d, si) => <path key={si} d={d} fill="none" stroke={SERIES[si]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
        {series.length > 1 && series.map((s, si) => <text key={`l${si}`} x={x(labels.length - 1) + 6} y={y(s.values.at(-1) ?? 0) + 4} fontSize={11} fill="#334155">{s.name}</text>)}
        {labels.map((l, i) => (i % every === 0 ? <text key={i} x={x(i)} y={height - 8} textAnchor="middle" fontSize={11} fill={AXIS}>{l}</text> : null))}
        {hover !== null && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + innerH} stroke="#94a3b8" strokeDasharray="3 3" />
            {series.map((s, si) => <circle key={si} cx={x(hover)} cy={y(s.values[hover] ?? 0)} r={4.5} fill={SERIES[si]} stroke="#fff" strokeWidth={2} />)}
          </g>
        )}
      </svg>
      {hover !== null && ref.current && (
        <Tooltip x={(x(hover) / width) * ref.current.clientWidth} y={(pad.t / height) * ref.current.clientHeight + 12} width={ref.current.clientWidth}>
          <div className="mb-0.5 opacity-80">{labels[hover]}</div>
          {series.map((s, si) => (
            <div key={s.name} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: SERIES[si] }} />{series.length > 1 ? `${s.name}: ` : ''}<span className="font-semibold">{format(s.values[hover] ?? 0)}</span></div>
          ))}
        </Tooltip>
      )}
    </div>
  );
}

// Horizontal single-hue bars for a categorical breakdown (value labels at the bar end, names in ink).
export function HBars({ data, format = (v) => String(v), max: maxIn }: { data: Array<{ label: ReactNode; value: number; hint?: ReactNode }>; format?: (v: number) => string; max?: number }) {
  const max = maxIn ?? Math.max(1, ...data.map((d) => d.value));
  if (!data.length) return <div className="py-6 text-center text-sm text-ink-3">No data yet</div>;
  return (
    <ul className="space-y-2.5">
      {data.map((d, i) => (
        <li key={i} className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3 text-sm" title={typeof d.label === 'string' ? `${d.label}: ${format(d.value)}` : undefined}>
          <span className="truncate text-ink-2">{d.label}</span>
          <span className="h-2.5 overflow-hidden rounded-r bg-slate-100">
            <span className="block h-full rounded-r" style={{ width: `${(d.value / max) * 100}%`, background: SERIES[0] }} />
          </span>
          <span className="tabular text-right font-medium text-ink">{format(d.value)}</span>
        </li>
      ))}
    </ul>
  );
}

export function Sparkline({ values, width = 96, height = 28 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`).join(' ');
  return (
    <svg width={width} height={height} aria-hidden>
      <path d={d} fill="none" stroke={SERIES[0]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
