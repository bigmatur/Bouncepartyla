"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import SystemMarkerRules from "./SystemMarkerRules";

type Icon = {
  id: string;
  name: string;
  active: boolean;
  publicUrl: string | null;
  updated_at: string;
};

type Permissions = {
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
};

type Filter = "all" | "active" | "archived";

const API = "/api/admin/catalog/icons";
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PAGE_LIMIT = 10000;
const inputClass = "min-w-0 w-full rounded-2xl border border-[#d8cec0] bg-white px-3 py-2.5 text-sm text-[#1f1e1b] outline-none focus:ring-2 focus:ring-[#c9964f]/40 disabled:opacity-60";
const buttonClass = "rounded-full border border-[#d8cec0] bg-white px-3.5 py-2 text-xs font-semibold text-[#23313f] transition hover:bg-[#faf8f5] disabled:cursor-not-allowed disabled:opacity-50";
const primaryClass = "rounded-full bg-[#23313f] px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-[#18222d] disabled:cursor-not-allowed disabled:opacity-50";

function messageOf(value: unknown) {
  return value instanceof Error ? value.message : "Operation failed.";
}

function validateFile(file: File | null) {
  if (!file || !file.size) throw new Error("Choose a PNG or WebP image.");
  if (file.size > MAX_FILE_BYTES) throw new Error("Image must be 2 MB or smaller.");
  if (file.type && !["image/png", "image/webp", "application/octet-stream"].includes(file.type)) {
    throw new Error("Only PNG and WebP images are accepted.");
  }
}

type ListPayload = {
  success: boolean;
  error?: string;
  data?: Icon[];
  pageSize?: number;
  total?: number | null;
};

