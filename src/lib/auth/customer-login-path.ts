const ACCOUNT_PATH = "/account";
const ACCOUNT_ORIGIN = "https://customer.invalid";

// Accept only local customer paths. Never send a customer to a staff route,
// another host, a normalized traversal, or the login page itself.
export function safeCustomerNextPath(value: unknown): string {
  const path = typeof value === "string" ? value.trim() : "";
  if (!/^\/account(?:[/?#]|$)/.test(path) || /[\u0000-\u001f\u007f]/.test(path)) {
    return ACCOUNT_PATH;
  }

  const pathname = path.split(/[?#]/, 1)[0];
  if (/\\|%(?:2f|5c|25)/i.test(pathname)) {
    return ACCOUNT_PATH;
  }

  const url = new URL(path, ACCOUNT_ORIGIN);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return ACCOUNT_PATH;
  }

  if (
    url.origin !== ACCOUNT_ORIGIN ||
    !/^\/account(?:\/|$)/.test(decodedPath) ||
    /^\/account\/login(?:\/|$)/.test(decodedPath) ||
    /[\u0000-\u001f\u007f\\]/.test(decodedPath)
  ) {
    return ACCOUNT_PATH;
  }

  return url.pathname + url.search + url.hash;
}

export function customerLoginPath(nextPath?: unknown, error?: string): string {
  const params = new URLSearchParams({
    next: safeCustomerNextPath(nextPath),
    mode: "customer",
  });

  if (error) {
    params.set("error", error);
  }

  return "/login?" + params.toString();
}

export function resolveLoginContext(nextPath: string | null, mode?: string) {
  const customerMode = mode === "customer" || Boolean(nextPath?.startsWith("/account"));
  return {
    customerMode,
    nextPath: customerMode ? safeCustomerNextPath(nextPath) : nextPath || "/admin",
  };
}
