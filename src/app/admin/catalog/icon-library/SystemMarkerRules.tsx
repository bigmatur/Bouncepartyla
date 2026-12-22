"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Icon = { id: string; name: string; active: boolean; publicUrl: string | null };
type Rule = {
  id: string;
  venue_type: string | null;
  generator_required: boolean;
  icon_id: string;
  active: boolean;
  updated_at: string;
};
const SOURCES = [
  ["backyard", "House / Backyard"],
  ["park", "Park"],
  ["indoor_venue", "Indoor venue"],
  ["school", "School"],
  ["church", "Church"],
  ["other", "Other venue"],
  ["generator", "Generator required"],
] as const;
const API = "/api/admin/catalog/system-markers";
const button = "rounded-full border border-[#d8cec0] px-4 py-2 text-xs font-semibold text-[#23313f] disabled:opacity-40";
const primary = "rounded-full bg-[#23313f] px-4 py-2 text-xs font-semibold text-white disabled:opacity-40";

function RuleRow({ source, label, rule, icons, busy, canCreate, canEdit, canDelete, onChange }: {
  source: string; label: string; rule?: Rule; icons: Icon[]; busy: boolean;
  canCreate: boolean; canEdit: boolean; canDelete: boolean;
  onChange: (source: string, rule: Rule | undefined, action: "assign" | "remove", iconId: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState(rule?.icon_id || "");
  const current = icons.find(icon => icon.id === rule?.icon_id);
  const preview = icons.find(icon => icon.id === selected);
  const canAssign = rule ? canEdit : canCreate;
  const options = icons.filter(icon => (icon.active && icon.publicUrl) || icon.id === rule?.icon_id);
  const changed = selected !== (rule?.icon_id || "") || Boolean(rule && !rule.active);
  return (
    <div className="grid items-center gap-3 border-t border-[#eee5d9] py-3 sm:grid-cols-[48px_minmax(130px,1fr)_minmax(180px,1.4fr)_auto]">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#faf8f5]">
        {preview?.publicUrl ? <img src={preview.publicUrl} alt={preview.name} className="h-9 w-9 object-contain" /> : <span className="text-lg text-[#a59b8e]">—</span>}
      </div>
      <div>
        <div className="text-sm font-semibold text-[#23313f]">{label}</div>
        <div className="text-xs text-[#6c6258]">{!rule ? "Not assigned" : !rule.active ? "Inactive rule" : current?.name || "Assigned icon"}{current && !current.active ? " (archived)" : ""}</div>
      </div>
      <select aria-label={label + " icon"} className="min-w-0 w-full rounded-xl border border-[#d8cec0] bg-white px-3 py-2.5 text-sm"
        value={selected} onChange={e => setSelected(e.target.value)} disabled={busy || !canAssign}>
        <option value="">Choose icon</option>
        {rule && !options.some(icon => icon.id === rule.icon_id) ? <option value={rule.icon_id}>Current icon (unavailable)</option> : null}
        {options.map(icon => <option key={icon.id} value={icon.id}>{icon.name}{!icon.active ? " (archived)" : ""}</option>)}
      </select>
      <div className="flex flex-wrap gap-2">
        {canAssign ? <button type="button" className={primary} disabled={busy || !changed || !preview?.active || !preview.publicUrl}
          onClick={() => void onChange(source, rule, "assign", selected)}>Save</button> : null}
        {rule && canDelete ? <button type="button" className={button} disabled={busy}
          onClick={() => { if (window.confirm("Remove this marker assignment? The icon image will stay in the library.")) void onChange(source, rule, "remove", ""); }}>Remove</button> : null}
      </div>
    </div>
  );
}

export default function SystemMarkerRules({ icons, libraryBusy, canCreate, canEdit, canDelete }: {
  icons: Icon[]; libraryBusy: boolean; canCreate: boolean; canEdit: boolean; canDelete: boolean;
}) {
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const lock = useRef(false);
  const controller = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(API, { cache: "no-store", credentials: "same-origin", signal: request.signal });
      const body = await res.json();
      if (!res.ok || !body.success || !Array.isArray(body.data)) throw new Error(body.error || "Could not load system markers.");
      if (!request.signal.aborted) setRules(body.data);
    } catch (err) {
      if (!request.signal.aborted) {
        setRules(null);
        setError(err instanceof Error ? err.message : "Could not load system markers.");
      }
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); return () => controller.current?.abort(); }, [load]);

  async function mutate(source: string, rule: Rule | undefined, operation: "assign" | "remove", iconId: string) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch(API, { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, operation, iconId, expectedRuleId: rule?.id || null, expectedUpdatedAt: rule?.updated_at || null }),
      });
      const body = await res.json();
      if (!res.ok || !body.success) {
        if (res.status === 409) await load();
        throw new Error(body.error || "Could not save marker.");
      }
      setNotice(operation === "remove" ? "Marker assignment removed." : "System marker saved.");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save marker.");
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  const busy = libraryBusy || pending || loading;
  return (
    <section className="rounded-[26px] border border-[#eee5d9] bg-white p-5 shadow-[0_8px_24px_rgba(0,0,0,0.03)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold text-[#1f1e1b]">System markers</h3>
        <button type="button" className={button} disabled={busy} onClick={() => void load()}>Refresh</button>
      </div>
      <p className="mt-1 text-sm text-[#6c6258]">Assign optional markers for venue type and generator requirements.</p>
      {error ? <p role="alert" className="mt-3 text-sm text-red-700">{error}</p> : null}
      {notice ? <p role="status" className="mt-3 text-sm text-emerald-700">{notice}</p> : null}
      {loading ? <p className="mt-3 text-sm text-[#6c6258]">Loading markers…</p> : null}
      {rules && <div className="mt-4">
        {SOURCES.map(([source, label]) => {
          const rule = rules.find(row => source === "generator" ? row.generator_required : row.venue_type === source);
          return <RuleRow key={source + ":" + (rule?.id || "") + ":" + (rule?.updated_at || "")}
            source={source} label={label} rule={rule} icons={icons} busy={busy}
            canCreate={canCreate} canEdit={canEdit} canDelete={canDelete} onChange={mutate} />;
        })}
      </div>}
    </section>
  );
}
