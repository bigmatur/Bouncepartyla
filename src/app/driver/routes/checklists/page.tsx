import DriverChecklistPage from "@/app/admin/routes/driver/checklists/page";
import {
  requireDriverInterfaceAccess,
  resolveDriverRecordForView,
} from "@/lib/auth/require-driver";

function todayISO() {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

export default async function DriverChecklistProxyPage(props: {
  searchParams?: Promise<{ date?: string; driver?: string }>;
}) {
  const searchParams = props.searchParams ? await props.searchParams : {};
  const selectedDate = String(searchParams.date || todayISO());
  const selectedDriver = String(searchParams.driver || "").trim();

  const { supabase, access, linkedDriverRecord } = await requireDriverInterfaceAccess();

  const { driverRecord } = await resolveDriverRecordForView({
    supabase,
    access,
    linkedDriverRecord,
    requestedDriverName: selectedDriver,
  });

  return DriverChecklistPage({
    searchParams: Promise.resolve({
      date: selectedDate,
      driver: String(driverRecord.name || "").trim(),
    }),
  });
}
