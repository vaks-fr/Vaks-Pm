#!/usr/bin/env node
// ============================================================================
// generate.mjs — manifeste de cluster (JSON) → artefacts de déploiement.
//
// Usage :
//   node infra/cluster/generate.mjs [--check] [--out <dir>] [manifest.json]
//     --check        valide les invariants et sort (n'écrit rien)
//     --out <dir>    répertoire de sortie (défaut: out/)
//     manifest       défaut: infra/cluster.json
//
// Produit dans <out>/ :
//   docker-stack.gen.yml      stack Swarm (placement par labels + controlplane
//                             + pool data-plane + une cellule par tenant dédié)
//   traefik-dynamic.gen.yml   routers (auth→controlplane, cellules par Host, pool)
//   labels.sh                 node labels Swarm (vaks.cp/app/tenant.*)
//   secrets.md                mémo des `docker secret` à créer
//   host-<name>.sh            script autonome par host (tier DB selon rôles)
//   deploy-ssh.sh             orchestrateur SSH (exécute tout dans l'ordre)
//
// Node stdlib uniquement (pas de dépendance). Le manifeste est du JSON pour
// éviter un parseur YAML.
// ============================================================================
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ---------- args ----------
const argv = process.argv.slice(2);
let checkOnly = false;
let outDir = 'out';
let manifestPath = 'infra/cluster.json';
let selectedZone = null; // multi-DC : rend le bundle d'une seule zone
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--check') checkOnly = true;
  else if (a === '--out') outDir = argv[++i];
  else if (a === '--zone') selectedZone = argv[++i];
  else manifestPath = a;
}

// ---------- helpers ----------
const errors = [];
const warnings = [];
const err = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

/** Remplace ${VAR} par process.env.VAR (récursif sur strings d'objet). */
function resolveEnv(v) {
  if (typeof v === 'string') return v.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? `\${${k}}`);
  if (Array.isArray(v)) return v.map(resolveEnv);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = resolveEnv(val);
    return o;
  }
  return v;
}

// ---------- load ----------
let raw;
try {
  raw = readFileSync(manifestPath, 'utf8');
} catch (e) {
  console.error(`ERROR: manifest not found: ${manifestPath}`);
  process.exit(1);
}
let m;
try {
  m = JSON.parse(raw);
} catch (e) {
  console.error(`ERROR: invalid JSON in ${manifestPath}: ${e.message}`);
  process.exit(1);
}
m = resolveEnv(m);

// ---------- defaults ----------
m.mode = m.mode || 'ha';
m.dbName = m.dbName || 'vakspm';
m.deploymentMode = m.deploymentMode || 'pooled';
m.baseDomain = m.baseDomain || '';
m.hosts = m.hosts || [];
m.tenants = m.tenants || [];
m.infraPlacement = m.infraPlacement || {};
m.controlPlane = m.controlPlane || {};

// ---------- images ----------
// imageSource : 'ghcr' (défaut) = tirer les images pré-buildées depuis un registre
//   (docker stack deploy récupère `<imagePrefix>-<svc>:<imageTag>`) ; 'build' =
//   builder depuis les sources sur l'hôte de déploiement (air-gapped / sans egress).
// imagePrefix/imageTag ne servent qu'en mode ghcr (surchargeables pour un miroir).
const imageSource = m.imageSource === 'build' ? 'build' : 'ghcr';
const imagePrefix = m.imagePrefix || 'ghcr.io/vaks-fr/vakspm';
const imageTag = m.imageTag || 'latest';
const img = (svc) => (imageSource === 'build' ? `vaks-pm/${svc}:latest` : `${imagePrefix}-${svc}:${imageTag}`);

// ---------- encryption options ----------
// Manifeste `encryption` : { diskLuks, pgVerify, pgCaFile, pgTlsMode }.
//   diskLuks  (défaut true)  : chiffrement at-rest LUKS/Tang des volumes db (HA).
//                              false ⇒ les host-*.sh n'exécutent PAS 15-tang/18-luks.
//   pgVerify  (défaut false) : vérification stricte du certificat TLS app↔Postgres.
//                              true ⇒ monte la CA en config `pg_ca_v1` sur api/controlplane
//                              (+ cellules) et pose PG_TLS_CA/PG_TLS_MODE.
//   pgCaFile  (défaut infra/certs/pg-ca.crt) : PEM de la CA, relatif au repo.
//   pgTlsMode (verify-ca|verify-full)        : mode de vérification (défaut verify-ca).
//   overlay   (défaut true)  : chiffrement IPsec du réseau overlay Swarm (in-transit).
//                              false ⇒ réseau en clair, activable day-2 via
//                              infra/crypto/enable-overlay-ipsec.sh (stack rm + deploy).
//   internalTls (défaut true) : TLS interne etcd (peer+client) + PostgreSQL (ssl=on)
//                              + app→PG. false ⇒ cluster né en CLAIR interne,
//                              activable day-2 via infra/crypto/enable-pg-tls.sh
//                              et rebuild-etcd-tls.sh. pgVerify implique internalTls.
const enc = m.encryption || {};
const encDiskLuks = enc.diskLuks !== false;
const encOverlay = enc.overlay !== false;
const encInternalTls = enc.internalTls !== false;
const encPgVerify = enc.pgVerify === true && encInternalTls;
const encPgMode = enc.pgTlsMode === 'verify-full' ? 'verify-full' : 'verify-ca';

// ---------- ACME / Let's Encrypt (TLS public trusted) ----------
// tls.acme: { email, staging?, domains?: [...] }. Si présent, Traefik émet un
// vrai certificat via Let's Encrypt (challenge TLS-ALPN-01 sur le port 443) ;
// le self-signed reste le fallback (defaultCertificate). Domaines = ceux fournis
// sinon dérivés des domaines de tenants. ⚠️ le stockage acme.json est mono-writer
// → Traefik est épinglé à UN seul nœud cp quand ACME est actif (cf. bloc traefik).
const acme = (m.tls && m.tls.acme) || null;
const acmeStaging = acme ? acme.staging === true : false;
const acmeDomains = acme
  ? (Array.isArray(acme.domains) && acme.domains.length
      ? acme.domains
      : (m.tenants || []).map((t) => t.domain).filter(Boolean))
  : [];
// Nœud qui porte Traefik quand ACME est actif (stockage acme.json épinglé) :
// le 1er cp en HA, l'unique hôte en single.
const traefikNode = (m.hosts || []).find((h) => (h.roles || []).includes('cp')) || (m.hosts || [])[0];
if (acme && !acme.email) err("tls.acme.email requis (email de contact Let's Encrypt).");
if (acme && !acmeDomains.length) warn('tls.acme sans domaine : Traefik émettra un cert à la demande par Host (risque de rate-limit). Renseigner tls.acme.domains ou déclarer des tenants.');
const encPgCaFile = (enc.pgCaFile || 'infra/certs/pg-ca.crt').replace(/^\.?\//, '');
const PG_CA_TARGET = '/etc/vaks/pg-ca/ca.crt';
if (encPgVerify && !encPgCaFile.startsWith('infra/certs/')) {
  warn(`encryption.pgCaFile is outside infra/certs/ (${encPgCaFile}): deploy-ssh.sh only copies infra/certs/ to the hosts — put the CA under infra/certs/.`);
}

// ---------- multi-DC (zones) ----------
// Chaque `host.zone` désigne un datacenter. >1 zone ⇒ on génère UN bundle par
// zone (= 1 Swarm/DC). La zone `primaryZone` porte le Postgres R/W ; les autres
// zones tournent un Patroni STANDBY (réplication async depuis la primary).
const zoneOf = (h) => h.zone || null;
const allZones = [...new Set(m.hosts.map(zoneOf).filter(Boolean))];
const multiZone = allZones.length > 1;
const primaryZone = m.primaryZone || allZones[0] || null;
let isPrimaryZone = true;
let standbyPrimaryHost = null;

if (multiZone && !selectedZone) {
  // Dispatcher : ré-invoque ce script une fois par zone (--zone), puis runbook.
  const self = fileURLToPath(import.meta.url);
  for (const z of allZones) {
    const a2 = checkOnly ? ['--check'] : [];
    a2.push('--zone', z, '--out', join(outDir, z), manifestPath);
    const r = spawnSync(process.execPath, [self, ...a2], { stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status || 1);
  }
  if (!checkOnly) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'multidc.md'), multidcRunbook(m, allZones, primaryZone));
    console.log(`✓ multi-DC: ${allZones.length} zone(s) → ${outDir}/<zone>/ + multidc.md`);
  }
  process.exit(0);
}

if (selectedZone) {
  const full = m.hosts;
  isPrimaryZone = selectedZone === primaryZone;
  if (!isPrimaryZone) {
    const primDb = full.find((h) => zoneOf(h) === primaryZone && (h.roles || []).includes('db'));
    standbyPrimaryHost = primDb ? primDb.ip : null;
  }
  m.hosts = full.filter((h) => zoneOf(h) === selectedZone);
  // Scope infraPlacement à la zone (redis/garage sont par-DC).
  if (m.infraPlacement.redis && !m.hosts.some((h) => h.name === m.infraPlacement.redis)) delete m.infraPlacement.redis;
  if (Array.isArray(m.infraPlacement.garage)) m.infraPlacement.garage = m.infraPlacement.garage.filter((n) => m.hosts.some((h) => h.name === n));
}

const s3 = m.s3 || {};
s3.endpoint = s3.endpoint || 'garage';
s3.port = String(s3.port || 3900);
s3.region = s3.region || 'garage';
s3.accessKey = s3.accessKey || '';

// Garage : `infraPlacement.garage` accepte un host (string) OU une liste (HA).
const garageHosts = m.infraPlacement.garage == null
  ? []
  : Array.isArray(m.infraPlacement.garage)
    ? m.infraPlacement.garage
    : [m.infraPlacement.garage];
const garageMulti = garageHosts.length > 1;
// Réplication Garage : 3 nœuds → 3, 2 nœuds → 2, sinon 1 (single-node, pas HA).
const garageReplication = garageHosts.length >= 3 ? 3 : garageHosts.length === 2 ? 2 : 1;

const role = (h, r) => Array.isArray(h.roles) && h.roles.includes(r);
const hostsWith = (r) => m.hosts.filter((h) => role(h, r));
const hostByName = (n) => m.hosts.find((h) => h.name === n);

// ---------- validation ----------
if (!['single', 'ha'].includes(m.mode)) err(`invalid mode: ${m.mode} (single|ha)`);
if (!m.hosts.length) err('aucun host défini');

const names = new Set();
for (const h of m.hosts) {
  if (!h.name) err('un host sans `name`');
  if (names.has(h.name)) err(`host name dupliqué: ${h.name}`);
  names.add(h.name);
  if (!h.ip) err(`host ${h.name} sans \`ip\``);
}

if (m.mode === 'single') {
  if (m.hosts.length !== 1) warn(`mode single avec ${m.hosts.length} hosts — seul le premier est utilisé`);
} else {
  const cp = hostsWith('cp');
  const etcd = hostsWith('etcd');
  const app = hostsWith('app');
  if (cp.length < 2) err(`mode ha: control plane non-HA — il faut >=2 hosts avec le rôle "cp" (actuel: ${cp.length})`);
  for (const h of cp) if (!role(h, 'manager')) err(`cp host ${h.name} must also be a "manager" (Traefik binds host ports)`);
  // Le secret `database_url` vise `<1er manager>:5000` (HAProxy) ; or HAProxy
  // n'est installé que sur les hosts "db" (30-haproxy.sh) → sinon DSN mort.
  const firstMgr = m.hosts.find((h) => role(h, 'manager'));
  if (firstMgr && !role(firstMgr, 'db')) {
    err(`the first "manager" host (${firstMgr.name}) must also have the "db" role: database_url targets its HAProxy (:5000)`);
  }
  if (etcd.length < 3 || etcd.length % 2 === 0) warn(`etcd: ${etcd.length} membre(s) — recommandé impair >=3 (quorum)`);
  if (!app.length) err('mode ha: aucun host avec le rôle "app" (services data)');
  if (!m.infraPlacement.redis) warn('infraPlacement.redis not set: redis is unconstrained → Swarm reschedules it on a healthy node on crash (empty volume after the move, soft state → OK; queued jobs are lost)');
  else if (!hostByName(m.infraPlacement.redis)) err(`infraPlacement.redis = "${m.infraPlacement.redis}": unknown host`);
  else warn('redis is pinned: on its host crash it stays down until the host returns (the volume — hence the BullMQ queue — is preserved). Omit infraPlacement.redis for Swarm auto-heal.');
  if (!garageHosts.length) err('infraPlacement.garage is missing');
  for (const n of garageHosts) if (!hostByName(n)) err(`infraPlacement.garage: unknown host "${n}"`);
  if (garageHosts.length === 1) warn('garage sur 1 seul host : SPOF (pas de HA du S3). Mettre une liste de >=2 hosts pour répliquer.');
  if (!m.controlPlane.vip && cp.length >= 2) warn('controlPlane.vip is absent: set up DNS round-robin over the cp hosts for a single entry point');
}

const slugs = new Set();
for (const t of m.tenants) {
  if (!/^[a-z0-9-]+$/.test(t.slug || '')) err(`invalid tenant slug: ${t.slug}`);
  // adminEmail / seed finissent NON quotés dans une commande distante (sudo +
  // docker exec sh -c '…') du script généré : on n'accepte que des formats sûrs.
  if (t.adminEmail && !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(t.adminEmail)) {
    err(`tenant ${t.slug}: invalid adminEmail "${t.adminEmail}"`);
  }
  if (t.seed && !/^[a-z0-9-]+$/.test(t.seed)) err(`tenant ${t.slug}: invalid seed "${t.seed}" (expected [a-z0-9-])`);
  if (slugs.has(t.slug)) err(`slug tenant dupliqué: ${t.slug}`);
  slugs.add(t.slug);
  if (!['pooled', 'dedicated'].includes(t.profile || 'pooled')) err(`tenant ${t.slug}: invalid profile (pooled|dedicated)`);
  if (Array.isArray(t.placement)) {
    for (const hn of t.placement) {
      const h = hostByName(hn);
      if (!h) err(`tenant ${t.slug}: unknown placement host "${hn}"`);
      else if (m.mode === 'ha' && !role(h, 'app')) err(`tenant ${t.slug}: host "${hn}" n'a pas le rôle "app"`);
    }
  }
}
if (m.deploymentMode === 'pooled' && !m.baseDomain) warn('deploymentMode pooled sans baseDomain : la résolution par Host ne marchera pas');

// ---------- report ----------
for (const w of warnings) console.error(`⚠  ${w}`);
if (errors.length) {
  for (const e of errors) console.error(`✖  ${e}`);
  console.error(`\n${errors.length} error(s) — nothing generated.`);
  process.exit(1);
}
if (checkOnly) {
  console.log(`✓ manifest valid (${m.mode}, ${m.hosts.length} host(s), ${m.tenants.length} tenant(s))${warnings.length ? `, ${warnings.length} warning(s)` : ''}`);
  process.exit(0);
}

// ---------- rendering ----------
const dedicated = m.tenants.filter((t) => t.profile === 'dedicated');
const slugUnderscore = (s) => s.replace(/-/g, '_');
const ha = m.mode === 'ha';

