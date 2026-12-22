import type { OperationalOptionDetail } from "@/lib/booking/operational-option-details";

export default function BookingOperationalOptionDetails({ details }: {
  details?: readonly OperationalOptionDetail[];
}) {
  if (!details?.length) return null;
  return (
    <details className="mt-2 min-w-0 rounded-xl border border-[#e8decf] bg-[#fcfaf7] px-3 py-2 text-sm">
      <summary className="cursor-pointer break-words font-semibold text-[#23313f]">
        Option details ({details.length}) · <span className="font-normal">{details[0].text.slice(0, 70)}{details[0].text.length > 70 ? "…" : ""}</span>
      </summary>
      <div className="mt-2 space-y-2">
        {details.map(row => (
          <div key={row.id} className="min-w-0 border-t border-[#e8decf] pt-2">
            <div className="break-words text-xs font-semibold text-[#6c6258]">
              {row.productName || "Unlinked / unavailable item"} · {row.label}
            </div>
            <div className="whitespace-pre-wrap break-words text-[#23313f]">{row.text}</div>
          </div>
        ))}
      </div>
    </details>
  );
}
