/** Who may open the messages page. Fails closed: with nobody listed, nobody gets in. */
export const parseList = (value: unknown): string[] =>
  (typeof value === 'string' ? value : '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

export const isAdmin = (email: string, env: { ADMIN_EMAILS: string }): boolean => parseList(env.ADMIN_EMAILS).includes(email.toLowerCase());