/**
 * `TENANCY_CUSTOM_DOMAINS` — mappe un tenant servi sur un domaine qui ne suit PAS
 * la forme canonique `<slug>.<baseDomain>`. Uniquement pour un `domain` de tenant
 * atypique (domaine propre au client). Le cas MCP est traité à part, ci-dessous.
 */
const customDomainPairs = (() => {
  const pairs = new Map();
  for (const t of m.tenants) {
    if (!t.slug) continue;
    const canonical = m.baseDomain ? `${t.slug}.${m.baseDomain}`.toLowerCase() : null;
    const h = String(t.domain || '').trim().toLowerCase();
    if (h && h !== canonical) pairs.set(h, t.slug);
  }
  return [...pairs].map(([h, s]) => `${h}=${s}`).join(',');
})();

/**
 * `TENANCY_MCP_DOMAINS` — domaines de base sous lesquels un serveur MCP publie
 * TOUS les tenants (`<slug>.<mcpDomain>`). Déclaré une fois dans le manifeste
 * (`mcp.publicDomains`), il couvre toutes les organisations : l'API résout le
 * slug sur le premier label. Sert au MCP en DMZ dont le domaine public diffère
 * du domaine interne — le MCP relaie le Host public tel quel, l'API le résout.
 */
const mcpPublicDomains = (Array.isArray(m.mcp?.publicDomains) ? m.mcp.publicDomains : [])
  .map((d) => String(d).trim().toLowerCase())
  .filter(Boolean)
  .join(',');

// --- secrets command block partagé (lecture /run/secrets → env) ---
const secretExports = [
  'export JWT_ACCESS_SECRET=$$(cat /run/secrets/jwt_access_secret)',
  'export JWT_REFRESH_SECRET=$$(cat /run/secrets/jwt_refresh_secret)',
  'export DATABASE_URL=$$(cat /run/secrets/database_url)',
  'export MFA_ENCRYPTION_KEY=$$(cat /run/secrets/mfa_encryption_key)',
  'export WORKER_API_TOKEN=$$(cat /run/secrets/worker_api_token)',
  'export SSO_OIDC_CLIENT_SECRET=$$(cat /run/secrets/sso_oidc_secret)',
];
const appSecrets = ['jwt_access_secret', 'jwt_refresh_secret', 'database_url', 's3_secret_key', 'mfa_encryption_key', 'worker_api_token', 'sso_oidc_secret', 'redis_password'];

function appEnv(extra = {}) {
  const base = {
    NODE_ENV: 'production',
    API_PORT: '"3000"',
    REDIS_URL: 'redis://redis:6379',
    // Mot de passe Redis injecté dans REDIS_URL au démarrage (api/src/redis-env.ts).
    REDIS_PASSWORD_FILE: '/run/secrets/redis_password',
    S3_ENDPOINT: s3.endpoint,
    S3_PORT: `"${s3.port}"`,
    S3_ACCESS_KEY: s3.accessKey || '""',
    S3_REGION: s3.region,
    APP_URL: 'http://localhost',
    DEPLOYMENT_MODE: m.deploymentMode,
    TENANCY_BASE_DOMAIN: m.baseDomain,
    // Tenant sur un domaine atypique (hors `<slug>.<baseDomain>`).
    ...(customDomainPairs ? { TENANCY_CUSTOM_DOMAINS: `"${customDomainPairs}"` } : {}),
    // Domaine(s) public(s) d'un serveur MCP (DMZ) — une valeur, tous les tenants.
    ...(mcpPublicDomains ? { TENANCY_MCP_DOMAINS: `"${mcpPublicDomains}"` } : {}),
    // TLS interne (DORA) : app↔PostgreSQL chiffré. Activé en HA (Patroni écoute en
    // SSL via le bootstrap) SAUF si encryption.internalTls=false (cluster né en clair,
    // TLS activable day-2). En single, PostgreSQL tourne en conteneur SANS SSL →
    // PG_TLS="1" ferait crash-looper l'api ('server does not support SSL') → "0".
    PG_TLS: (ha && encInternalTls) ? '"1"' : '"0"',
    // Vérification stricte du cert serveur Postgres si encryption.pgVerify (sinon
    // chiffré-sans-vérification, défaut). La CA est montée en config (cf. pg_ca_v1).
    ...(encPgVerify ? { PG_TLS_CA: PG_CA_TARGET, PG_TLS_MODE: encPgMode } : {}),
    ...extra,
  };
  return Object.entries(base)
    .map(([k, v]) => `      ${k}: ${v}`)
    .join('\n');
}

function deployBlock({ replicas, constraint, spread, startFirst = true }) {
  const lines = ['    deploy:', `      replicas: ${replicas}`];
  if (startFirst) lines.push('      update_config: { parallelism: 1, order: start-first }');
  if (constraint || spread) {
    lines.push('      placement:');
    if (constraint) lines.push(`        constraints: [${constraint}]`);
    if (spread) lines.push(`        preferences: [{ spread: node.id }]`);
  }
  return lines.join('\n');
}

function appCommand(withDbPush) {
  // Mêmes exports de secrets dans les deux rôles ; seul le `prisma db push`
  // (réservé au data-plane qui possède le schéma) diffère.
  const exps = [...secretExports];
  const tail = withDbPush
    ? 'npx prisma db push --accept-data-loss && node dist/main.js'
    : 'node dist/main.js';
  return ['    command: >', '      sh -c "' + exps.join(' &&\n             ') + ' &&\n             ' + tail + '"'].join('\n');
}

// `image` défaut img('api') : historiquement codé en dur, ce qui obligeait web et
// worker à être émis en littéraux dupliqués plus bas. Le paramétrer permet de
// passer par ce helper pour tout service applicatif.
// `healthcheck` / `stopGrace` sont des clés de SERVICE (pas de `deploy:`), donc
// deployBlock() ne peut pas les porter.
function service(name, { env, secrets, command, deploy, configs, image, healthcheck, stopGrace, networks = ['vakspm'], extra }) {
  const parts = [`  ${name}:`, `    image: ${image || img('api')}`, '    environment:', env];
  if (secrets) parts.push('    secrets:\n' + secrets.map((s) => `      - ${s}`).join('\n'));
  if (configs && configs.length) parts.push('    configs:\n' + configs.map((c) => `      - source: ${c.source}\n        target: ${c.target}`).join('\n'));
  if (command) parts.push(command);
  if (healthcheck) parts.push(healthcheck);
  if (stopGrace) parts.push(`    stop_grace_period: ${stopGrace}`);
  parts.push(`    networks: [${networks.join(', ')}]`);
  if (extra) parts.push(extra);
  parts.push(deploy);
  return parts.join('\n');
}

// Healthcheck HTTP standard (clé de service). Avec `order: start-first` et SANS
// healthcheck, une tâche est réputée prête dès que le process démarre : le VIP
// Swarm lui envoie du trafic avant que le serveur n'écoute, soit un 502 à chaque
// rolling update. Timings calqués sur deploy/helm/vaks-pm/templates/api.yaml.
function healthcheckBlock({ port, path = '/healthz' }) {
  return [
    '    healthcheck:',
    `      test: ["CMD-SHELL", "wget -q -O- http://127.0.0.1:${port}${path} >/dev/null 2>&1 || exit 1"]`,
    '      interval: 10s',
    '      timeout: 3s',
    '      retries: 3',
    '      start_period: 20s',
  ].join('\n');
}

// ----- services data/control -----
const cpConstraint = ha ? 'node.labels.vaks.cp == true' : null;
const appConstraint = ha ? 'node.labels.vaks.app == true' : null;
const cpReplicas = ha ? hostsWith('cp').length : 1;

const services = [];

// Montage de la CA Postgres (config Swarm) sur les services qui ouvrent une
// connexion à la base, quand la vérification stricte est demandée.
const pgCaMount = encPgVerify ? [{ source: 'pg_ca_v1', target: PG_CA_TARGET }] : undefined;

// control plane
services.push(
  service('controlplane', {
    env: appEnv({ SERVICE_ROLE: 'control-plane' }),
    secrets: appSecrets,
    command: appCommand(false),
    deploy: deployBlock({ replicas: cpReplicas, constraint: cpConstraint, spread: ha }),
    configs: pgCaMount,
  }),
);

// pool api (data-plane)
services.push(
  service('api', {
    env: appEnv({ SERVICE_ROLE: 'data-plane' }),
    secrets: appSecrets,
    command: appCommand(true),
    // `mcp-api` : le serveur MCP joint l'API (http://api:3000) par ce seul réseau.
    networks: ['vakspm', 'mcp-api'],
    deploy: deployBlock({ replicas: ha ? 2 : 1, constraint: appConstraint, spread: ha }),
    configs: pgCaMount,
  }),
);

// worker
{
  const wenv = ['      NODE_ENV: production', '      REDIS_URL: redis://redis:6379', '      REDIS_PASSWORD_FILE: /run/secrets/redis_password', '      INTERNAL_API_URL: http://api:3000'].join('\n');
  const wcmd = ['    command: >', '      sh -c "export SMTP_PASSWORD=$$(cat /run/secrets/smtp_password) &&', '             export WORKER_API_TOKEN=$$(cat /run/secrets/worker_api_token) &&', '             node dist/main.js"'].join('\n');
  services.push(
    [
      '  worker:',
      `    image: ${img('worker')}`,
      '    environment:',
      wenv,
      '    secrets:\n      - smtp_password\n      - worker_api_token\n      - syslog_client_key\n      - redis_password',
      wcmd,
      '    networks: [vakspm]',
      deployBlock({ replicas: ha ? 2 : 1, constraint: appConstraint, spread: false, startFirst: false }),
    ].join('\n'),
  );
}

// ----- cellules (tenants dédiés) : clones pool-api routés par Host -----
for (const t of dedicated) {
  let constraint = appConstraint;
  if (Array.isArray(t.placement)) constraint = `node.labels.vaks.tenant.${slugUnderscore(t.slug)} == true`;
  const reps = ha && t.ha ? 2 : 1;
  services.push(
    service(`api-${t.slug}`, {
      env: appEnv({ SERVICE_ROLE: 'data-plane' }),
      secrets: appSecrets,
      command: appCommand(false),
      deploy: deployBlock({ replicas: reps, constraint, spread: t.ha }),
      configs: pgCaMount,
    }),
  );
  const wenv = ['      NODE_ENV: production', '      REDIS_URL: redis://redis:6379', '      REDIS_PASSWORD_FILE: /run/secrets/redis_password', `      INTERNAL_API_URL: http://api-${t.slug}:3000`].join('\n');
  const wcmd = ['    command: >', '      sh -c "export SMTP_PASSWORD=$$(cat /run/secrets/smtp_password) &&', '             export WORKER_API_TOKEN=$$(cat /run/secrets/worker_api_token) &&', '             node dist/main.js"'].join('\n');
  services.push(
    [
      `  worker-${t.slug}:`,
      `    image: ${img('worker')}`,
      '    environment:',
      wenv,
      '    secrets:\n      - smtp_password\n      - worker_api_token\n      - syslog_client_key\n      - redis_password',
      wcmd,
      '    networks: [vakspm]',
      deployBlock({ replicas: reps, constraint, spread: t.ha, startFirst: false }),
    ].join('\n'),
  );
}

// ----- mcp (connecteur IA) -----
// Transport Streamable-HTTP **stateless** : chaque POST /mcp construit un
// serveur jetable, rien n'est partagé entre requêtes ni entre réplicas — c'est
// ce qui rend le multi-réplica sûr par construction. Ce service ne monte AUCUN
// secret : il relaie le bearer et laisse l'API valider le jeton et appliquer le
// RBAC (cf. mcp/src/main.ts).
{
  const mcpEnv = [
    '      NODE_ENV: production',
    '      PORT: "8080"',
    '      VAKS_API_URL: http://api:3000',
    '      VAKS_API_PREFIX: api/v1',
    // Le serveur reconstruit ~95 tools validés par zod à CHAQUE requête.
    '      NODE_OPTIONS: "--max-old-space-size=112"',
    // ⚠ VAKS_TENANT_HOST et VAKS_AUTH_SERVER_MODE volontairement ABSENTS :
    //  - sans VAKS_TENANT_HOST, le tenant vient du Host entrant → un seul
    //    déploiement sert N tenants (pooled). Le définir épinglerait tout.
    //  - sans VAKS_AUTH_SERVER_MODE, mode `self` ; en co-localisé `self` et
    //    `tenant` résolvent le même host, le changer est du risque pur.
  ].join('\n');
  services.push(
    service('mcp', {
      image: img('mcp'),
      env: mcpEnv,
      healthcheck: healthcheckBlock({ port: 8080 }),
      // > DRAIN_MS (25 s) > VAKS_API_TIMEOUT_MS (20 s) : un appel de tool
      // légitime peut occuper 20 s, une grâce plus courte couperait exactement
      // les appels lents qu'on cherche à protéger.
      stopGrace: '30s',
      // Isolé : ni Redis, ni Garage, ni worker (cf. déclaration réseau `mcp-api`).
      networks: ['mcp-api'],
      // Durcissement (pièce exposée à Internet ; image déjà non-root).
      extra: ['    read_only: true', '    cap_drop: [ALL]', '    volumes:', '      - type: tmpfs', '        target: /tmp'].join('\n'),
      deploy: deployBlock({ replicas: ha ? 2 : 1, constraint: appConstraint, spread: ha }),
    }),
  );
}

// ----- web -----
services.push(
  [
    '  web:',
    `    image: ${img('web')}`,
    '    networks: [vakspm]',
    deployBlock({ replicas: ha ? 2 : 1, constraint: null, spread: false }),
  ].join('\n'),
);

