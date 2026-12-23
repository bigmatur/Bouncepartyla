import { requireAdminPermission } from "@/lib/auth/require-admin";
import { getUnifiedAccess, hasStaffPermission } from "@/lib/auth/access";
import IconLibraryClient from "./IconLibraryClient";

export const dynamic = "force-dynamic";

export default async function IconLibraryPage() {
  const { supabase } = await requireAdminPermission("catalog.view");
  const access = await getUnifiedAccess(supabase);

  return (
    <div className="admin-ipad-page admin-ipad-catalog space-y-6">
      <section className="rounded-[30px] border border-black/5 bg-white p-6 shadow-[0_10px_35px_rgba(0,0,0,0.035)]">
        <a href="/admin/catalog" className="text-sm font-semibold text-[#9a723e] hover:underline">
          ← Catalog
        </a>
        <h2 className="mt-3 text-3xl font-semibold tracking-tight text-[#1f1e1b]">
          Icon library
        </h2>
        <p className="mt-2 text-sm text-[#6c6258]">
          Manage reusable icons for booking options and operational markers.
        </p>
      </section>

      <IconLibraryClient
        canCreate={hasStaffPermission(access, "catalog.create")}
        canEdit={hasStaffPermission(access, "catalog.edit")}
        canDelete={hasStaffPermission(access, "catalog.delete")}
      />
    </div>
  );
}
