import "server-only";

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import {
  requireAnyStaffPermission,
  requireStaffPermission,
} from "@/lib/auth/permission-guards";
import {
  ICON_BUCKET,
  ICON_PATH_PATTERN,
  IconInputError,
  normalizeIconImage,
  readIconForm,
} from "@/lib/catalog/icon-image";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FIELDS = "id,name,storage_path,active,created_at,updated_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAGE_SIZE = 100;

type IconRow = {
  id: string;
  name: string;
  storage_path: string;
  active: boolean;
  created_at: string;
  updated_at: string;
};

function json(body: object, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function textField(form: FormData, key: string) {
  const value = form.get(key);
  if (typeof value !== "string") {
    throw new IconInputError(`Missing or invalid ${key}.`);
  }
  return value.trim();
}

function iconId(form: FormData) {
  const value = textField(form, "id");
  if (!UUID.test(value)) throw new IconInputError("Invalid icon ID.");
  return value;
}

function iconName(form: FormData) {
  const value = textField(form, "name");
  if (!value || Array.from(value).length > 120) {
    throw new IconInputError("Icon name must be 1–120 characters.");
  }
  return value;
}

function responseIcon(row: IconRow, supabase: Awaited<ReturnType<typeof createClient>>) {
  const url = ICON_PATH_PATTERN.test(row.storage_path)
    ? supabase.storage.from(ICON_BUCKET).getPublicUrl(row.storage_path).data.publicUrl
    : null;
  return { ...row, publicUrl: url };
}

function operationError(error: { code?: string; message?: string } | null) {
  if (error?.code === "23503") {
    return json({ success: false, error: "Icon is in use and cannot be deleted." }, 409);
  }
  if (error?.code === "42501") {
    return json({ success: false, error: "Access denied." }, 403);
  }

  // Do not reveal database, Storage, or environment internals to the client.
  console.error("[icon-library] database operation failed", error?.code);
  return json({ success: false, error: "Icon operation failed." }, 500);
}

function reportError(error: unknown) {
  if (error instanceof IconInputError) {
    return json({ success: false, error: error.message }, error.status);
  }
  console.error("[icon-library] unexpected error", error instanceof Error ? error.name : "unknown");
  return json({ success: false, error: "Icon operation failed." }, 500);
}

// Server-side only. Must be called AFTER the specific catalog permission check.
async function uploadIcon(form: FormData) {
  const data = await normalizeIconImage(form.get("photo"));
  const storagePath = `booking-icons/${randomUUID()}.webp`;
  const storage = createServiceClient().storage.from(ICON_BUCKET);
  const { error } = await storage.upload(storagePath, data, {
    contentType: "image/webp",
    cacheControl: "31536000",
    upsert: false,
  });
  if (error) {
    console.error("[icon-library] Storage upload failed");
    throw new Error("Icon upload failed.");
  }
  return storagePath;
}

export async function GET(request: Request) {
  try {
    const supabase = await createClient();
    try {
      await requireAnyStaffPermission(supabase, [
        "catalog.view", "catalog.create", "catalog.edit", "catalog.delete",
      ]);
    } catch {
      return json({ success: false, error: "Access denied." }, 403);
    }

    const pageRaw = new URL(request.url).searchParams.get("page") || "1";
    const page = Number(pageRaw);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
      throw new IconInputError("Invalid page.");
    }
    const from = (page - 1) * MAX_PAGE_SIZE;

    const { data, error, count } = await supabase
      .from("icon_library")
      .select(FIELDS, { count: "exact" })
      .order("active", { ascending: false })
      .order("name", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + MAX_PAGE_SIZE - 1);

    if (error) return operationError(error);
    return json({
      success: true,
      data: ((data || []) as IconRow[]).map(row => responseIcon(row, supabase)),
      page,
      pageSize: MAX_PAGE_SIZE,
      total: count,
    });
  } catch (error) {
    return reportError(error);
  }
}