// ----- redis / garage / traefik / (postgres en single) -----
// redis : mono-instance. Épinglée si infraPlacement.redis est fourni (volume
// stable, mais bloquée au crash de l'hôte) ; sinon SANS contrainte → Swarm
// l'auto-répare sur un nœud sain (volume neuf au déplacement). Soft state.
const redisNode = ha && m.infraPlacement.redis ? `node.hostname == ${m.infraPlacement.redis}` : null;
services.push(
  [
    '  redis:',
    '    image: redis:7-alpine',
    // requirepass depuis le secret ; exec → Redis PID 1 (arrêt propre), user `redis`.
    '    secrets:\n      - redis_password',
    '    command: ["sh", "-c", "exec docker-entrypoint.sh redis-server --requirepass \\"$$(cat /run/secrets/redis_password)\\""]',
    '    volumes: [redisdata:/data]',
    '    networks: [vakspm]',
    deployBlock({ replicas: 1, constraint: redisNode, spread: false, startFirst: false }),
  ].join('\n'),
);
// garage : multi-nœud (HA, réplication native) si plusieurs hosts, sinon single.
const garageSecrets = '    secrets:\n      - source: garage_rpc_secret\n        target: garage_rpc_secret\n        mode: 0400\n      - source: garage_admin_token\n        target: garage_admin_token\n        mode: 0400';
let garageDeploy;
if (garageMulti) {
  // mode global sur les nœuds labellisés vaks.garage : 1 instance/nœud, chacune
  // avec son volume local → réplication garage entre nœuds (replication_factor).
  garageDeploy = ['    deploy:', '      mode: global', '      placement:', '        constraints: [node.labels.vaks.garage == true]'].join('\n');
} else {
  garageDeploy = deployBlock({ replicas: 1, constraint: ha ? `node.hostname == ${garageHosts[0]}` : null, spread: false, startFirst: false });
}
services.push(
  [
    '  garage:',
    '    image: dxflrs/garage:v1.3.1',
    '    configs:\n      - source: garage_config_gen\n        target: /etc/garage.toml',
    garageSecrets,
    // Bind sur le volume LUKS chiffré (cf. 18-luks-data.sh, monté avant docker).
    "    volumes: ['/srv/vaks/garage:/var/lib/garage']",
    '    networks: [vakspm]',
    garageDeploy,
  ].join('\n'),
);
// garage-reconnect : réconciliateur de peering (HA multi-nœud uniquement). La
// config Garage n'a ni `rpc_public_addr` statique ni `bootstrap_peers` (IP overlay
// dynamiques) → après un redémarrage SIMULTANÉ des nœuds, chacun repart isolé et
// ne se re-découvre pas (split-brain → perte du quorum S3). Ce service résout en
// boucle les tasks Garage (DNS Swarm) et les reconnecte via l'admin API →
// cluster AUTO-GUÉRISSANT. Idempotent, réutilise `garage_admin_token`.
if (garageMulti) {
  services.push(
    [
      '  garage-reconnect:',
      '    image: alpine:3.24',
      '    command: sh /garage-reconnect.sh',
      '    configs:\n      - source: garage_reconnect_gen\n        target: /garage-reconnect.sh',
      '    secrets:\n      - source: garage_admin_token\n        target: garage_admin_token\n        mode: 0400',
      '    environment:\n      GARAGE_TASKS_DNS: tasks.vaks-pm_garage',
      '    networks: [vakspm]',
      // 1 seule instance suffit (elle pousse la liste de pairs à TOUS les nœuds).
      deployBlock({ replicas: 1, constraint: null, spread: false, startFirst: false }),
    ].join('\n'),
  );
}
// traefik
{
  const cmd = [
    '    command:',
    '      - --providers.file.filename=/etc/traefik/dynamic.yml',
    '      - --providers.file.watch=true',
    '      - --entrypoints.web.address=:80',
    '      - --entrypoints.websecure.address=:443',
    '      - --entrypoints.web.http.redirections.entrypoint.to=websecure',
    '      - --entrypoints.web.http.redirections.entrypoint.scheme=https',
    // Logs JSON sur stdout (docker service logs vaks-pm_traefik). Access log =
    // 1 ligne/requête (IP, host, path, status, durée). En-têtes droppés par
    // défaut (jamais d'Authorization/cookie journalisé), sauf UA + XFF.
    '      - --log.format=json',
    '      - --accesslog=true',
    '      - --accesslog.format=json',
    '      - --accesslog.fields.headers.defaultmode=drop',
    '      - --accesslog.fields.headers.names.User-Agent=keep',
    '      - --accesslog.fields.headers.names.X-Forwarded-For=keep',
    // ACME / Let's Encrypt : émission d'un vrai cert (challenge TLS-ALPN-01 sur
    // :443). Le defaultCertificate self-signed reste le fallback. domains[i].main
    // = domaines demandés d'avance (évite un appel ACME par Host inconnu).
    ...(acme ? [
      `      - --certificatesresolvers.le.acme.email=${acme.email}`,
      '      - --certificatesresolvers.le.acme.storage=/acme/acme.json',
      '      - --certificatesresolvers.le.acme.tlschallenge=true',
      ...(acmeStaging ? ['      - --certificatesresolvers.le.acme.caserver=https://acme-staging-v02.api.letsencrypt.org/directory'] : []),
      '      - --entrypoints.websecure.http.tls.certresolver=le',
      ...acmeDomains.map((d, i) => `      - --entrypoints.websecure.http.tls.domains[${i}].main=${d}`),
    ] : []),
  ].join('\n');
  const cfgs = [
    '    configs:',
    '      - source: traefik_dynamic_gen',
    '        target: /etc/traefik/dynamic.yml',
    '      - source: tls_cert_v1',
    '        target: /certs/wildcard.crt',
    '      - source: tls_key_v1',
    '        target: /certs/wildcard.key',
    '        mode: 0400',
  ].join('\n');
  const ports = ['    ports:', '      - target: 80\n        published: 80\n        mode: host', '      - target: 443\n        published: 443\n        mode: host'].join('\n');
  // Stockage ACME persistant (acme.json) : bind mount sur le nœud épinglé.
  const tvols = acme ? "    volumes:\n      - '/srv/vaks/acme:/acme'" : null;
  // ACME = acme.json single-writer store → in HA pin Traefik to ONE cp node
  // (else 2 replicas race on acme.json → double issuance / Let's Encrypt rate-limit).
  // In single mode there is only one node, so DON'T add a node.hostname constraint
  // (the placeholder name would never match the real uname -n → nothing schedules).
  const tdeploy = acme
    ? (ha
        ? ['    deploy:', '      replicas: 1', '      placement:', `        constraints: [node.hostname == ${traefikNode.name}]`].join('\n')
        : deployBlock({ replicas: 1, constraint: null, spread: false, startFirst: false }))
    : ha
      ? ['    deploy:', '      mode: global', '      placement:', `        constraints: [${cpConstraint}]`].join('\n')
      : deployBlock({ replicas: 1, constraint: null, spread: false, startFirst: false });
  services.push(['  traefik:', '    image: traefik:v3.7.20', cmd, cfgs, ...(tvols ? [tvols] : []), ports, '    networks: [vakspm, mcp-api]', tdeploy].join('\n'));
}
// postgres (single uniquement)
if (!ha) {
  services.push(
    [
      '  postgres:',
      '    image: postgres:17-alpine',
      '    environment:',
      '      POSTGRES_USER: vakspm',
      `      POSTGRES_DB: ${m.dbName}`,
      '    secrets:\n      - postgres_password',
      "    command: sh -c 'export POSTGRES_PASSWORD=$$(cat /run/secrets/postgres_password) && docker-entrypoint.sh postgres'",
      '    volumes: [pgdata:/var/lib/postgresql/data]',
      '    networks: [vakspm]',
      deployBlock({ replicas: 1, constraint: null, spread: false, startFirst: false }),
    ].join('\n'),
  );
}

// ----- assemble stack -----
const stackSecrets = [
  'jwt_access_secret',
  'jwt_refresh_secret',
  'database_url',
  'mfa_encryption_key',
  'smtp_password',
  'worker_api_token',
  // Mot de passe Redis (requirepass) — HEX (inséré dans REDIS_URL).
  'redis_password',
  // Clé privée mTLS du forward syslog (audit) — placeholder 'none' si inutilisée.
  'syslog_client_key',
  'sso_oidc_secret',
  'garage_rpc_secret',
  'garage_admin_token',
  's3_secret_key',
  ...(ha ? [] : ['postgres_password']),
];
const volumes = ['redisdata:', 'garagedata:', ...(ha ? [] : ['pgdata:'])];

const stack = `# GÉNÉRÉ par infra/cluster/generate.mjs — NE PAS éditer à la main.
# Manifeste: ${manifestPath}  ·  mode: ${m.mode}
version: "3.9"

networks:
  vakspm:
    driver: overlay
    attachable: true
    # DORA — chiffrement en transit du trafic inter-conteneurs (IPsec overlay) :
    # redis, garage (S3), HTTP/WS interne. Le réseau doit être recréé pour changer
    # ce flag (stack rm + deploy), cf. DORA_COMPLIANCE.md §D + infra/crypto/enable-overlay-ipsec.sh.
${encOverlay ? `    driver_opts:
      encrypted: "true"` : `    # overlay IPsec DÉSACTIVÉ (encryption.overlay=false) — activable day-2 via infra/crypto/enable-overlay-ipsec.sh`}
  # Réseau DÉDIÉ au serveur MCP (exposé à Internet) : seuls api + traefik y sont.
  # Une RCE dans mcp ne voit ni Redis (clés oauth:refresh:* = forge d'un PAT
  # admin), ni Garage, ni le worker. Non attachable.
  mcp-api:
    driver: overlay${encOverlay ? `
    driver_opts:
      encrypted: "true"` : ''}

volumes:
${volumes.map((v) => `  ${v}`).join('\n')}

secrets:
${stackSecrets.map((s) => `  ${s}:\n    external: true`).join('\n')}

configs:
  traefik_dynamic_gen:
    file: ./infra/traefik-dynamic.gen.yml
  garage_config_gen:
    file: ./infra/garage.gen.toml
${garageMulti ? '  garage_reconnect_gen:\n    file: ./infra/garage-reconnect.sh\n' : ''}  tls_cert_v1:
    file: ./infra/certs/wildcard.crt
  tls_key_v1:
    file: ./infra/certs/wildcard.key
${encPgVerify ? `  pg_ca_v1:\n    file: ./${encPgCaFile}\n` : ''}
services:
${services.join('\n\n')}
`;

// ----- traefik dynamic -----
const celluleRouters = dedicated
  .map(
    (t) => `    api-${t.slug}:
      rule: "Host(\`${t.domain}\`) && PathPrefix(\`/api\`)"
      entryPoints: [web, websecure]
      service: api-${t.slug}
      priority: 50
      middlewares: [security-headers]
      tls: {}`,
  )
  .join('\n');
const celluleServices = dedicated
  .map((t) => `    api-${t.slug}:\n      loadBalancer:\n        servers:\n          - url: "http://api-${t.slug}:3000"`)
  .join('\n');

const traefik = `# GÉNÉRÉ par infra/cluster/generate.mjs — NE PAS éditer à la main.
http:
  middlewares:
    security-headers:
      headers:
        stsSeconds: 31536000
        stsIncludeSubdomains: true
        frameDeny: true
        contentTypeNosniff: true
        referrerPolicy: "strict-origin-when-cross-origin"
        browserXssFilter: false
        permissionsPolicy: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self)"
        contentSecurityPolicy: >-
          default-src 'self'; script-src 'self';
          style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
          font-src 'self' https://fonts.gstatic.com data:;
          img-src 'self' data: blob: https:;
          connect-src 'self' ws: wss:;
          frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none';
    # Compression de réponse (gzip / brotli / zstd). Appliquée aux routers web
    # (bundle) et api (JSON volumineux). Pas sur ws (Socket.IO) ni mcp (streaming).
    compress:
      compress:
        minResponseBodyBytes: 1024

    # Refuse au bord toute route interne worker→API (/api/v1/internal). Plage
    # TEST-NET-1 (RFC 5737) qui ne matche aucun client réel => 403 systématique.
    deny-internal:
      ipAllowList:
        sourceRange:
          - "192.0.2.1/32"

    # Anti-DoS au bord sur /mcp (par IP source) : chaque POST /mcp coûte un
    # aller-retour API. Seuils larges (connecteurs cloud = pool d'IP partagé) ;
    # le budget fin reste le throttler par jeton de l'API.
    mcp-ratelimit:
      rateLimit:
        average: 600
        period: 1m
        burst: 300
    mcp-inflight:
      inFlightReq:
        amount: 200

  routers:
    # Garde-fou bord : bloque /api/v1/internal AVANT tout autre router (priorité
    # 200). Le trafic worker→api passe par le DNS overlay api:3000, pas Traefik.
    internal-deny:
      rule: "PathPrefix(\`/api/v1/internal\`)"
      entryPoints: [web, websecure]
      service: api
      priority: 200
      middlewares: [security-headers, deny-internal]
      tls: {}
    auth:
      rule: "PathPrefix(\`/api/v1/auth\`)"
      entryPoints: [web, websecure]
      service: controlplane
      priority: 100
      middlewares: [security-headers, compress]
      tls: {}
${celluleRouters ? celluleRouters + '\n' : ''}    # --- Serveur MCP (connecteur IA) ---
    # Priorité 150 EXPLICITE, ne pas la « simplifier » : la priorité par défaut
    # de Traefik est la longueur de règle, or PathPrefix(\`/api\`) et
    # PathPrefix(\`/mcp\`) font tous deux 18 caractères — l'ordre serait une
    # égalité non déterministe qu'une édition de l'une des chaînes changerait
    # silencieusement. 150 passe sous internal-deny (200) et au-dessus de api.
    # ⚠ Les routers de cellule ci-dessus sont à 50 : si un jour on ajoute des
    # cellules MCP par tenant, il leur faudra 160+ sinon leur /mcp serait
    # capturé par le MCP pooled.
    mcp:
      rule: "PathPrefix(\`/mcp\`)"
      entryPoints: [web, websecure]
      service: mcp
      priority: 150
      middlewares: [security-headers, mcp-ratelimit, mcp-inflight]
      tls: {}
    mcp-meta:
      rule: "PathPrefix(\`/.well-known/oauth-protected-resource\`)"
      entryPoints: [web, websecure]
      service: mcp
      priority: 150
      middlewares: [security-headers]
      tls: {}
    oauth-meta:
      rule: "PathPrefix(\`/.well-known/oauth-authorization-server\`)"
      entryPoints: [web, websecure]
      service: controlplane
      priority: 150
      middlewares: [security-headers]
      tls: {}
    api:
      rule: "PathPrefix(\`/api\`)"
      entryPoints: [web, websecure]
      service: api
      middlewares: [security-headers, compress]
      tls: {}
    ws:
      rule: "PathPrefix(\`/ws\`) || PathPrefix(\`/socket.io\`)"
      entryPoints: [web, websecure]
      service: api
      middlewares: [security-headers]
      tls: {}
    web:
      rule: "PathPrefix(\`/\`)"
      entryPoints: [web, websecure]
      service: web
      priority: 1
      middlewares: [security-headers, compress]
      tls: {}

  services:
    controlplane:
      loadBalancer:
        servers:
          - url: "http://controlplane:3000"
${celluleServices ? celluleServices + '\n' : ''}    api:
      loadBalancer:
        servers:
          - url: "http://api:3000"
    web:
      loadBalancer:
        servers:
          - url: "http://web:80"
    # Un seul server entry : le VIP Swarm équilibre entre les réplicas mcp.
    # D'où l'absence de loadBalancer.healthCheck — Traefik ne voit que le VIP,
    # jamais les réplicas, donc une sonde ici ne pourrait que marquer le service
    # entier up/down. La santé par réplica est gérée par le healthcheck Swarm.
    mcp:
      loadBalancer:
        servers:
          - url: "http://mcp:8080"

tls:
  stores:
    default:
${acme && acmeDomains.length ? `      defaultGeneratedCert:
        resolver: le
        domain:
          main: ${acmeDomains[0]}${acmeDomains.length > 1 ? '\n          sans:\n' + acmeDomains.slice(1).map((d) => '            - ' + d).join('\n') : ''}` : `      defaultCertificate:
        certFile: /certs/wildcard.crt
        keyFile: /certs/wildcard.key
  certificates:
    - certFile: /certs/wildcard.crt
      keyFile: /certs/wildcard.key`}
`;

// ----- labels.sh -----
const labelLines = ['#!/usr/bin/env bash', '# GÉNÉRÉ — applique les node labels Swarm (à lancer sur le manager).', 'set -euo pipefail'];
if (ha) {
  for (const h of m.hosts) {
    if (role(h, 'cp')) labelLines.push(`docker node update --label-add vaks.cp=true ${h.name}`);
    if (role(h, 'app')) labelLines.push(`docker node update --label-add vaks.app=true ${h.name}`);
  }
  if (garageMulti) for (const hn of garageHosts) labelLines.push(`docker node update --label-add vaks.garage=true ${hn}`);
  for (const t of dedicated) {
    if (Array.isArray(t.placement)) for (const hn of t.placement) labelLines.push(`docker node update --label-add vaks.tenant.${slugUnderscore(t.slug)}=true ${hn}`);
  }
} else {
  labelLines.push('# mode single : un seul nœud, aucun label de placement nécessaire.');
}
labelLines.push('echo "labels appliqués"');

// ----- secrets.md -----
const secretsMd = `# Secrets Swarm à créer (une fois, sur le manager)

