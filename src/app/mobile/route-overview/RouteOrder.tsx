import type { ReactNode } from "react";

export default function RouteOrder({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

export function RouteOrderStop({ index, delivery, distance, duration, warehouse }: { index: number; delivery: boolean; distance?: string; duration?: string; warehouse?: boolean }) {
  const color = delivery ? "bg-green-600" : "bg-red-600";
  return (
    <div className="inline-flex items-center gap-1.5">
      <span className="rounded-full border px-2 py-1 text-xs font-semibold">
        {index === 0 && warehouse ? "WH " : ""}{duration || "—"} / {distance || "—"}
      </span>
      <span className={`rounded-full px-2 py-1 text-sm font-bold text-white ${color}`}>
        #{index + 1}
      </span>
    </div>
  );
}
