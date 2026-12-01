/**
 * Production : refuse de démarrer avec des secrets JWT absents ou égaux aux
 * valeurs de dev (`configuration.ts`) — sinon n'importe qui peut forger un
 * jeton d'accès. Même garde-fou que la clé maître MFA_ENCRYPTION_KEY.
 */
export function assertProductionJwtSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const devDefaults = new Set(['dev-access-secret', 'dev-refresh-secret']);
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    const v = env[key]?.trim();
    if (!v || devDefaults.has(v)) {
      throw new Error(`${key} is missing or set to a development default — refusing to start in production.`);
    }
  }
}