> \`docker secret create\` est idempotent par nom : si déjà créé, ignorer.

\`\`\`bash
# Auth
openssl rand -base64 48 | docker secret create jwt_access_secret -
openssl rand -base64 48 | docker secret create jwt_refresh_secret -
openssl rand -base64 32 | docker secret create mfa_encryption_key -

# DB (DSN de la base de connexion ${m.dbName} via ${ha ? 'HAProxy :5000' : 'postgres:5432'})
printf 'postgresql://USER:PASS@${ha ? 'HOST:5000' : 'postgres:5432'}/${m.dbName}?schema=public' | docker secret create database_url -
${ha ? '' : "printf 'CHANGER_MOI' | docker secret create postgres_password -\n"}
# SMTP (mot de passe ; mode anonymous = valeur bidon acceptée)
printf 'SMTP_PASS' | docker secret create smtp_password -

# Interne — REQUIS par la stack même si la feature n'est pas utilisée
# (secrets external: le déploiement échoue s'il en manque un)
openssl rand -hex 32 | docker secret create worker_api_token -
openssl rand -hex 32 | docker secret create redis_password -
openssl rand -hex 16 | docker secret create sso_oidc_secret -
printf 'none' | docker secret create syslog_client_key -

# Garage (S3 on-premise)
openssl rand -hex 32 | docker secret create garage_rpc_secret -
openssl rand -hex 32 | docker secret create garage_admin_token -
printf 'S3_SECRET' | docker secret create s3_secret_key -
\`\`\`

Cellules dédiées (${dedicated.map((t) => t.slug).join(', ') || 'aucune'}) : **pas** de secret par tenant — l'api-<slug> tourne en mode pooled et dérive sa base \`${m.dbName}_<slug>\` depuis le Host.
`;

// ----- garage.gen.toml (replication_factor dérivé du nombre de nœuds) -----
const garageToml = `## GÉNÉRÉ par infra/cluster/generate.mjs — NE PAS éditer à la main.
## Garage v1 — ${garageMulti ? `cluster ${garageHosts.length} nœuds (HA)` : 'single-node'}.
metadata_dir = "/var/lib/garage/meta"
data_dir     = "/var/lib/garage/data"
db_engine    = "lmdb"

replication_factor = ${garageReplication}

rpc_bind_addr   = "[::]:3901"
${garageMulti
    ? '# Multi-nœud : pas de rpc_public_addr statique (résoudrait vers UNE seule\n# task via la VIP). Les nœuds se connectent au bootstrap via `garage node\n# connect <id>@<ip-overlay>:3901` — voir garage-cluster.md.'
    : 'rpc_public_addr = "garage:3901"'}
rpc_secret_file = "/run/secrets/garage_rpc_secret"

[s3_api]
s3_region     = "${s3.region}"
api_bind_addr = "[::]:3900"
root_domain   = ".s3.garage.local"

[admin]
api_bind_addr      = "[::]:3903"
admin_token_file   = "/run/secrets/garage_admin_token"
metrics_token_file = "/run/secrets/garage_admin_token"
`;

// ----- garage-cluster.md (runbook bootstrap, mode multi-nœud uniquement) -----
const garageClusterMd = `# Bootstrap du cluster Garage (HA, ${garageHosts.length} nœuds)

> Étape **unique** après le premier \`stack deploy\`. Garage génère un node_id
> par nœud au démarrage (dans \`metadata_dir\`) → le layout ne peut PAS être
> statique, il faut le faire une fois ici.
>
> ℹ️ **Peering automatique** : le service \`garage-reconnect\` (déployé avec la
> stack) reconnecte en continu les nœuds via l'admin API (résolution DNS Swarm
> \`tasks.<stack>_garage\`). Il rend le cluster **auto-guérissant** après un
> redémarrage simultané (reboot, \`stack deploy\`) — sans lui, la config n'a ni
> \`rpc_public_addr\` statique ni \`bootstrap_peers\` (IP overlay dynamiques) et
> chaque nœud repartirait isolé (split-brain → perte du quorum S3). Le \`g node
> connect\` manuel ci-dessous n'est donc utile QUE pour le tout premier layout,
> ou si \`garage-reconnect\` est arrêté. Logs : \`docker service logs <stack>_garage-reconnect\`.
>
> ⚠️ Non validé contre un cluster live : adapter zones/capacités à ton infra.

Nœuds garage : ${garageHosts.join(', ')}  ·  replication_factor = ${garageReplication}

\`\`\`bash
# Sur un nœud garage (récupérer le container id)
CID=$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1)
alias g="docker exec $CID /garage"

# 1. Lister les nœuds vus + leurs IDs (chaque task s'annonce sur l'overlay)
g status                       # note les <node_id> (et connecter les manquants:
                               #   g node connect <node_id>@<ip-overlay>:3901)

# 2. Assigner une zone + capacité à CHAQUE node_id (1 zone par host pour répartir)
g layout assign -z dc1 -c 100G <node_id_host_a>
g layout assign -z dc2 -c 100G <node_id_host_b>
g layout assign -z dc3 -c 100G <node_id_host_c>

# 3. Appliquer
g layout apply --version 1

# 4. Bucket + clé S3 (réutiliser la clé existante si déjà créée)
g bucket create vakspm
g key create vakspm-app          # → note l'Access Key + Secret Key
g bucket allow --read --write vakspm --key vakspm-app
# Le Secret Key va dans le secret Swarm s3_secret_key ; l'Access Key dans
# S3_ACCESS_KEY de la stack (api/worker).
\`\`\`

Perte d'un nœud : avec replication_factor = ${garageReplication}, les objets restent servis par les autres nœuds. Remplacement → \`g layout assign\` du nouveau node_id + \`apply\`.
`;

// ----- per-host scripts + orchestrateur -----
const etcdMembers = hostsWith('etcd');
const dbHosts = hostsWith('db');
// TLS interne par défaut → etcd https d'emblée (cf. bootstrap 10-etcd.sh / 12-certs.sh).
const etcdScheme = encInternalTls ? 'https' : 'http';
const etcdInitial = etcdMembers.map((h) => `${h.name}=${etcdScheme}://${h.ip}:2380`).join(',');

function hostScript(h) {
  const L = ['#!/usr/bin/env bash', `# GÉNÉRÉ — bootstrap du host ${h.name} (rôles: ${(h.roles || []).join(',')}).`, '# À lancer EN LOCAL sur cette machine (sudo). Pré-requis: bootstrap/ présent.', 'set -euo pipefail', 'HERE="$(cd "$(dirname "$0")" && pwd)"', 'cd "$HERE/bootstrap"', ''];
  if (m.mode === 'single') {
    L.push(
      '# single-node : pas de tier DB natif (postgres est conteneurisé dans la stack),',
      '# mais Docker Engine est requis pour faire tourner le Swarm single-node.',
      '# 00-common.sh installe Docker (idempotent), copié dans out/bootstrap/ par le générateur.',
      'bash 00-common.sh',
      'echo "[single] Docker installed. Next: bash out/deploy-ssh.sh from the control workstation (or secrets + stack deploy by hand, see the doc)."',
    );
    return L.join('\n');
  }
  if (role(h, 'db')) {
    const standbyEnv = !isPrimaryZone && standbyPrimaryHost ? `STANDBY_PRIMARY_HOST=${standbyPrimaryHost} ` : '';
    if (!isPrimaryZone) L.push(`# Zone STANDBY (${selectedZone}) : Patroni réplique en async depuis ${standbyPrimaryHost}:5000 (primary).`);
    L.push('bash 00-common.sh');
    // TLS interne (DORA) : pose le cert maître partagé AVANT etcd (qui démarre
    // https). L'orchestrateur a distribué bootstrap/certs/server.{crt,key}.
    L.push('bash 12-certs.sh');
    if (role(h, 'etcd')) L.push(`NODE_NAME=${h.name} NODE_IP=${h.ip} ETCD_INITIAL_CLUSTER="${etcdInitial}" ETCD_INTERNAL_TLS=${encInternalTls ? '1' : '0'} bash 10-etcd.sh`);
    // Chiffrement at-rest des DONNÉES (DORA) : Tang (clé réseau) + conteneurs
    // LUKS Clevis-bound aux PAIRS, montés AVANT patroni (pgdata) / docker (garage).
    // N'encrypte pas le disque hôte ni les autres charges. cf. 15/18-*.sh.
    if (encDiskLuks) {
      const peerTangIps = dbHosts.filter((d) => d.ip !== h.ip).map((d) => d.ip).join(',');
      L.push('bash 15-tang.sh');
      L.push(`PEER_TANG_IPS="${peerTangIps}" SETUP_PG=1 SETUP_GARAGE=${garageHosts.includes(h.name) ? '1' : '0'} bash 18-luks-data.sh`);
    } else {
      L.push('# Chiffrement disque (LUKS/Tang) DÉSACTIVÉ dans le manifeste (encryption.diskLuks=false).');
      L.push('# Les volumes pgdata/garage ne sont PAS chiffrés au repos par cet installeur.');
    }
    L.push(
      `NODE_NAME=${h.name} NODE_IP=${h.ip} ETCD_ENDPOINTS="${etcdMembers.map((e) => `${e.ip}:2379`).join(',')}" PG_INTERNAL_TLS=${encInternalTls ? '1' : '0'} ${standbyEnv}\\`,
      '  REPL_USER="${REPL_USER:?}" REPL_PASSWORD="${REPL_PASSWORD:?}" SUPERUSER_PASSWORD="${SUPERUSER_PASSWORD:?}" bash 20-patroni.sh',
    );
    L.push(`DB_SERVERS="${dbHosts.map((d) => `${d.name}:${d.ip}`).join(',')}" bash 30-haproxy.sh`);
  } else {
    L.push(`# ${h.name} ne porte pas le rôle "db" — rien à bootstrapper côté base.`);
  }
  return L.join('\n');
}

const managers = m.hosts.filter((h) => role(h, 'manager'));
const firstManager = managers[0] || m.hosts[0];
const leaderDb = (hostsWith('db')[0] || m.hosts[0]);
const workerManagers = managers.slice(1);
const workers = m.hosts.filter((h) => !role(h, 'manager'));
// Données host interpolées pour le script bash (name|ip|isDb|isManager).
const hostRows = m.hosts.map((h) => `${h.name}|${h.ip}|${role(h, 'db') ? 1 : 0}|${role(h, 'manager') ? 1 : 0}`).join('\n');
const provisionLines = m.tenants
  .map((t) => `provision_tenant ${t.slug} "${t.adminEmail || ''}"${t.seed ? ` ${t.seed}` : ''}`)
  .join('\n');

// Étapes conditionnelles primary/standby — consts au MÊME niveau que deployOrch
// (échappement bash d'origine, pas de double-niveau de template literal).
const bootstrapStep = isPrimaryZone
  ? `echo "=== bootstrap role + database — Patroni elects SOME leader; we try on each db node (replicas skip themselves via pg_is_in_recovery) ==="
while IFS='|' read -r bname bip bisdb bismgr; do
  [ "\$bisdb" = "1" ] || continue
  SUDO "\$bip" "cd \$REMOTE/bootstrap && POSTGRES_USER='\${POSTGRES_USER:?}' POSTGRES_PASSWORD='\${POSTGRES_PASSWORD:?}' POSTGRES_DB='\${POSTGRES_DB:?}' bash 25-bootstrap-db.sh"
done <<< "\$HOSTS_DATA"`
  : `echo "=== STANDBY zone (${selectedZone}): no bootstrap-db — Patroni clones the primary (${standbyPrimaryHost}) asynchronously ==="`;

const provisionStep = isPrimaryZone
  ? `echo "=== 7) Provision tenants ==="
provision_tenant(){
  # \$1 = slug, \$2 = admin email (optional, quoted so it may be empty), \$3 = seed (optional).
  local EMAIL="\${2:-}" SEED="\${3:-}" EMAIL_ARG="" SEED_ARG="";
  [ -n "\$EMAIL" ] && EMAIL_ARG="\$EMAIL";
  [ -n "\$SEED" ] && SEED_ARG="--seed \$SEED";
  echo "  -> tenant \$1 \${EMAIL:+<\$EMAIL>}\${SEED:+ (seed: \$SEED)} (runs provision-tenant.js in an api container)";
  SUDO "\$MANAGER_IP" "CID=\\\$(docker ps -q -f name=vaks-pm_api | head -1); [ -n \\\"\\\$CID\\\" ] && docker exec \\\$CID sh -c 'export DATABASE_URL=\\\$(cat /run/secrets/database_url) && cd /app/api && node prisma/provision-tenant.js \$1 \$EMAIL_ARG \$SEED_ARG' || echo 'api not ready yet — re-run'";
}
${provisionLines || 'echo "  (no tenant declared)"'}`
  : `echo "=== 6) STANDBY zone: no provisioning — tenants arrive by replication from the primary ==="`;

