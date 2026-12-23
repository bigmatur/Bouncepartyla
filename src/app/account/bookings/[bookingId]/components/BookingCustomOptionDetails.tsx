import type { OperationalOptionDetail } from "@/lib/booking/operational-option-details";
import type { BookingItem } from "../booking-types";

export default function BookingCustomOptionDetails({
  details,
  items,
}: {
  details?: readonly OperationalOptionDetail[];
  items: readonly BookingItem[];
}) {
  if (!details?.length) return null;
  const itemById = new Map(items.map((item, index) => [item.id, { item, index }]));

  return (
    <section className="rounded-[20px] border border-black/10 bg-white p-4 sm:rounded-[26px] sm:p-6">
      <h2 className="text-lg font-semibold tracking-[-0.03em] sm:text-xl">Other booking options</h2>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {details.map((detail) => {
          const linked = detail.bookingItemId ? itemById.get(detail.bookingItemId) : undefined;
          const productName = linked?.item.product_name || detail.productName;
          const heading = productName
            ? linked && items.filter(item => item.product_name === productName).length > 1
              ? `${productName} · Item ${linked.index + 1}` : productName
            : "Booking option";
          return (
            <article key={detail.id} className="min-w-0 rounded-[18px] border border-[#eadfce] bg-[#fbf7f1] px-4 py-3">
              <p className="break-words text-xs font-semibold text-[#9a7240]">{heading}</p>
              <p className="mt-1 break-words text-sm font-medium text-black/65">{detail.label}</p>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm font-semibold text-black/85"><strong>Customer comment: </strong>{detail.text}</p>
            </article>
          );
        })}
      </div>
    </section>
  );
}
