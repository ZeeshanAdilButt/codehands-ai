/** The same rule the server applies, so a form does not refuse what the server takes. */
export const emailOk = (s: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim())