const singleHost = m.hosts[0];
const deployOrch = m.mode === 'single'
  ? `#!/usr/bin/env bash
# GÉNÉRÉ — orchestrateur SSH (mode single, ${singleHost.name} @ ${singleHost.ip}). Piloté depuis ta machine.
# Pré-requis: .env.local avec VM_USER + SSH_KEY (et VM_PASS si le sudo demande un mot de passe).
# POSTGRES_PASSWORD / JWT_ACCESS_SECRET / JWT_REFRESH_SECRET / SMTP_PASSWORD sont
# OPTIONNELS : générés si absents (le mot de passe Postgres est persisté dans
# .pg-creds, gitignoré — le garder : psql direct, sauvegardes, restauration).
# Le repo (infra/, packages, api, web, worker) doit être présent.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
mkdir -p "$HERE/logs"
VAKS_DEPLOY_LOG="$HERE/logs/deploy-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$VAKS_DEPLOY_LOG") 2>&1
echo "# deployment log → $VAKS_DEPLOY_LOG"
set -a; . "$ROOT/.env.local"; set +a
: "\${VM_USER:?}"; : "\${SSH_KEY:?}"; : "\${VM_PASS:=}"
case "\$SSH_KEY" in /*) ;; *) SSH_KEY="\$ROOT/\$SSH_KEY";; esac  # relative key = from repo root, so the script runs from any CWD
SSHOPT="-o StrictHostKeyChecking=accept-new -i \$SSH_KEY"
SSH(){ ssh -n $SSHOPT "\${VM_USER}@\$1" "\$2"; }
SCP(){ scp $SSHOPT -r "\$2" "\${VM_USER}@\$1:\$3"; }
SUDO(){ local b; b="$(printf '%s' "\$2" | base64 | tr -d '\\n')"; ssh -n $SSHOPT "\${VM_USER}@\$1" "echo '\${VM_PASS}' | sudo -S -p '' bash -c \\"echo \$b | base64 -d | bash\\""; }

REMOTE="/home/\${VM_USER}/vakspm-cluster"
NODE_IP="${singleHost.ip}"
MANAGER_IP="\$NODE_IP"   # alias : les étapes partagées (provisioning) parlent au même nœud

echo "=== 1) Docker Engine on ${singleHost.name} (\$NODE_IP) ==="
SSH "\$NODE_IP" "mkdir -p \$REMOTE"
SCP "\$NODE_IP" "\$ROOT/infra/bootstrap" "\$REMOTE/"
SCP "\$NODE_IP" "\$HERE/host-${singleHost.name}.sh" "\$REMOTE/host-${singleHost.name}.sh"
SUDO "\$NODE_IP" "cd \$REMOTE && bash host-${singleHost.name}.sh"

echo "=== 2) Swarm single-node ==="
SUDO "\$NODE_IP" "docker swarm init --advertise-addr \$NODE_IP 2>/dev/null || true"

echo "=== 3) Secrets (generated; Postgres + S3 persisted on the control machine) ==="
mk_secret(){ SUDO "\$NODE_IP" "docker secret inspect \$1 >/dev/null 2>&1 || printf '%s' '\$2' | docker secret create \$1 -"; }
# Postgres conteneurisé : mot de passe choisi 1× puis persisté (idempotent au re-run ;
# .pg-creds est gitignoré). La MÊME valeur doit vivre dans postgres_password ET database_url.
if [ -f "\$ROOT/.pg-creds" ]; then . "\$ROOT/.pg-creds"; else PGPASS="\${POSTGRES_PASSWORD:-\$(openssl rand -hex 24)}"; printf 'PGPASS=%s\\n' "\$PGPASS" > "\$ROOT/.pg-creds"; chmod 600 "\$ROOT/.pg-creds"; fi
# Paire S3 au format Garage (access GK+24hex, secret 64hex), persistée localement
# (idempotente au re-run ; .s3-creds est gitignoré).
if [ -f "\$ROOT/.s3-creds" ]; then . "\$ROOT/.s3-creds"; else S3_ACCESS="GK\$(openssl rand -hex 12)"; S3_SECRET="\$(openssl rand -hex 32)"; printf 'S3_ACCESS=%s\\nS3_SECRET=%s\\n' "\$S3_ACCESS" "\$S3_SECRET" > "\$ROOT/.s3-creds"; chmod 600 "\$ROOT/.s3-creds"; fi
mk_secret jwt_access_secret "\${JWT_ACCESS_SECRET:-\$(openssl rand -base64 48)}"
mk_secret jwt_refresh_secret "\${JWT_REFRESH_SECRET:-\$(openssl rand -base64 48)}"
mk_secret postgres_password "\$PGPASS"
mk_secret database_url "postgresql://vakspm:\$PGPASS@postgres:5432/${m.dbName}?schema=public"
mk_secret mfa_encryption_key "\$(openssl rand -base64 32)"
mk_secret worker_api_token "\$(openssl rand -hex 32)"
mk_secret redis_password "\$(openssl rand -hex 32)"
# Secret SSO OIDC global (fallback ; les secrets clients per-tenant vivent chiffrés en DB).
# Doit exister même vide, sinon le stack deploy échoue (service api/controlplane le monte).
mk_secret sso_oidc_secret "\$(openssl rand -hex 16)"
mk_secret smtp_password "\${SMTP_PASSWORD:-changeme-smtp}"
# mTLS syslog (audit) : placeholder — remplacer par la vraie clé PEM pour activer.
mk_secret syslog_client_key "none"
mk_secret garage_rpc_secret "\$(openssl rand -hex 32)"
mk_secret garage_admin_token "\$(openssl rand -hex 32)"
mk_secret s3_secret_key "\$S3_SECRET"
echo "  S3 keys (stack + Garage) → .s3-creds (keep it)"
echo "  Postgres password → .pg-creds (keep it: psql, backups, restore)"

if ${imageSource === 'build' ? 'true' : 'false'}; then
echo "=== 4) Images: build on the node ==="
SSH "\$NODE_IP" "mkdir -p \$REMOTE/src"
for d in package.json package-lock.json tsconfig.base.json packages api web worker mcp; do
  [ -e "\$ROOT/\$d" ] && SCP "\$NODE_IP" "\$ROOT/\$d" "\$REMOTE/src/" || true
done
SUDO "\$NODE_IP" "cd \$REMOTE/src && for s in api web worker mcp; do docker build -t vaks-pm/\\\$s:latest -f \\\$s/Dockerfile . ; done"
else
echo "=== 4) Images : pull ${imagePrefix}-{api,web,worker}:${imageTag} at deploy time (docker stack deploy) ==="
echo "  (private/mirror registry: run 'docker login' + deploy with --with-registry-auth)"
fi

echo "=== 5) Stack deploy ==="
${encPgVerify ? `[ -f "$ROOT/${encPgCaFile}" ] || { echo "ERREUR: encryption.pgVerify=true mais CA Postgres absente: ${encPgCaFile} (placer le PEM avant le déploiement)"; exit 1; }\n` : ''}# Certs TLS : self-signed si absent (sinon le SCP échoue et Traefik n'a pas de cert)
[ -f "\$ROOT/infra/certs/wildcard.crt" ] || { mkdir -p "\$ROOT/infra/certs"; openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=*.${m.baseDomain || 'local'}" -keyout "\$ROOT/infra/certs/wildcard.key" -out "\$ROOT/infra/certs/wildcard.crt"; }
# Injecter l'access key S3 (générée à l'étape 3) dans le stack
sed -i -E "s|S3_ACCESS_KEY:.*|S3_ACCESS_KEY: \$S3_ACCESS|g" "\$HERE/docker-stack.gen.yml"
SSH "\$NODE_IP" "mkdir -p \$REMOTE/infra && rm -rf \$REMOTE/infra/certs"
SCP "\$NODE_IP" "\$HERE/docker-stack.gen.yml" "\$REMOTE/docker-stack.gen.yml"
SCP "\$NODE_IP" "\$HERE/traefik-dynamic.gen.yml" "\$REMOTE/infra/traefik-dynamic.gen.yml"
SCP "\$NODE_IP" "\$HERE/garage.gen.toml" "\$REMOTE/infra/garage.gen.toml"
SCP "\$NODE_IP" "\$ROOT/infra/certs" "\$REMOTE/infra/certs"
# Garage bind-monte /srv/vaks/garage ; en single il n'y a pas de LUKS pour le
# créer → le garantir sinon Garage refuse de démarrer (bind source manquante).
SUDO "\$NODE_IP" "mkdir -p /srv/vaks/garage"
${acme ? 'SUDO "\\$NODE_IP" "mkdir -p /srv/vaks/acme"\n' : ''}SUDO "\$NODE_IP" "cd \$REMOTE && docker stack deploy -c docker-stack.gen.yml vaks-pm"

echo "=== 6) Init Garage (single node) ==="
SUDO "\$NODE_IP" "for i in \\\$(seq 1 40); do docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | grep -q . && break; sleep 5; done"
GG="C=\\\$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec \\\$C /garage"
GID="\$(SUDO "\$NODE_IP" "C=\\\$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec \\\$C /garage node id 2>/dev/null | grep -m1 -oE '^[0-9a-f]{64}'")"
[ -n "\$GID" ] || { echo "ERREUR: node id Garage introuvable (service pas prêt ? relancer ce script)"; exit 1; }
SUDO "\$NODE_IP" "\$GG layout assign -z dc1 -c 100G \$GID" || true
SUDO "\$NODE_IP" "\$GG layout apply --version 1" || true
SUDO "\$NODE_IP" "\$GG key import --yes -n vakspm-app \$S3_ACCESS \$S3_SECRET" || true
SUDO "\$NODE_IP" "\$GG key allow --create-bucket \$S3_ACCESS" || true
SUDO "\$NODE_IP" "docker service update --force vaks-pm_api" || true
echo "  Garage initialized; the API recreates its buckets on restart."

# Postgres conteneurisé démarre AVEC la stack : l'api peut redémarrer quelques fois
# le temps que la base soit prête (prisma db push au boot). On attend sa présence.
SUDO "\$NODE_IP" "for i in \\\$(seq 1 40); do docker ps -q -f name=vaks-pm_api | grep -q . && break; sleep 5; done"

${provisionStep}
${m.deploymentMode === 'dedicated' && !m.tenants.length ? `echo "  deploymentMode=dedicated with no tenant: bootstrap the first organization via infra/org-bootstrap.json + prisma/bootstrap-org.js (see the deploy-swarm doc, single-host section)."\n` : ''}
echo ""
echo "======================================================================"
echo "  SAVE THESE CREDENTIALS"
echo "======================================================================"
echo "  PostgreSQL user : vakspm"
echo "  (secret values are NOT printed: this output is also written to the deploy log)"
echo ""
echo "  Persisted (git-ignored, mode 600) on THIS control machine:"
echo "    \$ROOT/.pg-creds   — Postgres password (needed for psql, backups, restore)"
echo "    \$ROOT/.s3-creds   — S3 keys"
echo "  -> Back up both files somewhere safe, off this machine."
echo "  -> The org admin password was printed above under 'Provision' (if a tenant"
echo "     was created) — note it now; a change is forced at first login."
echo "  -> JWT / MFA / token secrets live inside Swarm (encrypted); nothing to save."
echo "======================================================================"
echo ""
echo "=== Done. Check: docker stack ps vaks-pm (on ${singleHost.name}) ==="
echo "# full log of this deployment → $VAKS_DEPLOY_LOG"
`
  : `#!/usr/bin/env bash
# GÉNÉRÉ — orchestrateur SSH (mode ha, ${m.hosts.length} hosts). Piloté depuis ta machine.
# Pré-requis: .env.local avec SSH_KEY, VM_PASS, PATRONI_REPLICATION_PASSWORD,
#   PATRONI_SUPERUSER_PASSWORD, POSTGRES_USER/PASSWORD/DB, JWT_ACCESS/REFRESH_SECRET.
# Le repo (infra/, packages, api, web, worker, docker-stack.gen.yml) doit être présent.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# Journalisation automatique : toute la sortie (stdout+stderr) est tee'd vers un
# fichier horodaté dans out/logs/ EN PLUS du terminal. Pas de secret imprimé (les
# valeurs sensibles transitent via SUDO base64, jamais echo).
mkdir -p "$HERE/logs"
VAKS_DEPLOY_LOG="$HERE/logs/deploy-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$VAKS_DEPLOY_LOG") 2>&1
echo "# deployment log → $VAKS_DEPLOY_LOG"
set -a; . "$ROOT/.env.local"; set +a
: "\${SSH_KEY:?}"; : "\${VM_PASS:=}"
case "\$SSH_KEY" in /*) ;; *) SSH_KEY="\$ROOT/\$SSH_KEY";; esac  # relative key = from repo root, so the script runs from any CWD
SSHOPT="-o StrictHostKeyChecking=accept-new -i \$SSH_KEY"
# -n : stdin depuis /dev/null. SANS ça, un ssh dans une boucle while-read sur
# un here-string consomme le here-string et la boucle ne traite que le 1er
# host (bug classique). Le mot de passe sudo passe par un pipe DISTANT
# (echo|sudo -S), donc -n ne le gêne pas.
SSH(){ ssh -n $SSHOPT "\${VM_USER}@\$1" "\$2"; }
SCP(){ scp $SSHOPT -r "\$2" "\${VM_USER}@\$1:\$3"; }
SUDO(){ local b; b="$(printf '%s' "\$2" | base64 | tr -d '\\n')"; ssh -n $SSHOPT "\${VM_USER}@\$1" "echo '\${VM_PASS}' | sudo -S -p '' bash -c \\"echo \$b | base64 -d | bash\\""; }

REMOTE="/home/\${VM_USER}/vakspm-cluster"
MANAGER_IP="${firstManager.ip}"
LEADER_IP="${leaderDb.ip}"

# Données: name|ip|isDb|isManager
HOSTS_DATA="${hostRows}"

echo "=== 0) Internal TLS (DORA): SHARED self-signed cert (generated once, distributed) ==="
# Le cert/clé doivent être identiques sur tous les nœuds (mTLS pair etcd auto-ancré).
# Généré sur le leader db (openssl natif Debian), réutilisé s'il existe déjà
# (idempotent), distribué dans bootstrap/certs/ de chaque host (12-certs.sh l'installe).
CERT_TMP="\$(mktemp -d)"
if SUDO "\$LEADER_IP" "test -f /etc/vaks/server.crt && test -f /etc/vaks/server.key"; then
  echo "  cert already present on the leader (\$LEADER_IP) — reusing"
  SUDO "\$LEADER_IP" "cat /etc/vaks/server.crt" > "\$CERT_TMP/server.crt"
  SUDO "\$LEADER_IP" "cat /etc/vaks/server.key" > "\$CERT_TMP/server.key"
else
  SAN="IP:127.0.0.1,DNS:localhost"
  while IFS='|' read -r cn cip cisdb cismgr; do [ "\$cisdb" = "1" ] && SAN="IP:\$cip,\$SAN"; done <<< "\$HOSTS_DATA"
  echo "  generating on the leader \$LEADER_IP (SAN=\$SAN)"
  SUDO "\$LEADER_IP" "openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout /tmp/vaks-srv.key -out /tmp/vaks-srv.crt -subj '/CN=vaks-internal' -addext 'subjectAltName=\$SAN' -addext 'keyUsage=critical,digitalSignature,keyEncipherment' -addext 'extendedKeyUsage=serverAuth,clientAuth'"
  SUDO "\$LEADER_IP" "cat /tmp/vaks-srv.crt" > "\$CERT_TMP/server.crt"
  SUDO "\$LEADER_IP" "cat /tmp/vaks-srv.key" > "\$CERT_TMP/server.key"
  SUDO "\$LEADER_IP" "rm -f /tmp/vaks-srv.crt /tmp/vaks-srv.key"
fi
[ -s "\$CERT_TMP/server.crt" ] && [ -s "\$CERT_TMP/server.key" ] || { echo "FATAL: cert interne génération/pull échoué" >&2; exit 1; }
chmod 600 "\$CERT_TMP/server.key"

echo "=== 1) Database tier (etcd+patroni+haproxy) on the 'db' hosts ==="
# Pass A — distribution sur tous les db-hosts + (si LUKS) pré-passe Tang.
# Le bind LUKS (18-luks) pinne les serveurs Tang des PAIRS : ils doivent TOUS être
# up AVANT la moindre liaison, sinon le 1er hôte échoue (pairs pas encore
# provisionnés car les hôtes sont bootstrappés en série). Tang est indépendant
# (certs/etcd non requis) donc on peut le monter en amont, puis host-\$name.sh le
# re-lance idempotemment.
while IFS='|' read -r name ip isdb ismgr; do
  [ "\$isdb" = "1" ] || continue
  echo "--- distribute \$name (\$ip) ---"
  SSH "\$ip" "mkdir -p \$REMOTE"
  SCP "\$ip" "\$ROOT/infra/bootstrap" "\$REMOTE/"
  SCP "\$ip" "\$ROOT/infra/patroni.yml" "\$REMOTE/bootstrap/patroni.yml"
  SCP "\$ip" "\$ROOT/infra/haproxy.cfg" "\$REMOTE/bootstrap/haproxy.cfg"
  SSH "\$ip" "mkdir -p \$REMOTE/bootstrap/certs"
  SCP "\$ip" "\$CERT_TMP/server.crt" "\$REMOTE/bootstrap/certs/server.crt"
  SCP "\$ip" "\$CERT_TMP/server.key" "\$REMOTE/bootstrap/certs/server.key"
  SCP "\$ip" "\$HERE/host-\$name.sh" "\$REMOTE/host-\$name.sh"
${encDiskLuks ? '  SUDO "$ip" "cd $REMOTE/bootstrap && bash 15-tang.sh"  # Tang up AVANT tout bind LUKS des pairs\n' : ''}done <<< "\$HOSTS_DATA"
# Pass B — bootstrap complet : 15-tang idempotent, 18-luks trouve tous les Tang pairs up.
while IFS='|' read -r name ip isdb ismgr; do
  [ "\$isdb" = "1" ] || continue
  echo "--- bootstrap \$name (\$ip) ---"
  SUDO "\$ip" "cd \$REMOTE && REPL_USER='\${PATRONI_REPLICATION_USER:-replicator}' REPL_PASSWORD='\${PATRONI_REPLICATION_PASSWORD:?}' SUPERUSER_PASSWORD='\${PATRONI_SUPERUSER_PASSWORD:?}' bash host-\$name.sh"
done <<< "\$HOSTS_DATA"
rm -rf "\$CERT_TMP"

${bootstrapStep}

echo "=== 2) Swarm: init manager + join ==="
SUDO "\$MANAGER_IP" "docker swarm init --advertise-addr \$MANAGER_IP 2>/dev/null || true"
TOKEN_W="\$(SUDO "\$MANAGER_IP" "docker swarm join-token -q worker" | tr -d '\\r\\n')"
TOKEN_M="\$(SUDO "\$MANAGER_IP" "docker swarm join-token -q manager" | tr -d '\\r\\n')"
while IFS='|' read -r name ip isdb ismgr; do
  [ "\$ip" = "\$MANAGER_IP" ] && continue
  if [ "\$ismgr" = "1" ]; then SUDO "\$ip" "docker swarm join --token \$TOKEN_M \$MANAGER_IP:2377 2>/dev/null || true";
  else SUDO "\$ip" "docker swarm join --token \$TOKEN_W \$MANAGER_IP:2377 2>/dev/null || true"; fi
done <<< "\$HOSTS_DATA"

echo "=== node labels ==="
SCP "\$MANAGER_IP" "\$HERE/labels.sh" "\$REMOTE/labels.sh"
SUDO "\$MANAGER_IP" "cd \$REMOTE && bash labels.sh"

echo "=== 3) Secrets (all: core from .env.local + generated) ==="
mk_secret(){ SUDO "\$MANAGER_IP" "docker secret inspect \$1 >/dev/null 2>&1 || printf '%s' '\$2' | docker secret create \$1 -"; }
# Paire S3 au format Garage (access GK+24hex, secret 64hex), persistée localement
# (idempotente au re-run ; .s3-creds est gitignoré).
if [ -f "\$ROOT/.s3-creds" ]; then . "\$ROOT/.s3-creds"; else S3_ACCESS="GK\$(openssl rand -hex 12)"; S3_SECRET="\$(openssl rand -hex 32)"; printf 'S3_ACCESS=%s\\nS3_SECRET=%s\\n' "\$S3_ACCESS" "\$S3_SECRET" > "\$ROOT/.s3-creds"; chmod 600 "\$ROOT/.s3-creds"; fi
mk_secret jwt_access_secret "\${JWT_ACCESS_SECRET:?}"
mk_secret jwt_refresh_secret "\${JWT_REFRESH_SECRET:?}"
mk_secret database_url "postgresql://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@\${MANAGER_IP}:5000/\${POSTGRES_DB}?schema=public"
mk_secret mfa_encryption_key "\$(openssl rand -base64 32)"
mk_secret worker_api_token "\$(openssl rand -hex 32)"
mk_secret redis_password "\$(openssl rand -hex 32)"
# Secret SSO OIDC global (fallback ; les secrets clients per-tenant vivent chiffrés en DB).
# Doit exister même vide, sinon le stack deploy échoue (service api/controlplane le monte).
mk_secret sso_oidc_secret "\$(openssl rand -hex 16)"
mk_secret smtp_password "\${SMTP_PASSWORD:-changeme-smtp}"
# mTLS syslog (audit) : placeholder — remplacer par la vraie clé PEM pour activer.
mk_secret syslog_client_key "none"
mk_secret garage_rpc_secret "\$(openssl rand -hex 32)"
mk_secret garage_admin_token "\$(openssl rand -hex 32)"
mk_secret s3_secret_key "\$S3_SECRET"
echo "  S3 keys (stack + Garage) → .s3-creds (keep it)"

if ${imageSource === 'build' ? 'true' : 'false'}; then
echo "=== 4) Images: build on the manager + distribute to the other nodes ==="
SSH "\$MANAGER_IP" "mkdir -p \$REMOTE/src"
for d in package.json package-lock.json tsconfig.base.json packages api web worker mcp; do
  [ -e "\$ROOT/\$d" ] && SCP "\$MANAGER_IP" "\$ROOT/\$d" "\$REMOTE/src/" || true
done
SUDO "\$MANAGER_IP" "cd \$REMOTE/src && for s in api web worker mcp; do docker build -t vaks-pm/\\\$s:latest -f \\\$s/Dockerfile . ; done"
SUDO "\$MANAGER_IP" "docker save vaks-pm/api:latest vaks-pm/web:latest vaks-pm/worker:latest vaks-pm/mcp:latest -o /tmp/vakspm-imgs.tar && chown \${VM_USER}:\${VM_USER} /tmp/vakspm-imgs.tar"
TARTMP="\$(mktemp)"; scp \$SSHOPT "\${VM_USER}@\$MANAGER_IP:/tmp/vakspm-imgs.tar" "\$TARTMP"
while IFS='|' read -r name ip isdb ismgr; do
  [ "\$ip" = "\$MANAGER_IP" ] && continue
  SCP "\$ip" "\$TARTMP" "/tmp/vakspm-imgs.tar"
  SUDO "\$ip" "docker load -i /tmp/vakspm-imgs.tar"
done <<< "\$HOSTS_DATA"
rm -f "\$TARTMP"
else
echo "=== 4) Images : pull ${imagePrefix}-{api,web,worker}:${imageTag} at deploy time (each node pulls from the registry) ==="
echo "  (private/mirror registry: 'docker login' on each node + deploy with --with-registry-auth)"
fi

echo "=== 5) Stack deploy ==="
${encPgVerify ? `[ -f "$ROOT/${encPgCaFile}" ] || { echo "ERREUR: encryption.pgVerify=true mais CA Postgres absente: ${encPgCaFile} (placer le PEM avant le déploiement)"; exit 1; }\n` : ''}# Certs TLS : self-signed si absent (sinon le SCP échoue et Traefik n'a pas de cert)
[ -f "\$ROOT/infra/certs/wildcard.crt" ] || { mkdir -p "\$ROOT/infra/certs"; openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=*.${m.baseDomain || 'local'}" -keyout "\$ROOT/infra/certs/wildcard.key" -out "\$ROOT/infra/certs/wildcard.crt"; }
# Injecter l'access key S3 (générée à l'étape 3) dans le stack
sed -i -E "s|S3_ACCESS_KEY:.*|S3_ACCESS_KEY: \$S3_ACCESS|g" "\$HERE/docker-stack.gen.yml"
SSH "\$MANAGER_IP" "mkdir -p \$REMOTE/infra && rm -rf \$REMOTE/infra/certs"
SCP "\$MANAGER_IP" "\$HERE/docker-stack.gen.yml" "\$REMOTE/docker-stack.gen.yml"
SCP "\$MANAGER_IP" "\$HERE/traefik-dynamic.gen.yml" "\$REMOTE/infra/traefik-dynamic.gen.yml"
SCP "\$MANAGER_IP" "\$HERE/garage.gen.toml" "\$REMOTE/infra/garage.gen.toml"
${garageMulti ? 'SCP "$MANAGER_IP" "$ROOT/infra/garage-reconnect.sh" "$REMOTE/infra/garage-reconnect.sh"\n' : ''}SCP "\$MANAGER_IP" "\$ROOT/infra/certs" "\$REMOTE/infra/certs"
# Garage bind-monte /srv/vaks/garage : le garantir sur chaque garage-host. Ce
# dossier est créé par le mount LUKS quand diskLuks=on ; s'il est off, rien ne le
# crée → Garage refuse de démarrer. mkdir -p = no-op si le volume LUKS y est monté.
for gip in ${garageHosts.map((hn) => hostByName(hn).ip).join(' ')}; do SUDO "\$gip" "mkdir -p /srv/vaks/garage"; done
${acme ? `SUDO "${traefikNode.ip}" "mkdir -p /srv/vaks/acme"  # stockage ACME persistant (acme.json)\n` : ''}SUDO "\$MANAGER_IP" "cd \$REMOTE && docker stack deploy -c docker-stack.gen.yml vaks-pm"

