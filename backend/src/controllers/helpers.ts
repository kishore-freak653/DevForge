/** Drops keys whose value is undefined (so `Object.keys(data)` lists only the fields actually being changed). */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Reads a route param as a string (Express 5 types params as string | string[] for some patterns). */
export function param(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  return typeof value === "string" ? value : "";
}
