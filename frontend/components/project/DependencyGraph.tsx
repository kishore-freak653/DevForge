"use client";

import { useId, useMemo } from "react";
import type { Service, ServiceDependency } from "@/lib/types";

const NODE_W = 168;
const NODE_H = 52;
const COL_GAP = 72;
const ROW_GAP = 20;
const PAD = 16;

/**
 * Simple layered layout: services with no dependencies sit in the left column,
 * each dependent service is placed one column right of its deepest dependency.
 * Edges point from a dependency to the service that depends on it.
 */
export function DependencyGraph({
  services,
  dependencies,
}: {
  services: Service[];
  dependencies: Record<string, ServiceDependency[]>;
}) {
  const markerId = useId().replace(/:/g, "");

  const layout = useMemo(() => {
    const ids = new Set(services.map((s) => s.id));
    const depsOf = (id: string) =>
      (dependencies[id] ?? []).map((d) => d.dependsOnServiceId).filter((d) => ids.has(d) && d !== id);

    const level = new Map<string, number>();
    const visiting = new Set<string>();
    const computeLevel = (id: string): number => {
      if (level.has(id)) return level.get(id)!;
      if (visiting.has(id)) return 0; // cycle guard
      visiting.add(id);
      const deps = depsOf(id);
      const lv = deps.length ? Math.max(...deps.map(computeLevel)) + 1 : 0;
      visiting.delete(id);
      level.set(id, lv);
      return lv;
    };
    services.forEach((s) => computeLevel(s.id));

    const columns: Service[][] = [];
    services.forEach((s) => {
      const lv = level.get(s.id) ?? 0;
      (columns[lv] ??= []).push(s);
    });

    const maxRows = Math.max(1, ...columns.map((c) => c?.length ?? 0));
    const height = PAD * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP;
    const width = PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * COL_GAP;

    const pos = new Map<string, { x: number; y: number }>();
    columns.forEach((col, ci) => {
      if (!col) return;
      const colHeight = col.length * NODE_H + (col.length - 1) * ROW_GAP;
      const offsetY = (height - colHeight) / 2;
      col.forEach((s, ri) => {
        pos.set(s.id, { x: PAD + ci * (NODE_W + COL_GAP), y: offsetY + ri * (NODE_H + ROW_GAP) });
      });
    });

    const edges: Array<{ from: string; to: string }> = [];
    services.forEach((s) => depsOf(s.id).forEach((d) => edges.push({ from: d, to: s.id })));

    return { pos, edges, width, height };
  }, [services, dependencies]);

  if (!services.length) return null;

  return (
    <div className="scrollbar-thin overflow-x-auto">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label="Service dependency graph"
        className="mx-auto block"
      >
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="fill-indigo-500" />
          </marker>
        </defs>
        {layout.edges.map(({ from, to }) => {
          const a = layout.pos.get(from);
          const b = layout.pos.get(to);
          if (!a || !b) return null;
          const x1 = a.x + NODE_W;
          const y1 = a.y + NODE_H / 2;
          const x2 = b.x - 2;
          const y2 = b.y + NODE_H / 2;
          const mx = (x1 + x2) / 2;
          return (
            <path
              key={`${from}-${to}`}
              d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
              fill="none"
              strokeWidth={1.5}
              className="stroke-indigo-500/60"
              markerEnd={`url(#${markerId})`}
            />
          );
        })}
        {services.map((s) => {
          const p = layout.pos.get(s.id);
          if (!p) return null;
          return (
            <g key={s.id} transform={`translate(${p.x}, ${p.y})`}>
              <rect
                width={NODE_W}
                height={NODE_H}
                rx={10}
                className="fill-white stroke-zinc-300 dark:fill-zinc-900 dark:stroke-zinc-700"
                strokeWidth={1}
              />
              <text x={12} y={21} className="fill-zinc-900 text-[12px] font-semibold dark:fill-zinc-100">
                {s.name.length > 20 ? s.name.slice(0, 19) + "…" : s.name}
              </text>
              <text x={12} y={38} className="fill-zinc-500 font-mono text-[10px]">
                {(s.imageName || "no image").slice(0, 24)}
                {s.containerPort ? `:${s.containerPort}` : ""}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