echo "=== 6) Init Garage (S3 cluster) ==="
GARAGE_IPS="${garageHosts.map((n) => { const h = m.hosts.find((x) => x.name === n); return h ? h.ip : ''; }).filter(Boolean).join(' ')}"
for gip in \$GARAGE_IPS; do SUDO "\$gip" "for i in \\\$(seq 1 40); do docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | grep -q . && break; sleep 5; done"; done
GNODES=""
for gip in \$GARAGE_IPS; do
  L="\$(SUDO "\$gip" "C=\\\$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); I=\\\$(docker exec \\\$C /garage node id 2>/dev/null | grep -m1 -oE '^[0-9a-f]{64}'); A=\\\$(docker exec \\\$C /garage status 2>/dev/null | grep -oE '[0-9]+\\.[0-9.]+:3901' | head -1); echo \\\$I@\\\$A")"
  GNODES="\$GNODES \$L"
done
echo "  noeuds garage : \$GNODES"
GG="C=\\\$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec \\\$C /garage"
for n in \$GNODES; do SUDO "\$MANAGER_IP" "\$GG node connect \$n" || true; done
sleep 3
zi=1; for n in \$GNODES; do SUDO "\$MANAGER_IP" "\$GG layout assign -z dc\$zi -c 100G \${n%@*}" || true; zi=\$((zi+1)); done
SUDO "\$MANAGER_IP" "\$GG layout apply --version 1" || true
SUDO "\$MANAGER_IP" "\$GG key import --yes -n vakspm-app \$S3_ACCESS \$S3_SECRET" || true
SUDO "\$MANAGER_IP" "\$GG key allow --create-bucket \$S3_ACCESS" || true
SUDO "\$MANAGER_IP" "docker service update --force vaks-pm_api" || true
echo "  Garage initialized; the API recreates its buckets on restart."

${provisionStep}

echo ""
echo "======================================================================"
echo "  SAVE THESE CREDENTIALS"
echo "======================================================================"
echo "  S3 keys: persisted git-ignored (mode 600) in \$ROOT/.s3-creds — back it up"
echo "     off this machine (values not printed: this output is also in the deploy log)."
echo ""
echo "  -> The DB / JWT secrets you set in .env.local are the source of truth — keep"
echo "     .env.local safe (changing them breaks the DB connection or every session)."
echo "  -> The org admin password was printed above under 'Provision' (if a tenant"
echo "     was created) — note it now; a change is forced at first login."
echo "  -> MFA / garage / other secrets live inside Swarm (encrypted); nothing to save."
echo "======================================================================"
echo ""
echo "=== Done. Check: docker stack ps vaks-pm ==="
echo "# full log of this deployment → $VAKS_DEPLOY_LOG"
`;

// ============================================================================
// deploy.ps1 — jumeau PowerShell NATIF de deploy-ssh.sh (aucune dependance bash).
// Emis EN PLUS de deploy-ssh.sh (additif : le flux .sh reste intact). Cible un
// poste de pilotage Windows avec seulement le client OpenSSH + PowerShell 5.1+.
// Les boucles hosts/tenants sont DEROULEES ici (le generateur connait la cible),
// la crypto locale passe par .NET (pas d'openssl local), le cert wildcard absent
// est genere sur un hote Debian. ASCII pur (PS 5.1 mal-decode l'UTF-8 sans BOM).
// Regle d'emission : PS en quotes simples + concatenation, JAMAIS de backtick PS
// (le backtick fermerait ce template JS) ; backslash litteral => double (\\).
// ============================================================================
const dbHostsPs = m.hosts.filter((h) => role(h, 'db'));
const garageHostsPs = garageHosts.map((n) => hostByName(n)).filter(Boolean);
const provisionPs = (mgrVar) => {
  if (!isPrimaryZone) return `Write-Host '=== STANDBY zone: tenants arrive by replication, no provisioning ==='`;
  if (!m.tenants.length) return `Write-Host '  (no tenant declared)'`;
  return m.tenants.map((t) => {
    const email = (t.adminEmail || '').replace(/'/g, '');
    const seed = t.seed ? ` --seed ${String(t.seed).replace(/'/g, '')}` : '';
    const args = `${t.slug}${email ? ' ' + email : ''}${seed}`;
    return `Write-Host '  -> tenant ${t.slug}'\nSudo ${mgrVar} 'CID=$(docker ps -q -f name=vaks-pm_api | head -1); [ -n "$CID" ] && docker exec $CID sh -c ''export DATABASE_URL=$(cat /run/secrets/database_url) && cd /app/api && node prisma/provision-tenant.js ${args}'' || echo "api not ready yet - re-run this script"'`;
  }).join('\n');
};

