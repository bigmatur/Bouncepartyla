import type { OperationalOptionDetail } from "@/lib/booking/operational-option-details";

export default function BookingOperationalOptionDetails({ details, embedded = false, showProduct = true, unmatchedStockIds }: {
  details?: readonly OperationalOptionDetail[];
  embedded?: boolean;
  showProduct?: boolean;
  unmatchedStockIds?: ReadonlySet<string>;
}) {
  if (!details?.length) return null;
  const groups = new Map<string | null, OperationalOptionDetail[]>();
  for (const row of details) {
    const group = groups.get(row.bookingItemId) || [];
    group.push(row);
    groups.set(row.bookingItemId, group);
  }
  return (
    <div className={embedded ? "min-w-0 space-y-2" : "mt-3 min-w-0 rounded-xl border border-[#e8decf] bg-[#fcfaf7] p-3 text-sm"}>
      {!embedded && <div className="font-semibold text-[#23313f]">Options</div>}
      {Array.from(groups.entries()).map(([itemId, rows]) => (
        <div key={itemId || "unlinked"} className="mt-2 space-y-2">
          {showProduct && <div className="break-words text-xs font-semibold text-[#6c6258]">
            {rows[0].productName || "Booking options"}
          </div>}
          {rows.map(row => (
            <div key={row.id} className="min-w-0 rounded-xl bg-white px-3 py-2 ring-1 ring-[#eee5d9]">
              {row.groupName && <div className="mb-0.5 break-words text-xs font-semibold text-[#6c6258] [overflow-wrap:anywhere]">
                {row.groupName}
              </div>}
              <div className="break-words font-medium text-[#23313f]">{row.label}{row.quantity && row.quantity !== 1 ? ` × ${row.quantity}` : ""}</div>
              {unmatchedStockIds?.has(row.id) && <div className="mt-1 text-xs font-semibold text-amber-800">
                No matching additional picking item
              </div>}
              {row.text.trim() && <div className="mt-1 whitespace-pre-wrap break-words text-[#23313f] [overflow-wrap:anywhere]">
                <strong>Customer comment: </strong>{row.text}
              </div>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
