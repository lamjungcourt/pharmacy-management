// Mutable "browser cookie" used by the next/headers mock in tests/setup.ts. `path` plays
// the x-pathname header the middleware hands to the root layout (page-access tests).
export const sessionCookie: { token: string | null; path?: string | null } = { token: null, path: null };