const psPreamble = `# GENERATED - native PowerShell deploy orchestrator (mode ${m.mode}). No bash.
# Twin of deploy-ssh.sh. Prereqs: an OpenSSH client (ssh.exe/scp.exe) on PATH and
# .env.local at the repo root with VM_USER + SSH_KEY (+ VM_PASS if sudo needs one).
${m.mode === 'single' ? '# POSTGRES_PASSWORD / JWT_* / SMTP_PASSWORD are OPTIONAL (generated if absent).' : '# HA also needs POSTGRES_*, PATRONI_*, JWT_ACCESS/REFRESH_SECRET (literal values).'}
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = (Resolve-Path (Join-Path $Here '..')).Path
New-Item -ItemType Directory -Force -Path (Join-Path $Here 'logs') | Out-Null
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
try { Start-Transcript -Path (Join-Path $Here ('logs/deploy-' + $ts + '.log')) -Append | Out-Null } catch {}
foreach ($tool in 'ssh.exe','scp.exe') { if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw ($tool + ' not found on PATH. Install an OpenSSH client (built-in Windows OpenSSH Client feature, or a Win32-OpenSSH installer).') } }
$envFile = Join-Path $Root '.env.local'
if (-not (Test-Path $envFile)) { throw ($envFile + ' missing') }
$Cfg = @{}
foreach ($line in Get-Content $envFile) {
  $t = $line.Trim(); if ($t -eq '' -or $t.StartsWith('#')) { continue }
  $eq = $t.IndexOf('='); if ($eq -lt 1) { continue }
  $k = $t.Substring(0,$eq).Trim(); $v = $t.Substring($eq+1).Trim()
  if ($v.Length -ge 2 -and (($v[0] -eq '"' -and $v[-1] -eq '"') -or ($v[0] -eq [char]39 -and $v[-1] -eq [char]39))) { $v = $v.Substring(1,$v.Length-2) }
  $Cfg[$k] = $v
}
function Cfg([string]$n,[string]$d=''){ if ($Cfg.ContainsKey($n) -and $Cfg[$n] -ne '') { return $Cfg[$n] } return $d }
function Req([string]$n){ $x = Cfg $n; if ($x -eq '') { throw ($n + ' missing or empty in .env.local') } return $x }
$VmUser = Req 'VM_USER'; $VmPass = Cfg 'VM_PASS' ''
$SshKey = Req 'SSH_KEY'
if (-not ([System.IO.Path]::IsPathRooted($SshKey) -or $SshKey -match '^[A-Za-z]:')) { $SshKey = Join-Path $Root $SshKey }
if (-not (Test-Path $SshKey)) { throw ('SSH private key not found: ' + $SshKey) }
$SshOpts = @('-o','StrictHostKeyChecking=accept-new','-o','BatchMode=no','-i',$SshKey)
$REMOTE = '/home/' + $VmUser + '/vakspm-cluster'
function ShQ([string]$s){ return [char]39 + $s.Replace([string][char]39, [char]39 + '\\' + [char]39 + [char]39) + [char]39 }
function ShWrap([string]$cmd){ $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cmd)); return ('echo ' + [char]39 + $VmPass + [char]39 + ' | sudo -S -p ' + [char]39 + [char]39 + ' bash -c ' + [char]39 + 'echo ' + $b + ' | base64 -d | bash' + [char]39) }
function Ssh([string]$h,[string]$cmd){ & ssh.exe -n @SshOpts ($VmUser+'@'+$h) $cmd; if ($LASTEXITCODE -ne 0){ throw ('ssh '+$h+' failed: '+$cmd) } }
function TrySsh([string]$h,[string]$cmd){ & ssh.exe -n @SshOpts ($VmUser+'@'+$h) $cmd; return $LASTEXITCODE }
function Sudo([string]$h,[string]$cmd){ & ssh.exe -n @SshOpts ($VmUser+'@'+$h) (ShWrap $cmd); if ($LASTEXITCODE -ne 0){ throw ('sudo on '+$h+' failed') } }
function TrySudo([string]$h,[string]$cmd){ & ssh.exe -n @SshOpts ($VmUser+'@'+$h) (ShWrap $cmd) | Out-Null; return $LASTEXITCODE }
function SudoOut([string]$h,[string]$cmd){ $o = & ssh.exe -n @SshOpts ($VmUser+'@'+$h) (ShWrap $cmd); return ([string]::Join([string][char]10, @($o))) }
function Scp([string]$h,[string]$src,[string]$dst){ & scp.exe @SshOpts -r $src ($VmUser+'@'+$h+':'+$dst); if ($LASTEXITCODE -ne 0){ throw ('scp to '+$h+' failed: '+$src) } }
function RandHex([int]$n){ $b = New-Object byte[] $n; ([System.Security.Cryptography.RandomNumberGenerator]::Create()).GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join '' }
function RandB64([int]$n){ $b = New-Object byte[] $n; ([System.Security.Cryptography.RandomNumberGenerator]::Create()).GetBytes($b); [Convert]::ToBase64String($b) }
function WriteNoBom([string]$p,[string]$c){ [System.IO.File]::WriteAllText($p,$c,(New-Object System.Text.UTF8Encoding $false)) }
function MkSecret([string]$mgr,[string]$name,[string]$val){ Sudo $mgr ('docker secret inspect ' + $name + ' >/dev/null 2>&1 || printf ' + [char]39 + '%s' + [char]39 + ' ' + (ShQ $val) + ' | docker secret create ' + $name + ' -') }
function Load-S3 {
  $f = Join-Path $Root '.s3-creds'
  if (Test-Path $f) {
    $c = Get-Content $f
    $script:S3ACCESS = (($c | Where-Object { $_ -match '^S3_ACCESS=' }) -replace '^S3_ACCESS=','')
    $script:S3SECRET = (($c | Where-Object { $_ -match '^S3_SECRET=' }) -replace '^S3_SECRET=','')
  } else {
    $script:S3ACCESS = 'GK' + (RandHex 12); $script:S3SECRET = RandHex 32
    WriteNoBom $f ('S3_ACCESS=' + $script:S3ACCESS + [char]10 + 'S3_SECRET=' + $script:S3SECRET + [char]10)
  }
}
function Inject-S3Key {
  $sf = Join-Path $Here 'docker-stack.gen.yml'
  $sc = [System.IO.File]::ReadAllText($sf)
  $sc = [System.Text.RegularExpressions.Regex]::Replace($sc, 'S3_ACCESS_KEY:.*', 'S3_ACCESS_KEY: ' + $script:S3ACCESS)
  WriteNoBom $sf $sc
}`;

const psSingle = `
$NodeIp = '${singleHost.ip}'
$MgrIp = $NodeIp

Write-Host '=== 1) Docker Engine on ${singleHost.name} (' + $NodeIp + ') ==='
Ssh $NodeIp ('mkdir -p ' + $REMOTE)
Scp $NodeIp (Join-Path $Root 'infra/bootstrap') ($REMOTE + '/')
Scp $NodeIp (Join-Path $Here 'host-${singleHost.name}.sh') ($REMOTE + '/host-${singleHost.name}.sh')
Sudo $NodeIp ('cd ' + $REMOTE + ' && bash host-${singleHost.name}.sh')

Write-Host '=== 2) Swarm single-node ==='
Sudo $NodeIp ('docker swarm init --advertise-addr ' + $NodeIp + ' 2>/dev/null || true')

Write-Host '=== 3) Secrets (generated; Postgres + S3 persisted on the control machine) ==='
$pgf = Join-Path $Root '.pg-creds'
if (Test-Path $pgf) { $PGPASS = (((Get-Content $pgf) | Where-Object { $_ -match '^PGPASS=' }) -replace '^PGPASS=','') }
else { $PGPASS = Cfg 'POSTGRES_PASSWORD'; if ($PGPASS -eq '') { $PGPASS = RandHex 24 }; WriteNoBom $pgf ('PGPASS=' + $PGPASS + [char]10) }
Load-S3
$jwtA = Cfg 'JWT_ACCESS_SECRET'; if ($jwtA -eq '') { $jwtA = RandB64 48 }
$jwtR = Cfg 'JWT_REFRESH_SECRET'; if ($jwtR -eq '') { $jwtR = RandB64 48 }
$smtp = Cfg 'SMTP_PASSWORD'; if ($smtp -eq '') { $smtp = 'changeme-smtp' }
MkSecret $NodeIp 'jwt_access_secret' $jwtA
MkSecret $NodeIp 'jwt_refresh_secret' $jwtR
MkSecret $NodeIp 'postgres_password' $PGPASS
MkSecret $NodeIp 'database_url' ('postgresql://vakspm:' + $PGPASS + '@postgres:5432/${m.dbName}?schema=public')
MkSecret $NodeIp 'mfa_encryption_key' (RandB64 32)
MkSecret $NodeIp 'worker_api_token' (RandHex 32)
MkSecret $NodeIp 'redis_password' (RandHex 32)
MkSecret $NodeIp 'sso_oidc_secret' (RandHex 16)
MkSecret $NodeIp 'smtp_password' $smtp
MkSecret $NodeIp 'syslog_client_key' 'none'
MkSecret $NodeIp 'garage_rpc_secret' (RandHex 32)
MkSecret $NodeIp 'garage_admin_token' (RandHex 32)
MkSecret $NodeIp 's3_secret_key' $S3SECRET
Write-Host '  S3 keys (stack + Garage) -> .s3-creds (keep it)'
Write-Host '  Postgres password -> .pg-creds (keep it: psql, backups, restore)'

${imageSource === 'build' ? `Write-Host '=== 4) Images: build on the node ==='
Ssh $NodeIp ('mkdir -p ' + $REMOTE + '/src')
foreach ($d in 'package.json','package-lock.json','tsconfig.base.json','packages','api','web','worker','mcp') { if (Test-Path (Join-Path $Root $d)) { Scp $NodeIp (Join-Path $Root $d) ($REMOTE + '/src/') } }
Sudo $NodeIp ('cd ' + $REMOTE + '/src && for s in api web worker mcp; do docker build -t vaks-pm/$s:latest -f $s/Dockerfile . ; done')` : `Write-Host '=== 4) Images: pulled from the registry at deploy time (docker stack deploy) ==='`}

Write-Host '=== 5) Stack deploy ==='
${encPgVerify ? `if (-not (Test-Path (Join-Path $Root '${encPgCaFile}'))) { throw 'encryption.pgVerify=true but Postgres CA missing: ${encPgCaFile} (place the PEM before deploying)' }` : ''}
Inject-S3Key
Ssh $NodeIp ('mkdir -p ' + $REMOTE + '/infra && rm -rf ' + $REMOTE + '/infra/certs')
Scp $NodeIp (Join-Path $Here 'docker-stack.gen.yml') ($REMOTE + '/docker-stack.gen.yml')
Scp $NodeIp (Join-Path $Here 'traefik-dynamic.gen.yml') ($REMOTE + '/infra/traefik-dynamic.gen.yml')
Scp $NodeIp (Join-Path $Here 'garage.gen.toml') ($REMOTE + '/infra/garage.gen.toml')
if (Test-Path (Join-Path $Root 'infra/certs/wildcard.crt')) {
  Scp $NodeIp (Join-Path $Root 'infra/certs') ($REMOTE + '/infra/certs')
} else {
  Write-Host '  no local wildcard cert - generating a self-signed one on the node'
  Sudo $NodeIp ('mkdir -p ' + $REMOTE + '/infra/certs && openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj ' + (ShQ '/CN=*.${m.baseDomain || 'local'}') + ' -keyout ' + $REMOTE + '/infra/certs/wildcard.key -out ' + $REMOTE + '/infra/certs/wildcard.crt')
}
Sudo $NodeIp 'mkdir -p /srv/vaks/garage'
${acme ? `Sudo $NodeIp 'mkdir -p /srv/vaks/acme'` : ''}
Sudo $NodeIp ('cd ' + $REMOTE + ' && docker stack deploy -c docker-stack.gen.yml vaks-pm')

Write-Host '=== 6) Init Garage (single node) ==='
Sudo $NodeIp 'for i in $(seq 1 40); do docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | grep -q . && break; sleep 5; done'
$gidRaw = SudoOut $NodeIp 'C=$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec $C /garage node id 2>/dev/null | grep -m1 -oE ''^[0-9a-f]{64}'''
$GID = (($gidRaw -split '[\\r\\n]+') | Where-Object { $_ -match '^[0-9a-f]{64}$' } | Select-Object -First 1)
if (-not $GID) { throw 'Garage node id not found (service not ready? re-run this script)' }
$GG = 'C=$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec $C /garage'
TrySudo $NodeIp ($GG + ' layout assign -z dc1 -c 100G ' + $GID) | Out-Null
TrySudo $NodeIp ($GG + ' layout apply --version 1') | Out-Null
TrySudo $NodeIp ($GG + ' key import --yes -n vakspm-app ' + $S3ACCESS + ' ' + $S3SECRET) | Out-Null
TrySudo $NodeIp ($GG + ' key allow --create-bucket ' + $S3ACCESS) | Out-Null
TrySudo $NodeIp 'docker service update --force vaks-pm_api' | Out-Null
Write-Host '  Garage initialized; the API recreates its buckets on restart.'

Sudo $NodeIp 'for i in $(seq 1 40); do docker ps -q -f name=vaks-pm_api | grep -q . && break; sleep 5; done'
Write-Host '=== 7) Provision tenants ==='
${provisionPs('$MgrIp')}

Write-Host ''
Write-Host '======================================================================'
Write-Host '  SAVE THESE CREDENTIALS'
Write-Host '======================================================================'
Write-Host '  PostgreSQL user : vakspm'
Write-Host '  Secret values are NOT printed (this output is also in the deploy transcript).'
Write-Host '  They are persisted (git-ignored): .pg-creds and .s3-creds at the repo root -'
Write-Host '  back both files up off this machine.'
Write-Host '======================================================================'
Write-Host '=== Done. Check: docker stack ps vaks-pm (on ${singleHost.name}) ==='
try { Stop-Transcript | Out-Null } catch {}`;