// Same-origin admin browser operations only; the actual permission and
// database RLS still decide authorization. No service key reaches the browser.
export async function POST(request: Request) {
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin) {
      return json({ success: false, error: "Invalid request origin." }, 403);
    }
    const supabase = await createClient();
    try {
      await requireAnyStaffPermission(supabase, [
        "catalog.create", "catalog.edit", "catalog.delete",
      ]);
    } catch {
      return json({ success: false, error: "Access denied." }, 403);
    }

    const form = await readIconForm(request);
    const operation = textField(form, "operation");
    const permission =
      operation === "create" ? "catalog.create" :
      operation === "delete" ? "catalog.delete" :
      ["replace", "rename", "archive", "restore"].includes(operation)
        ? "catalog.edit" : null;

    if (!permission) throw new IconInputError("Invalid icon operation.");
    try {
      await requireStaffPermission(supabase, permission);
    } catch {
      return json({ success: false, error: "Access denied." }, 403);
    }

    if (operation === "create") {
      const name = iconName(form);
      const storagePath = await uploadIcon(form);
      const { data, error } = await supabase
        .from("icon_library")
        .insert({ name, storage_path: storagePath })
        .select(FIELDS)
        .single();
      // Keep the asset on uncertain DB failure; never delete a potentially
      // committed reference. Orphan cleanup is a separate reconciled task.
      if (error || !data) return operationError(error);
      return json({ success: true, data: responseIcon(data as IconRow, supabase) }, 201);
    }

    const id = iconId(form);

    if (operation === "delete") {
      // FK protection is the final authority. No Storage deletion before
      // successful DB removal (otherwise active references can break).
      const { data, error } = await supabase
        .from("icon_library")
        .delete()
        .eq("id", id)
        .select("id,storage_path")
        .maybeSingle();
      if (error) return operationError(error);
      if (!data) return json({ success: false, error: "Icon not found." }, 404);

      let cleanupPending = true;
      if (ICON_PATH_PATTERN.test(data.storage_path)) {
        try {
          const cleanup = await createServiceClient().storage
            .from(ICON_BUCKET).remove([data.storage_path]);
          cleanupPending = Boolean(cleanup.error);
        } catch {
          // Metadata deletion already committed; report cleanup separately.
        }
      }
      return json({ success: true, cleanupPending });
    }

    if (operation === "replace") {
      const previous = await supabase
        .from("icon_library")
        .select(FIELDS)
        .eq("id", id)
        .maybeSingle();
      if (previous.error) return operationError(previous.error);
      if (!previous.data) return json({ success: false, error: "Icon not found." }, 404);

      const storagePath = await uploadIcon(form);
      const { data, error } = await supabase
        .from("icon_library")
        .update({ storage_path: storagePath, updated_at: new Date().toISOString() })
        .eq("id", id)
        .eq("storage_path", previous.data.storage_path)
        .select(FIELDS)
        .maybeSingle();
      if (error) return operationError(error);
      if (!data) {
        return json({ success: false, error: "Icon changed. Refresh and try again." }, 409);
      }
      // Keep prior immutable file during cache/offline transition. Reconcile
      // unreferenced objects later, not as a second destructive operation here.
      return json({ success: true, data: responseIcon(data as IconRow, supabase) });
    }

    const payload = operation === "rename"
      ? { name: iconName(form), updated_at: new Date().toISOString() }
      : { active: operation === "restore", updated_at: new Date().toISOString() };
    const { data, error } = await supabase
      .from("icon_library")
      .update(payload)
      .eq("id", id)
      .select(FIELDS)
      .maybeSingle();
    if (error) return operationError(error);
    if (!data) return json({ success: false, error: "Icon not found." }, 404);
    return json({ success: true, data: responseIcon(data as IconRow, supabase) });
  } catch (error) {
    return reportError(error);
  }
}
