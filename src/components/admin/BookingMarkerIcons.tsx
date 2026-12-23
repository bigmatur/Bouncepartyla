import type { BookingMarkerIcon } from "@/lib/booking/booking-marker-icons";

export default function BookingMarkerIcons({
  icons,
  className,
  size = 24,
  maxItems,
}: {
  icons?: readonly BookingMarkerIcon[] | null;
  className?: string;
  size?: 16 | 20 | 24;
  maxItems?: number;
}) {
  if (!icons?.length) return null;
  const dimensions = { 16: "h-4 w-4", 20: "h-5 w-5", 24: "h-6 w-6" }[size];
  const visibleIcons = maxItems === undefined ? icons : icons.slice(0, Math.max(1, maxItems));
  const hiddenIcons = icons.slice(visibleIcons.length);

  return (
    <span
      role="group"
      aria-label="Booking options and markers"
      className={["inline-flex flex-wrap items-center gap-1", className || ""].join(" ")}
    >
      {visibleIcons.map(icon => (
        <span key={icon.id} title={icon.label} className={`inline-flex ${dimensions} shrink-0 items-center justify-center`}>
          {/* The API generates optimized 256px-or-smaller, environment-local images. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={icon.publicUrl}
            alt={icon.label}
            width={size}
            height={size}
            loading="lazy"
            className={`${dimensions} object-contain`}
          />
        </span>
      ))}
      {hiddenIcons.length > 0 && (
        <span
          className="text-[10px] font-semibold leading-none text-[#6c6258]"
          title={hiddenIcons.map(icon => icon.label).join(" · ")}
          aria-label={`${hiddenIcons.length} more: ${hiddenIcons.map(icon => icon.label).join(" · ")}`}
        >
          +{hiddenIcons.length}
        </span>
      )}
    </span>
  );
}