const psHa = `
$MgrIp = '${firstManager.ip}'
$LeaderIp = '${leaderDb.ip}'

Write-Host '=== 0) Internal TLS: shared self-signed cert (generated on the leader, distributed) ==='
$certTmp = Join-Path ([System.IO.Path]::GetTempPath()) ('vaks-cert-' + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $certTmp | Out-Null
if ((TrySudo $LeaderIp 'test -f /etc/vaks/server.crt && test -f /etc/vaks/server.key') -eq 0) {
  Write-Host '  cert already present on the leader - reusing'
  WriteNoBom (Join-Path $certTmp 'server.crt') ((SudoOut $LeaderIp 'cat /etc/vaks/server.crt') + [char]10)
  WriteNoBom (Join-Path $certTmp 'server.key') ((SudoOut $LeaderIp 'cat /etc/vaks/server.key') + [char]10)
} else {
  $san = 'IP:127.0.0.1,DNS:localhost'
${dbHostsPs.map((h) => `  $san = 'IP:${h.ip},' + $san`).join('\n')}
  Write-Host ('  generating on the leader (SAN=' + $san + ')')
  Sudo $LeaderIp ('openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout /tmp/vaks-srv.key -out /tmp/vaks-srv.crt -subj ' + (ShQ '/CN=vaks-internal') + ' -addext ' + (ShQ ('subjectAltName=' + $san)) + ' -addext ' + (ShQ 'keyUsage=critical,digitalSignature,keyEncipherment') + ' -addext ' + (ShQ 'extendedKeyUsage=serverAuth,clientAuth'))
  WriteNoBom (Join-Path $certTmp 'server.crt') ((SudoOut $LeaderIp 'cat /tmp/vaks-srv.crt') + [char]10)
  WriteNoBom (Join-Path $certTmp 'server.key') ((SudoOut $LeaderIp 'cat /tmp/vaks-srv.key') + [char]10)
  Sudo $LeaderIp 'rm -f /tmp/vaks-srv.crt /tmp/vaks-srv.key'
}
if ((-not (Test-Path (Join-Path $certTmp 'server.crt'))) -or ((Get-Item (Join-Path $certTmp 'server.crt')).Length -eq 0)) { throw 'internal cert generation/pull failed' }

Write-Host '=== 1) Database tier (etcd+patroni+haproxy) on the db hosts ==='
$replUser = Cfg 'PATRONI_REPLICATION_USER' 'replicator'
$replPass = Req 'PATRONI_REPLICATION_PASSWORD'
$superPass = Req 'PATRONI_SUPERUSER_PASSWORD'
${dbHostsPs.map((h) => `Write-Host '--- distribute ${h.name} (${h.ip}) ---'
Ssh '${h.ip}' ('mkdir -p ' + $REMOTE)
Scp '${h.ip}' (Join-Path $Root 'infra/bootstrap') ($REMOTE + '/')
Scp '${h.ip}' (Join-Path $Root 'infra/patroni.yml') ($REMOTE + '/bootstrap/patroni.yml')
Scp '${h.ip}' (Join-Path $Root 'infra/haproxy.cfg') ($REMOTE + '/bootstrap/haproxy.cfg')
Ssh '${h.ip}' ('mkdir -p ' + $REMOTE + '/bootstrap/certs')
Scp '${h.ip}' (Join-Path $certTmp 'server.crt') ($REMOTE + '/bootstrap/certs/server.crt')
Scp '${h.ip}' (Join-Path $certTmp 'server.key') ($REMOTE + '/bootstrap/certs/server.key')
Scp '${h.ip}' (Join-Path $Here 'host-${h.name}.sh') ($REMOTE + '/host-${h.name}.sh')${encDiskLuks ? `\nSudo '${h.ip}' ('cd ' + $REMOTE + '/bootstrap && bash 15-tang.sh')` : ''}`).join('\n')}
${dbHostsPs.map((h) => `Write-Host '--- bootstrap ${h.name} (${h.ip}) ---'
Sudo '${h.ip}' ('cd ' + $REMOTE + ' && REPL_USER=' + (ShQ $replUser) + ' REPL_PASSWORD=' + (ShQ $replPass) + ' SUPERUSER_PASSWORD=' + (ShQ $superPass) + ' bash host-${h.name}.sh')`).join('\n')}
Remove-Item -Recurse -Force $certTmp -ErrorAction SilentlyContinue
${isPrimaryZone ? `Write-Host '=== bootstrap role + database (leader elects; replicas skip themselves) ==='
$pgUser = Req 'POSTGRES_USER'; $pgPass = Req 'POSTGRES_PASSWORD'; $pgDb = Req 'POSTGRES_DB'
${dbHostsPs.map((h) => `Sudo '${h.ip}' ('cd ' + $REMOTE + '/bootstrap && POSTGRES_USER=' + (ShQ $pgUser) + ' POSTGRES_PASSWORD=' + (ShQ $pgPass) + ' POSTGRES_DB=' + (ShQ $pgDb) + ' bash 25-bootstrap-db.sh')`).join('\n')}` : `Write-Host '=== STANDBY zone: no bootstrap-db (Patroni clones the primary ${standbyPrimaryHost || ''}) ==='`}

Write-Host '=== 2) Swarm: init manager + join ==='
Sudo $MgrIp ('docker swarm init --advertise-addr ' + $MgrIp + ' 2>/dev/null || true')
$tokW = (((SudoOut $MgrIp 'docker swarm join-token -q worker') -split '[\\r\\n]+') | Where-Object { $_ -ne '' } | Select-Object -Last 1)
$tokM = (((SudoOut $MgrIp 'docker swarm join-token -q manager') -split '[\\r\\n]+') | Where-Object { $_ -ne '' } | Select-Object -Last 1)
${m.hosts.filter((h) => h.ip !== firstManager.ip).map((h) => role(h, 'manager')
    ? `Sudo '${h.ip}' ('docker swarm join --token ' + $tokM + ' ' + $MgrIp + ':2377 2>/dev/null || true')`
    : `Sudo '${h.ip}' ('docker swarm join --token ' + $tokW + ' ' + $MgrIp + ':2377 2>/dev/null || true')`).join('\n')}

Write-Host '=== node labels ==='
Scp $MgrIp (Join-Path $Here 'labels.sh') ($REMOTE + '/labels.sh')
Sudo $MgrIp ('cd ' + $REMOTE + ' && bash labels.sh')

Write-Host '=== 3) Secrets ==='
Load-S3
$pgUser = Req 'POSTGRES_USER'; $pgPass = Req 'POSTGRES_PASSWORD'; $pgDb = Req 'POSTGRES_DB'
$smtp = Cfg 'SMTP_PASSWORD'; if ($smtp -eq '') { $smtp = 'changeme-smtp' }
MkSecret $MgrIp 'jwt_access_secret' (Req 'JWT_ACCESS_SECRET')
MkSecret $MgrIp 'jwt_refresh_secret' (Req 'JWT_REFRESH_SECRET')
MkSecret $MgrIp 'database_url' ('postgresql://' + $pgUser + ':' + $pgPass + '@' + $MgrIp + ':5000/' + $pgDb + '?schema=public')
MkSecret $MgrIp 'mfa_encryption_key' (RandB64 32)
MkSecret $MgrIp 'worker_api_token' (RandHex 32)
MkSecret $MgrIp 'redis_password' (RandHex 32)
MkSecret $MgrIp 'sso_oidc_secret' (RandHex 16)
MkSecret $MgrIp 'smtp_password' $smtp
MkSecret $MgrIp 'syslog_client_key' 'none'
MkSecret $MgrIp 'garage_rpc_secret' (RandHex 32)
MkSecret $MgrIp 'garage_admin_token' (RandHex 32)
MkSecret $MgrIp 's3_secret_key' $S3SECRET
Write-Host '  S3 keys (stack + Garage) -> .s3-creds (keep it)'

${imageSource === 'build' ? `Write-Host '=== 4) Images: build on the manager + distribute ==='
Ssh $MgrIp ('mkdir -p ' + $REMOTE + '/src')
foreach ($d in 'package.json','package-lock.json','tsconfig.base.json','packages','api','web','worker','mcp') { if (Test-Path (Join-Path $Root $d)) { Scp $MgrIp (Join-Path $Root $d) ($REMOTE + '/src/') } }
Sudo $MgrIp ('cd ' + $REMOTE + '/src && for s in api web worker mcp; do docker build -t vaks-pm/$s:latest -f $s/Dockerfile . ; done')
Sudo $MgrIp ('docker save vaks-pm/api:latest vaks-pm/web:latest vaks-pm/worker:latest vaks-pm/mcp:latest -o /tmp/vakspm-imgs.tar && chown ' + $VmUser + ':' + $VmUser + ' /tmp/vakspm-imgs.tar')
$tar = New-TemporaryFile
& scp.exe @SshOpts ($VmUser + '@' + $MgrIp + ':/tmp/vakspm-imgs.tar') $tar.FullName
if ($LASTEXITCODE -ne 0) { throw 'downloading the image tar from the manager failed' }
${m.hosts.filter((h) => h.ip !== firstManager.ip).map((h) => `Scp '${h.ip}' $tar.FullName '/tmp/vakspm-imgs.tar'
Sudo '${h.ip}' 'docker load -i /tmp/vakspm-imgs.tar'`).join('\n')}
Remove-Item $tar.FullName -ErrorAction SilentlyContinue` : `Write-Host '=== 4) Images: each node pulls ${imagePrefix}-{api,web,worker,mcp}:${imageTag} from the registry at deploy time ==='`}

Write-Host '=== 5) Stack deploy ==='
${encPgVerify ? `if (-not (Test-Path (Join-Path $Root '${encPgCaFile}'))) { throw 'encryption.pgVerify=true but Postgres CA missing: ${encPgCaFile} (place the PEM before deploying)' }` : ''}
Inject-S3Key
Ssh $MgrIp ('mkdir -p ' + $REMOTE + '/infra && rm -rf ' + $REMOTE + '/infra/certs')
Scp $MgrIp (Join-Path $Here 'docker-stack.gen.yml') ($REMOTE + '/docker-stack.gen.yml')
Scp $MgrIp (Join-Path $Here 'traefik-dynamic.gen.yml') ($REMOTE + '/infra/traefik-dynamic.gen.yml')
Scp $MgrIp (Join-Path $Here 'garage.gen.toml') ($REMOTE + '/infra/garage.gen.toml')
${garageMulti ? `Scp $MgrIp (Join-Path $Root 'infra/garage-reconnect.sh') ($REMOTE + '/infra/garage-reconnect.sh')` : ''}
if (Test-Path (Join-Path $Root 'infra/certs/wildcard.crt')) {
  Scp $MgrIp (Join-Path $Root 'infra/certs') ($REMOTE + '/infra/certs')
} else {
  Write-Host '  no local wildcard cert - generating a self-signed one on the manager'
  Sudo $MgrIp ('mkdir -p ' + $REMOTE + '/infra/certs && openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj ' + (ShQ '/CN=*.${m.baseDomain || 'local'}') + ' -keyout ' + $REMOTE + '/infra/certs/wildcard.key -out ' + $REMOTE + '/infra/certs/wildcard.crt')
}
${garageHostsPs.map((h) => `Sudo '${h.ip}' 'mkdir -p /srv/vaks/garage'`).join('\n')}
${acme ? `Sudo '${traefikNode.ip}' 'mkdir -p /srv/vaks/acme'` : ''}
Sudo $MgrIp ('cd ' + $REMOTE + ' && docker stack deploy -c docker-stack.gen.yml vaks-pm')

Write-Host '=== 6) Init Garage (S3 cluster) ==='
${garageHostsPs.map((h) => `Sudo '${h.ip}' 'for i in $(seq 1 40); do docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | grep -q . && break; sleep 5; done'`).join('\n')}
$gnodes = @()
${garageHostsPs.map((h) => `$l = (((SudoOut '${h.ip}' 'C=$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); I=$(docker exec $C /garage node id 2>/dev/null | grep -m1 -oE ''^[0-9a-f]{64}''); A=$(docker exec $C /garage status 2>/dev/null | grep -oE ''[0-9]+\\.[0-9.]+:3901'' | head -1); echo $I@$A') -split '[\\r\\n]+') | Where-Object { $_ -match '^[0-9a-f]{64}@' } | Select-Object -First 1)
if ($l) { $gnodes += $l }`).join('\n')}
Write-Host ('  garage nodes: ' + ($gnodes -join ' '))
$GG = 'C=$(docker ps -q -f label=com.docker.swarm.service.name=vaks-pm_garage | head -1); docker exec $C /garage'
foreach ($n in $gnodes) { TrySudo $MgrIp ($GG + ' node connect ' + $n) | Out-Null }
Start-Sleep -Seconds 3
$zi = 1
foreach ($n in $gnodes) { $id = ($n -split '@')[0]; TrySudo $MgrIp ($GG + ' layout assign -z dc' + $zi + ' -c 100G ' + $id) | Out-Null; $zi = $zi + 1 }
TrySudo $MgrIp ($GG + ' layout apply --version 1') | Out-Null
TrySudo $MgrIp ($GG + ' key import --yes -n vakspm-app ' + $S3ACCESS + ' ' + $S3SECRET) | Out-Null
TrySudo $MgrIp ($GG + ' key allow --create-bucket ' + $S3ACCESS) | Out-Null
TrySudo $MgrIp 'docker service update --force vaks-pm_api' | Out-Null
Write-Host '  Garage initialized; the API recreates its buckets on restart.'

Sudo $MgrIp 'for i in $(seq 1 40); do docker ps -q -f name=vaks-pm_api | grep -q . && break; sleep 5; done'
Write-Host '=== 7) Provision tenants ==='
${provisionPs('$MgrIp')}

Write-Host ''
Write-Host '======================================================================'
Write-Host '  SAVE THESE CREDENTIALS'
Write-Host '======================================================================'
Write-Host '  S3 keys: persisted git-ignored in .s3-creds - back it up off this machine'
Write-Host '     (values not printed: this output is also in the deploy transcript).'
Write-Host '  DB / JWT secrets come from .env.local (source of truth) - keep it safe.'
Write-Host '======================================================================'
Write-Host '=== Done. Check: docker stack ps vaks-pm ==='
try { Stop-Transcript | Out-Null } catch {}`;

const deployOrchPs = psPreamble + '\n' + (m.mode === 'single' ? psSingle : psHa) + '\n';

// ---------- multidc runbook (dispatcher) ----------
function multidcRunbook(mf, zones, primary) {
  const standby = zones.filter((z) => z !== primary);
  const L = [];
  L.push(`# Déploiement multi-datacenter (${zones.length} zones)`);
  L.push('');
  L.push('> ⚠️ **Préparé mais NON validé contre 2 clusters réels.** Adapter au réseau inter-DC (latence, VPN/peering, GeoDNS).');
  L.push('');
  L.push(`Zones : ${zones.map((z) => (z === primary ? `**${z}** (primary, R/W)` : `${z} (standby)`)).join(' · ')}`);
  L.push('');
  L.push('Modèle **actif/passif** : la zone primary porte le Postgres R/W ; chaque zone standby tourne un **Patroni standby cluster** (réplication async depuis la primary). Chaque zone = **son propre Swarm** (bundle `out/<zone>/`).');
  L.push('');
  L.push('## Ordre de déploiement');
  L.push('```bash');
  L.push(`# 1. Zone PRIMARY (${primary}) — cluster complet + bootstrap DB + provisioning`);
  L.push(`bash out/${primary}/deploy-ssh.sh`);
  for (const z of standby) {
    L.push(`# 2. Zone STANDBY (${z}) — Patroni clone la primary en async (ni bootstrap-db ni provisioning)`);
    L.push(`bash out/${z}/deploy-ssh.sh`);
  }
  L.push('```');
  L.push('');
  L.push('## Garage inter-DC');
  L.push(`Garage forme UN cluster sur toutes les zones : au \`garage layout assign\`, donner une **zone distincte par DC** (${zones.map((z) => `\`-z ${z}\``).join(' / ')}) pour répliquer entre datacenters. Voir le \`garage-cluster.md\` de chaque zone.`);
  L.push('');
  L.push('## Entrée (GeoDNS)');
  L.push('Mettre un **GeoDNS / LB global** devant les control planes : route l\'utilisateur vers la zone active. En actif/passif : DNS sur la primary, bascule sur une standby au sinistre.');
  L.push('');
  L.push('## Bascule DR (perte de la zone primary)');
  L.push('```bash');
  L.push('# Sur un nœud db de la zone standby à promouvoir :');
  L.push('patronictl -c /etc/patroni.yml edit-config   # retirer le bloc standby_cluster');
  L.push('# Patroni promeut le cluster en primary autonome (R/W). Puis basculer le GeoDNS.');
  L.push('# RPO = lag de réplication async ; RTO = promotion + TTL DNS.');
  L.push('```');
  return L.join('\n') + '\n';
}

// ---------- write ----------
const out = (f, content, exec = false) => {
  const p = resolve(outDir, f);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  if (exec) try { chmodSync(p, 0o755); } catch {}
};
mkdirSync(outDir, { recursive: true });
out('docker-stack.gen.yml', stack);
out('traefik-dynamic.gen.yml', traefik);
out('garage.gen.toml', garageToml);
out('labels.sh', labelLines.join('\n') + '\n', true);
out('secrets.md', secretsMd);
out('deploy-ssh.sh', deployOrch, true);
out('deploy.ps1', deployOrchPs); // jumeau natif Windows (sans bash) — additif
if (garageMulti) out('garage-cluster.md', garageClusterMd);
for (const h of m.hosts) out(`host-${h.name}.sh`, hostScript(h) + '\n', true);
// En single, deploy-ssh.sh SCP infra/bootstrap/ comme en HA, mais on embarque
// aussi 00-common.sh dans out/bootstrap/ pour le chemin MANUEL (out/ transféré
// seul sur la machine cible, sans le repo).
if (m.mode === 'single') {
  const here = dirname(fileURLToPath(import.meta.url));
  const common = readFileSync(join(here, '..', 'bootstrap', '00-common.sh'), 'utf8');
  out('bootstrap/00-common.sh', common, true);
}

console.log(`✓ generated in ${outDir}/: docker-stack.gen.yml, traefik-dynamic.gen.yml, garage.gen.toml, labels.sh, secrets.md, deploy-ssh.sh, deploy.ps1${garageMulti ? ', garage-cluster.md' : ''}, ${m.hosts.length} host-*.sh`);
if (warnings.length) console.log(`  (${warnings.length} warning(s) above)`);