async function fetchIcons(signal: AbortSignal) {
  const rows = new Map<string, Icon>();
  for (let page = 1; page <= PAGE_LIMIT; page++) {
    const response = await fetch(API + "?page=" + page, {
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
    const payload = await response.json() as ListPayload;
    if (!response.ok || !payload.success || !Array.isArray(payload.data)) {
      throw new Error(payload.error || "Could not load icon library.");
    }
    for (const icon of payload.data) rows.set(icon.id, icon);
    const pageSize = payload.pageSize || 100;
    if (payload.data.length < pageSize ||
        (typeof payload.total === "number" && page * pageSize >= payload.total)) {
      return Array.from(rows.values());
    }
  }
  throw new Error("Icon library is too large to load. Contact support.");
}

type Action = "create" | "replace" | "rename" | "archive" | "restore" | "delete";

export default function IconLibraryClient({ canCreate, canEdit, canDelete }: Permissions) {
  const [icons, setIcons] = useState<Icon[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<Action | null>(null);

  const [uploadName, setUploadName] = useState("");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [uploadPreview, setUploadPreview] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const replaceInput = useRef<HTMLInputElement>(null);

  const mutationLock = useRef(false);
  const loadController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!uploadFile) {
      setUploadPreview(null);
      return;
    }
    const objectUrl = URL.createObjectURL(uploadFile);
    setUploadPreview(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [uploadFile]);

  const load = useCallback(async () => {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setLoadError("");
    try {
      const result = await fetchIcons(controller.signal);
      if (!controller.signal.aborted) setIcons(result);
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(messageOf(error));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => loadController.current?.abort();
  }, [load]);

  async function mutate(operation: Action, fields: Record<string, string | File>, successMessage: string) {
    if (mutationLock.current) return false;
    mutationLock.current = true;
    setPending(operation);
    setActionError("");
    setNotice("");
    try {
      const form = new FormData();
      form.set("operation", operation);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      const response = await fetch(API, {
        method: "POST",
        credentials: "same-origin",
        body: form,
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.error || "Icon operation failed.");
      }

      setNotice(result.cleanupPending
        ? successMessage + " File cleanup is pending."
        : successMessage);
      // Keep the mutation successful even if reloading the gallery fails.
      await load();
      return true;
    } catch (error) {
      setActionError(messageOf(error));
      return false;
    } finally {
      mutationLock.current = false;
      setPending(null);
    }
  }

  function chooseUpload(file: File | null) {
    setActionError("");
    if (!file) {
      setUploadFile(null);
      return;
    }
    try {
      validateFile(file);
      setUploadFile(file);
    } catch (error) {
      setUploadFile(null);
      if (uploadInput.current) uploadInput.current.value = "";
      setActionError(messageOf(error));
    }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canCreate || !uploadFile || !uploadName.trim()) return;
    if (await mutate("create", { name: uploadName.trim(), photo: uploadFile }, "Icon uploaded.")) {
      setUploadName("");
      setUploadFile(null);
      if (uploadInput.current) uploadInput.current.value = "";
    }
  }

  async function rename(event: FormEvent<HTMLFormElement>, icon: Icon) {
    event.preventDefault();
    if (!canEdit || !renameText.trim()) return;
    if (await mutate("rename", { id: icon.id, name: renameText.trim() }, "Icon renamed.")) {
      setEditingId(null);
    }
  }

  function chooseReplacement(file: File | null) {
    setActionError("");
    if (!file) {
      setReplaceFile(null);
      return;
    }
    try {
      validateFile(file);
      setReplaceFile(file);
    } catch (error) {
      setReplaceFile(null);
      if (replaceInput.current) replaceInput.current.value = "";
      setActionError(messageOf(error));
    }
  }

  async function replace(event: FormEvent<HTMLFormElement>, icon: Icon) {
    event.preventDefault();
    if (!canEdit || !replaceFile) return;
    if (await mutate("replace", { id: icon.id, photo: replaceFile }, "Image replaced.")) {
      setReplaceId(null);
      setReplaceFile(null);
      if (replaceInput.current) replaceInput.current.value = "";
    }
  }

  const busy = pending !== null;
  const query = search.trim().toLowerCase();
  const filtered = icons.filter(icon =>
    (filter === "all" || (filter === "active" ? icon.active : !icon.active)) &&
    (!query || icon.name.toLowerCase().includes(query))
  );

  return (
    <div className="space-y-5">
      <SystemMarkerRules
        icons={icons}
        libraryBusy={busy || loading || Boolean(loadError)}
        canCreate={canCreate}
        canEdit={canEdit}
        canDelete={canDelete}
      />
      {canCreate && (
        <section className="rounded-[26px] border border-[#eee5d9] bg-white p-5 shadow-[0_8px_24px_rgba(0,0,0,0.03)]">
          <h3 className="text-lg font-semibold text-[#1f1e1b]">Upload icon</h3>
          <form onSubmit={upload} className="mt-4 flex flex-col gap-4 lg:flex-row lg:items-end">
            <div className="flex h-[88px] w-[88px] shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-[#eee5d9] bg-[#fcfaf7]">
              {uploadPreview ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={uploadPreview} alt="Selected icon preview" className="h-16 w-16 object-contain" />
              ) : (
                <span className="text-xs text-[#6c6258]">Preview</span>
              )}
            </div>
            <label className="block min-w-0 flex-1">
              <span className="mb-1.5 block text-xs font-semibold text-[#6c6258]">Name</span>
              <input className={inputClass} value={uploadName} onChange={e => setUploadName(e.target.value)}
                placeholder="e.g. Pink cones" maxLength={120} required disabled={busy} />
            </label>
            <label className="block min-w-0 flex-1">
              <span className="mb-1.5 block text-xs font-semibold text-[#6c6258]">PNG or WebP · up to 2 MB</span>
              <input ref={uploadInput} type="file" accept="image/png,image/webp" required disabled={busy}
                className={inputClass + " file:mr-2 file:rounded-full file:border-0 file:bg-[#efe7dc] file:px-3 file:py-1 file:text-xs file:font-semibold file:text-[#6c5435]"}
                onChange={e => chooseUpload(e.target.files?.[0] || null)} />
            </label>
            <button type="submit" className={primaryClass} disabled={busy || !uploadFile || !uploadName.trim()}>
              {pending === "create" ? "Uploading…" : "Upload icon"}
            </button>
          </form>
        </section>
      )}

      {actionError && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{actionError}</div>}
      {notice && <div role="status" className="rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</div>}

      <section className="rounded-[26px] border border-[#eee5d9] bg-white p-5 shadow-[0_8px_24px_rgba(0,0,0,0.03)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-lg font-semibold text-[#1f1e1b]">Icons <span className="ml-1 text-sm font-normal text-[#6c6258]">{icons.length}</span></h3>
          <button type="button" className={buttonClass} disabled={loading || busy} onClick={() => void load()}>Refresh</button>
        </div>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
          <input type="search" aria-label="Search icons" placeholder="Search icons…" value={search}
            onChange={e => setSearch(e.target.value)} className={inputClass + " sm:max-w-xs"} />
          <div className="flex flex-wrap gap-1.5" aria-label="Filter icons">
            {([{ id: "all", name: "All" }, { id: "active", name: "Active" }, { id: "archived", name: "Archived" }] as const).map(item => (
              <button key={item.id} type="button" aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)} className={filter === item.id
                  ? "rounded-full bg-[#23313f] px-4 py-2 text-xs font-semibold text-white"
                  : buttonClass}>{item.name}</button>
            ))}
          </div>
        </div>

        {loading && <p role="status" className="mt-5 text-sm text-[#6c6258]">Loading icons…</p>}
        {loadError && <div role="alert" className="mt-4 rounded-2xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{loadError} <button type="button" onClick={() => void load()} className="ml-2 font-semibold underline" disabled={busy}>Retry</button></div>}
        {!loading && !loadError && !filtered.length && (
          <div className="mt-5 rounded-2xl border border-dashed border-[#d8cec0] bg-[#fcfaf7] p-8 text-center text-sm text-[#6c6258]">
            {icons.length ? "No icons match your search." : "There are no icons in the library yet."}
          </div>
        )}

        <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map(icon => (
            <article key={icon.id} className="min-w-0 rounded-2xl border border-[#eee5d9] p-4">
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex h-[72px] w-[72px] shrink-0 items-center justify-center rounded-xl border border-[#eee5d9] bg-[#fcfaf7]">
                  {icon.publicUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={icon.publicUrl} alt={icon.name} loading="lazy" className="h-14 w-14 object-contain" />
                  ) : <span className="text-center text-[11px] text-[#6c6258]">No image</span>}
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="break-words text-sm font-semibold text-[#1f1e1b]">{icon.name}</h4>
                  {!icon.active && <p className="mt-1 text-xs font-medium text-[#6c6258]">Archived</p>}
                  {icon.publicUrl && (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={icon.publicUrl} alt="" title="Actual booking marker size" className="mt-2 h-6 w-6 object-contain" />
                  )}
                </div>
              </div>

              <div className="mt-4 flex flex-wrap gap-1.5">
                {canEdit && (
                  <>
                    <button className={buttonClass} disabled={busy} type="button" onClick={() => {
                      setEditingId(icon.id); setRenameText(icon.name); setReplaceId(null); setReplaceFile(null);
                    }}>Rename</button>
                    <button className={buttonClass} disabled={busy} type="button" onClick={() => {
                      setReplaceId(icon.id); setEditingId(null); setReplaceFile(null);
                    }}>Replace</button>
                    <button className={buttonClass} disabled={busy} type="button" onClick={() => {
                      if (icon.active && !window.confirm("Archive this icon? Existing assignments will be kept.")) return;
                      void mutate(icon.active ? "archive" : "restore", { id: icon.id }, icon.active ? "Icon archived." : "Icon restored.");
                    }}>{icon.active ? "Archive" : "Restore"}</button>
                  </>
                )}
                {canDelete && (
                  <button className={buttonClass + " text-red-700"} disabled={busy} type="button" onClick={() => {
                    if (!window.confirm("Delete this icon permanently? Icons in use cannot be deleted.")) return;
                    void mutate("delete", { id: icon.id }, "Icon deleted.");
                  }}>Delete</button>
                )}
              </div>

              {canEdit && editingId === icon.id && (
                <form onSubmit={e => void rename(e,icon)} className="mt-4 space-y-2 border-t border-[#eee5d9] pt-3">
                  <input aria-label="New icon name" value={renameText} onChange={e=>setRenameText(e.target.value)}
                    required maxLength={120} disabled={busy} className={inputClass} />
                  <div className="flex flex-wrap gap-2">
                    <button type="submit" className={primaryClass} disabled={busy || !renameText.trim()}>Save name</button>
                    <button type="button" className={buttonClass} disabled={busy} onClick={()=>setEditingId(null)}>Cancel</button>
                  </div>
                </form>
              )}

              {canEdit && replaceId === icon.id && (
                <form onSubmit={e => void replace(e,icon)} className="mt-4 space-y-2 border-t border-[#eee5d9] pt-3">
                  <label className="block text-xs font-semibold text-[#6c6258]">New PNG or WebP
                    <input ref={replaceInput} type="file" accept="image/png,image/webp" required disabled={busy}
                      className={inputClass + " mt-1"} onChange={e=>chooseReplacement(e.target.files?.[0] || null)} />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button type="submit" className={primaryClass} disabled={busy || !replaceFile}>Replace image</button>
                    <button type="button" className={buttonClass} disabled={busy} onClick={()=>{setReplaceId(null);setReplaceFile(null);}}>Cancel</button>
                  </div>
                </form>
              )}
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
