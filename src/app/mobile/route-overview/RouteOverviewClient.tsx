"use client";

import { useState, type ComponentProps } from "react";
import BookingMarkerIcons from "@/components/admin/BookingMarkerIcons";
import BookingOperationalOptionDetails from "@/components/admin/BookingOperationalOptionDetails";
import type { BookingMarkerIcon } from "@/lib/booking/booking-marker-icons";
import type { OperationalOptionDetail } from "@/lib/booking/operational-option-details";
import MultiDriverRouteMap from "@/components/admin/routes/MultiDriverRouteMap";
import RouteOrder, { RouteOrderStop } from "./RouteOrder";

type MapProps = ComponentProps<typeof MultiDriverRouteMap>;

type Segments = Parameters<
  NonNullable<MapProps["onRouteSegmentsChange"]>
>[0];

export default function RouteOverviewClient({
  apiKey,
  warehouseOriginAddress,
  groups,
  markerIconsByStop,
  optionDetailsByStop,
}: Pick<MapProps, "apiKey" | "warehouseOriginAddress" | "groups"> & {
  markerIconsByStop: Record<string, BookingMarkerIcon[]>;
  optionDetailsByStop: Record<string, OperationalOptionDetail[]>;
}) {
  const [segments, setSegments] = useState<Segments>({});

  if (!apiKey) {
    return <p>Google Maps is not configured.</p>;
  }

  if (!groups.some((group) => group.stops.length > 0)) {
    return <p>No scheduled stops for this date.</p>;
  }

  return (
    <div className="space-y-4 p-3">
      <MultiDriverRouteMap
        apiKey={apiKey}
        warehouseOriginAddress={warehouseOriginAddress}
        groups={groups}
        className="relative h-[55vh] min-h-[320px] w-full overflow-hidden rounded-xl"
        onRouteSegmentsChange={setSegments}
      />

<h2>Route order</h2>
{groups.map(group => <RouteOrder key={group.driverId}>{group.stops.map((stop, index) => { const leg = (segments[group.driverId] || []).find(item => item.toStopId === stop.id); return <RouteOrderStop key={stop.id} index={index} warehouse={Boolean(warehouseOriginAddress)} delivery={stop.stopType === "delivery"} distance={leg?.distanceText} duration={leg?.durationText} />; })}</RouteOrder>)}
<h2>Stop details</h2>
{groups.map(group => (
<div key={group.driverId}>
{group.stops.map((stop, index) => {
const leg = (segments[group.driverId] || []).find(item => item.toStopId === stop.id);

            return (
              <div key={stop.id} className="rounded-xl border p-3">
                {leg ? (
                  <p className="mb-2 text-sm text-gray-500">
                    {leg.distanceText || "Distance unavailable"}
                    {" · "}
                    {leg.durationText || "Time unavailable"}
                  </p>
                ) : null}

                <p
                  className={
                    stop.stopType === "delivery"
                      ? "font-semibold text-green-700"
                      : "font-semibold text-red-700"
                  }
                >
                  {index + 1}.{" "}
                  {stop.stopType === "delivery" ? "Delivery" : "Pickup"}
                </p>

                <p>{stop.scheduledStartTime?.slice(0, 5)}</p>

                <p>
                  {[stop.address, stop.city, stop.state, stop.zip]
                    .filter(Boolean)
                    .join(", ")}
                </p>
                <BookingMarkerIcons icons={markerIconsByStop[stop.id]} size={24} className="mt-2" />
                {stop.items_summary?.trim() ? (
                  <p className="mt-2 border-t pt-2 whitespace-pre-line break-words text-sm font-medium">
                    {stop.items_summary.trim()}
                  </p>
                ) : null}
                <BookingOperationalOptionDetails details={optionDetailsByStop[stop.id]} />
                                 </div>);
          })}
        </div>
      ))}
    </div>
  );
}
