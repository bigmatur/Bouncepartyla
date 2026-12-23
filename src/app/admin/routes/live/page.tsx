import { requireAdminPermission } from "@/lib/auth/require-admin";
import DriverLiveDashboard from "./DriverLiveDashboard";
import { loadDriverLiveDashboardData } from "./loadDriverLiveDashboardData";

type MapsUsageDailyRow = {
  usage_date: string;
  surface: string;
  api_name: string;
  call_count: number;
};

function todayISO() {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

export default async function AdminRoutesLivePage({
  searchParams,
}: {
  searchParams?: Promise<{
    date?: string;
  }>;
}) {
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const selectedDate = String(resolvedSearchParams?.date || todayISO());

  const { supabase, access } = await requireAdminPermission("routes.view");

  const googleMapsApiKey =
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ||
    process.env.GOOGLE_MAPS_API_KEY ||
    "";

  const drivers = await loadDriverLiveDashboardData({
    supabase,
    selectedDate,
    includeBookingMarkers: access.role !== "driver",
  });

  const sinceDate = new Date();
  sinceDate.setDate(sinceDate.getDate() - 13);
  const sinceIso = sinceDate.toISOString().slice(0, 10);

  let mapsUsageRows: MapsUsageDailyRow[] = [];

  const mapsUsageResult = await supabase
    .from("maps_api_usage_daily")
    .select("usage_date,surface,api_name,call_count")
    .gte("usage_date", sinceIso)
    .order("usage_date", { ascending: false })
    .order("call_count", { ascending: false })
    .limit(120);

  if (!mapsUsageResult.error && Array.isArray(mapsUsageResult.data)) {
    mapsUsageRows = mapsUsageResult.data as MapsUsageDailyRow[];
  }

  const totalCalls = mapsUsageRows.reduce(
    (sum, row) => sum + Number(row.call_count || 0),
    0,
  );

  const geocodingCalls = mapsUsageRows
    .filter((row) => String(row.api_name || "").toLowerCase() === "geocoding")
    .reduce((sum, row) => sum + Number(row.call_count || 0), 0);

  const directionsCalls = mapsUsageRows
    .filter((row) => String(row.api_name || "").toLowerCase() === "directions")
    .reduce((sum, row) => sum + Number(row.call_count || 0), 0);

  return (
    <div className="space-y-4">
      <DriverLiveDashboard
        selectedDate={selectedDate}
        googleMapsApiKey={googleMapsApiKey}
        drivers={drivers}
        variant="full"
      />

      <section className="rounded-[22px] border border-black/5 bg-white p-4 shadow-[0_10px_28px_rgba(0,0,0,0.04)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-lg font-semibold text-[#1f1e1b]">
              Maps API internal usage (last 14 days)
            </h3>
            <p className="mt-1 text-sm text-[#6c6258]">
              Internal counters from map screens to compare with Google Cloud billing.
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-xl bg-[#f7f1e8] px-3 py-2 text-center">
              <div className="font-semibold text-[#9a723e]">Total</div>
              <div className="text-base font-bold text-[#1f1e1b]">{totalCalls}</div>
            </div>
            <div className="rounded-xl bg-[#fff4d8] px-3 py-2 text-center">
              <div className="font-semibold text-[#9a723e]">Geocoding</div>
              <div className="text-base font-bold text-[#1f1e1b]">{geocodingCalls}</div>
            </div>
            <div className="rounded-xl bg-[#eef6ff] px-3 py-2 text-center">
              <div className="font-semibold text-[#355879]">Directions</div>
              <div className="text-base font-bold text-[#1f1e1b]">{directionsCalls}</div>
            </div>
          </div>
        </div>

        <div className="mt-3 overflow-auto rounded-xl border border-[#eee5d9]">
          <table className="min-w-full text-sm">
            <thead className="bg-[#fcfaf7] text-left text-xs uppercase tracking-[0.08em] text-[#8b8177]">
              <tr>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Surface</th>
                <th className="px-3 py-2">API</th>
                <th className="px-3 py-2 text-right">Calls</th>
              </tr>
            </thead>
            <tbody>
              {mapsUsageRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-[#8b8177]">
                    No usage rows yet. Open route planner/live tracker to start collecting.
                  </td>
                </tr>
              ) : (
                mapsUsageRows.map((row, index) => (
                  <tr key={`${row.usage_date}-${row.surface}-${row.api_name}-${index}`} className="border-t border-[#f0e8dc]">
                    <td className="px-3 py-2 font-medium text-[#1f1e1b]">{row.usage_date}</td>
                    <td className="px-3 py-2 text-[#6c6258]">{row.surface}</td>
                    <td className="px-3 py-2 text-[#6c6258]">{row.api_name}</td>
                    <td className="px-3 py-2 text-right font-semibold text-[#1f1e1b]">{Number(row.call_count || 0)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
