"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { MarkerIconChoice } from "@/lib/catalog/modifier-marker-icons";

export default function MarkerIconField({
  choices,
  currentId,
}: {
  choices: MarkerIconChoice[];
  currentId?: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const initial = currentId || "";
  const [selectedId, setSelectedId] = useState(initial);

  // Archived icons are only offered if already assigned to this option.
  const selectable = choices.filter(icon => icon.active || icon.id === initial);
  const selectedIcon = selectable.find(icon => icon.id === selectedId);
  // Preserve an existing ID even if its thumbnail is temporarily unavailable.
  const hasMissingCurrent = Boolean(initial && !selectable.some(icon => icon.id === initial));
  const hasMissingSelection = Boolean(selectedId && selectedId !== initial && !selectedIcon);

  return (
    <div className="rounded-2xl border border-[#eee5d9] bg-[#fcfaf7] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-[0.12em] text-[#9a7a49]">
          Marker icon (optional)
        </span>
        <div className="flex items-center gap-3">
          <a href="/admin/catalog/icon-library" target="_blank" rel="noopener noreferrer"
            className="text-xs font-semibold text-[#23313f] underline">
            Manage icons
          </a>
          <button type="button" disabled={pending} onClick={() => startTransition(() => router.refresh())}
            className="text-xs font-semibold text-[#6c6258] underline disabled:opacity-50">
            {pending ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-3">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[#d8cec0] bg-white">
          {selectedIcon?.publicUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img src={selectedIcon.publicUrl} alt={selectedIcon.name} className="h-8 w-8 object-contain" />
          ) : (
            <span className="text-[10px] text-[#6c6258]">{selectedId ? "Icon" : "None"}</span>
          )}
        </div>
        <select
          aria-label="Marker icon"
          name="markerIconId"
          value={selectedId}
          onChange={event => setSelectedId(event.target.value)}
          className="min-w-0 flex-1 rounded-2xl border border-[#d8cec0] bg-white px-3 py-3 text-sm outline-none focus:ring-2 focus:ring-[#d8e8f7]"
        >
          <option value="">No icon</option>
          {hasMissingCurrent && <option value={initial}>Current icon (unavailable)</option>}
          {hasMissingSelection && (
            <option value={selectedId}>Selection unavailable — choose another icon</option>
          )}
          {selectable.map(icon => (
            <option key={icon.id} value={icon.id}>
              {icon.name}{!icon.active ? " (archived — currently assigned)" : ""}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
