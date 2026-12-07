"use client";

import { Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { AgentChart } from "@/lib/web-agent/chart-core";

const COLORS = ["#2563eb", "#16a34a", "#f59e0b", "#db2777", "#7c3aed", "#0891b2", "#dc2626", "#65a30d"];
const axis = { stroke: "var(--muted-2)", tick: { fill: "var(--muted-2)", fontSize: 10 }, tickLine: false, axisLine: false } as const;

/** A chart IRIS decided to draw (Standard §7). The kind was validated on the server. */
export function IrisChart({ c }: { c: AgentChart }) {
  const rows = c.labels.map((label, i) => {
    const r: Record<string, string | number> = { label };
    c.series.forEach((s) => (r[s.name] = s.values[i]));
    return r;
  });
  return (
    <figure className="mt-2 rounded-lg border border-border bg-surface p-2" aria-label={`${c.kind} chart: ${c.title}`}>
      <figcaption className="mb-1 text-[11px] font-medium text-foreground">{c.title}</figcaption>
      <div className="h-48 w-full">
        <ResponsiveContainer width="100%" height="100%">
          {c.kind === "pie" ? (
            <PieChart>
              <Pie data={rows} dataKey={c.series[0].name} nameKey="label" outerRadius="80%" label={{ fontSize: 10 }}>
                {rows.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Pie>
              <Tooltip />
            </PieChart>
          ) : c.kind === "line" ? (
            <LineChart data={rows}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} width={40} />
              <Tooltip />
              {c.series.length > 1 && <Legend wrapperStyle={{ fontSize: 10 }} />}
              {c.series.map((s, i) => <Line key={s.name} type="monotone" dataKey={s.name} stroke={COLORS[i % COLORS.length]} dot={false} strokeWidth={2} />)}
            </LineChart>
          ) : (
            <BarChart data={rows}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} width={40} />
              <Tooltip />
              {c.series.length > 1 && <Legend wrapperStyle={{ fontSize: 10 }} />}
              {c.series.map((s, i) => <Bar key={s.name} dataKey={s.name} fill={COLORS[i % COLORS.length]} radius={[3, 3, 0, 0]} />)}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </figure>
  );
}
