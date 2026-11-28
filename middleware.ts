import { NextResponse, type NextRequest } from "next/server";

import { updateSession } from "@/lib/supabase/middleware";

export async function middleware(request: NextRequest) {
  const response =
    process.env.NODE_ENV !== "production"
      ? await Promise.race([
          updateSession(request),
          new Promise<NextResponse>((resolve) => {
            setTimeout(() => resolve(NextResponse.next({ request })), 2000);
          }),
        ])
      : await updateSession(request);

  if (process.env.NODE_ENV !== "production") {
    response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    response.headers.set("Pragma", "no-cache");
    response.headers.set("Expires", "0");
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};