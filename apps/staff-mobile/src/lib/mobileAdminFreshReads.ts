let requestSequence = 0;

// A distinct URL also bypasses native HTTP caches that ignore fetch's cache option.
export function freshMobileAdminGet(path: string): { path: string; init: RequestInit } {
  requestSequence += 1;
  const separator = path.includes("?") ? "&" : "?";
  return {
    path: `${path}${separator}_fresh=${Date.now()}-${requestSequence}`,
    init: {
      method: "GET",
      cache: "no-store",
      headers: { "Cache-Control": "no-cache, no-store", Pragma: "no-cache" },
    },
  };
}

export function createMobileReadGeneration() {
  let generation = 0;
  return {
    begin: () => ++generation,
    isCurrent: (token: number) => token === generation,
    invalidate: () => { generation += 1; },
  };
}