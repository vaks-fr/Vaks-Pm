/**
 * Motif LIKE des bases tenant `<db>_<slug>` pour une base de connexion donnée,
 * à passer en PARAMÈTRE lié (`$1`) — jamais interpolé dans le SQL. Les
 * jokers LIKE (`_`, `%`) et `\` présents dans le nom de base sont échappés :
 * `my_app` ne doit pas matcher `myXapp_…`.
 */
export function tenantDbLikePattern(dbName: string): string {
  return `${dbName.replace(/[\\_%]/g, '\\$&')}\\_%`;
}

/**
 * Slugs des bases tenant `<db>_<slug>` du cluster (mode pooled), énumérées via
 * `pg_database` (cluster-wide, lisible depuis n'importe quelle connexion).
 * `fallbackDbName` : base supposée quand l'URL n'en nomme aucune (les crons
 * utilisent `vakspm`, le nom par défaut du déploiement).
 */
export async function listTenantSlugs(
  prisma: { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> },
  databaseUrl: string | undefined = process.env.DATABASE_URL,
  fallbackDbName?: string,
): Promise<string[]> {
  if (!databaseUrl) return [];
  let dbName: string;
  try {
    dbName = new URL(databaseUrl).pathname.replace(/^\//, '') || fallbackDbName || '';
  } catch {
    return [];
  }
  if (!dbName) return [];
  const rows = await prisma.$queryRawUnsafe<{ datname: string }[]>(
    'SELECT datname FROM pg_database WHERE datname LIKE $1',
    tenantDbLikePattern(dbName),
  );
  return rows.map((r) => r.datname.slice(dbName.length + 1)).filter(Boolean);
}
