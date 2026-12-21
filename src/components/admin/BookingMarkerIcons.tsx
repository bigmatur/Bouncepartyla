import type { BookingMarkerIcon } from "@/lib/booking/booking-marker-icons";

export default function BookingMarkerIcons({
  icons,
  className,
}: {
  icons?: readonly BookingMarkerIcon[] | null;
  className?: string;
}) {
  if (!icons?.length) return null;

  return (
    <span
      role="group"
      aria-label="Booking options and markers"
      className={["inline-flex flex-wrap items-center gap-1", className || ""].join(" ")}
    >
      {icons.map(icon => (
        <span key={icon.id} title={icon.label} className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
          {/* The API generates optimized 256px-or-smaller, environment-local images. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={icon.publicUrl}
            alt={icon.label}
            width={24}
            height={24}
            loading="lazy"
            className="h-6 w-6 object-contain"
          />
        </span>
      ))}
    </span>
  );
}
