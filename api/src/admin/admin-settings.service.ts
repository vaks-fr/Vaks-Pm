import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { normalizeAgentPolicies } from '@vaks-pm/shared';
import { normalizeAgentBrief } from '../agents/context/agent-brief';
import type { LicenseFeature } from '@vaks-pm/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import {
  AUDIT_ACTIONS,
  SECURITY_SETTING_PREFIXES,
  severityForAction,
} from '../audit-logs/audit-actions';
import { auditDiff } from '../audit-logs/audit-sanitize';
import { TenantCryptoService } from '../common/crypto/tenant-crypto.service';
import { LicenseService } from '../licensing/license.service';
import { SettingsReaderService, tokenizeList } from '../settings/settings-reader.service';
import { SECRET_SETTINGS, WRITE_ONLY_PLAINTEXT_SETTINGS } from '../settings/secret-settings';
import { validateAutomationSettings } from '../automations/automations-settings';
import type { EntraCredential } from '../common/entra/client-assertion';

/**
 * Settings genéres org-scopés (key/value JSON). Stockage générique pour
 * le panneau d'administration. Quelques clés ont une sémantique forte et
 * sont consommées par d'autres modules :
 *   - hoursPerDay      (number)   capacité par défaut d'un jour ouvré
 *   - defaultWorkDays  (object)   { mon..sun: boolean } — défaut Mon-Fri
 * Les autres clés sont du transport pur (UI ↔ DB).
 */
@Injectable()
export class AdminSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly tenantCrypto: TenantCryptoService,
    private readonly licenses: LicenseService,
    private readonly config: ConfigService,
    private readonly reader: SettingsReaderService,
  ) {}

  /**
   * Gate licence des toggles premium **opt-in** (OFF par défaut) : on ne peut
   * pas *activer* le forwarder SIEM (`siem-export`) ni l'archivage froid
   * (`audit-advanced`) sans le droit correspondant. 403 `LICENSE_FEATURE_DISABLED`.
   * Les features toujours-actives (ancre d'intégrité, alerting brute-force) sont
   * gatées au **runtime** (cron / service), pas ici. Ne bloque jamais la
   * *désactivation* ni les écritures qui ne touchent pas au toggle.
   */
  private async assertLicensedToggles(values: Record<string, unknown>): Promise<void> {
    const truthy = (v: unknown) => v === true || v === 'true';
    const gated: { key: string; feature: LicenseFeature }[] = [
      { key: 'audit.syslog.enabled', feature: 'siem-export' },
      { key: 'audit.archive.enabled', feature: 'audit-advanced' },
    ];
    for (const g of gated) {
      if (g.key in values && truthy(values[g.key]) && !(await this.licenses.hasFeature(g.feature))) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'LICENSE_FEATURE_DISABLED',
          message:
            `Activer ce réglage requiert une licence active (« ${g.feature} »). ` +
            `Contactez votre éditeur pour l'activer.`,
          feature: g.feature,
        });
      }
    }
  }

  /** Validation du réglage `customFields.writeMode` (mêmes modes que skills). */
  private validateCustomFieldSettings(values: Record<string, unknown>) {
    for (const key of ['customFields.writeMode', 'customStatuses.writeMode'] as const) {
      if (key in values) {
        const v = values[key];
        if (v != null && v !== '' && !['admin', 'portfolio_manager', 'team_lead', 'everyone'].includes(String(v))) {
          throw new BadRequestException(`${key} invalide : ${String(v)}`);
        }
      }
    }
  }

  private tokenize(v: unknown): string[] {
    return tokenizeList(v);
  }

  /**
   * Validation forte des réglages webhooks.* AVANT persistance : un GUID Entra
   * malformé ou un domaine invalide est rejeté avec un message clair, plutôt
   * que silencieusement ignoré à la lecture (fausse impression de sécurité).
   */
  private validateWebhookSettings(values: Record<string, unknown>) {
    if ('webhooks.managePolicy' in values) {
      const v = values['webhooks.managePolicy'];
      if (v != null && v !== '' && !['admin', 'portfolio_manager', 'project_manager'].includes(String(v))) {
        throw new BadRequestException(`webhooks.managePolicy invalide : ${String(v)}`);
      }
    }
    if ('webhooks.entraTenantAllowlist' in values) {
      const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const bad = this.tokenize(values['webhooks.entraTenantAllowlist']).filter((t) => !GUID.test(t));
      if (bad.length) {
        throw new BadRequestException(
          `Tenant Entra invalide (GUID 8-4-4-4-12 attendu) : ${bad.join(', ')}`,
        );
      }
    }
    if ('webhooks.domainAllowlist' in values) {
      const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
      const bad = this.tokenize(values['webhooks.domainAllowlist'])
        .map((d) => d.replace(/^\*\./, ''))
        .filter((d) => !HOST.test(d));
      if (bad.length) {
        throw new BadRequestException(`Domaine invalide : ${bad.join(', ')}`);
      }
    }
  }

  /**
   * Validation forte des réglages audit.* (SIEM/syslog + rétention) AVANT
   * persistance — même philosophie que validateWebhookSettings.
   */
  private validateAuditSettings(values: Record<string, unknown>) {
    if ('audit.syslog.host' in values) {
      const v = String(values['audit.syslog.host'] ?? '').trim();
      const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
      const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
      if (v && !HOST.test(v) && !IPV4.test(v)) {
        throw new BadRequestException(`Hôte syslog invalide : ${v}`);
      }
    }
    if ('audit.syslog.port' in values && values['audit.syslog.port'] != null && values['audit.syslog.port'] !== '') {
      const n = Number(values['audit.syslog.port']);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new BadRequestException(`Port syslog invalide : ${String(values['audit.syslog.port'])}`);
      }
    }
    if ('audit.syslog.protocol' in values) {
      const v = values['audit.syslog.protocol'];
      if (v != null && v !== '' && !['tcp', 'tls'].includes(String(v))) {
        throw new BadRequestException(`Protocole syslog invalide : ${String(v)} (tcp|tls)`);
      }
    }
    if ('audit.syslog.minSeverity' in values) {
      const v = values['audit.syslog.minSeverity'];
      if (v != null && v !== '' && !['INFO', 'WARNING', 'CRITICAL'].includes(String(v))) {
        throw new BadRequestException(`Sévérité minimale invalide : ${String(v)}`);
      }
    }
    if ('audit.syslog.caPem' in values) {
      const v = String(values['audit.syslog.caPem'] ?? '').trim();
      if (v && !v.includes('-----BEGIN CERTIFICATE-----')) {
        throw new BadRequestException('CA invalide : un certificat PEM est attendu');
      }
    }
    if ('audit.syslog.clientCertPem' in values) {
      const v = String(values['audit.syslog.clientCertPem'] ?? '').trim();
      if (v && !v.includes('-----BEGIN CERTIFICATE-----')) {
        throw new BadRequestException('Certificat client invalide : un certificat PEM est attendu');
      }
    }
    if ('audit.retentionDays' in values && values['audit.retentionDays'] != null && values['audit.retentionDays'] !== '') {
      const n = Number(values['audit.retentionDays']);
      if (!Number.isInteger(n) || n < 30 || n > 3650) {
        throw new BadRequestException('Rétention du journal d’audit : entre 30 et 3650 jours');
      }
    }
    if ('audit.alerts.loginFailures.threshold' in values && values['audit.alerts.loginFailures.threshold'] != null && values['audit.alerts.loginFailures.threshold'] !== '') {
      const n = Number(values['audit.alerts.loginFailures.threshold']);
      if (!Number.isInteger(n) || n < 3 || n > 50) {
        throw new BadRequestException('Seuil d’alerte brute-force : entre 3 et 50 échecs');
      }
    }
    if ('audit.alerts.loginFailures.windowMinutes' in values && values['audit.alerts.loginFailures.windowMinutes'] != null && values['audit.alerts.loginFailures.windowMinutes'] !== '') {
      const n = Number(values['audit.alerts.loginFailures.windowMinutes']);
      if (!Number.isInteger(n) || n < 1 || n > 120) {
        throw new BadRequestException('Fenêtre d’alerte brute-force : entre 1 et 120 minutes');
      }
    }
    if ('audit.logReads' in values) {
      const v = values['audit.logReads'];
      if (v != null && v !== '' && !['off', 'agents', 'all'].includes(String(v))) {
        throw new BadRequestException(`Mode de journalisation des lectures invalide : ${String(v)} (off|agents|all)`);
      }
    }
  }

  /**
   * Validation forte des réglages agents.* (moteur de policies, chantier 3).
   * `agents.policies` est **normalisé en place** (règles malformées rejetées avec
   * un message clair, jamais persistées silencieusement) ; le seuil de
   * backpressure est borné [0, 1000].
   */
  private validateAgentSettings(values: Record<string, unknown>) {
    if ('agents.policies' in values) {
      const raw = values['agents.policies'];
      if (raw != null) {
        if (!Array.isArray(raw)) {
          throw new BadRequestException('agents.policies doit être un tableau de règles.');
        }
        const normalized = normalizeAgentPolicies(raw);
        if (normalized.length !== raw.length) {
          throw new BadRequestException(
            `agents.policies : ${raw.length - normalized.length} règle(s) invalide(s) ` +
              `(action inconnue, condition manquante ou vide).`,
          );
        }
        // Persiste la version normalisée (canonique) plutôt que le brut posté.
        values['agents.policies'] = normalized as unknown;
      }
    }
    if ('agents.briefDefault' in values) {
      const raw = values['agents.briefDefault'];
      if (raw != null && raw !== '') {
        if (typeof raw !== 'object' || Array.isArray(raw)) {
          throw new BadRequestException(
            'agents.briefDefault doit être un objet { role, outputConventions, deliveryTarget, outOfScope }.',
          );
        }
        // Persiste la version normalisée : clés inconnues jetées, champs trimés
        // et capés. Un brief tout-vide devient `null` plutôt qu'un objet creux.
        values['agents.briefDefault'] = normalizeAgentBrief(raw) as unknown;
      }
    }
    if (
      'agents.backpressure.maxPendingReviews' in values &&
      values['agents.backpressure.maxPendingReviews'] != null &&
      values['agents.backpressure.maxPendingReviews'] !== ''
    ) {
      const n = Number(values['agents.backpressure.maxPendingReviews']);
      if (!Number.isInteger(n) || n < 0 || n > 1000) {
        throw new BadRequestException(
          'agents.backpressure.maxPendingReviews : entier entre 0 (illimité) et 1000.',
        );
      }
      values['agents.backpressure.maxPendingReviews'] = n;
    }
    // Bail d'exécution (lot A) : minutes. `0` = désactivé (choix explicite) ;
    // sinon borné [5, 1440] — un bail d'une minute faucherait un agent au
    // travail, un bail d'une semaine ne libère jamais rien.
    if (
      'agents.executionLeaseMinutes' in values &&
      values['agents.executionLeaseMinutes'] != null &&
      values['agents.executionLeaseMinutes'] !== ''
    ) {
      const n = Number(values['agents.executionLeaseMinutes']);
      if (!Number.isInteger(n) || n < 0 || n > 1440 || (n > 0 && n < 5)) {
        throw new BadRequestException(
          'agents.executionLeaseMinutes : 0 (désactivé) ou entier entre 5 et 1440 minutes.',
        );
      }
      values['agents.executionLeaseMinutes'] = n;
    }
    // Lot 2 (AGENT_COST_UNITS) — feed de prix des modèles.
    if ('agents.pricing.applyMode' in values) {
      const v = values['agents.pricing.applyMode'];
      if (v != null && v !== '' && !['off', 'all', 'per_agent'].includes(String(v))) {
        throw new BadRequestException(
          'agents.pricing.applyMode invalide : off | all | per_agent.',
        );
      }
    }
    if (
      'agents.pricing.usdToEurRate' in values &&
      values['agents.pricing.usdToEurRate'] != null &&
      values['agents.pricing.usdToEurRate'] !== ''
    ) {
      const n = Number(values['agents.pricing.usdToEurRate']);
      if (!Number.isFinite(n) || n < 0.1 || n > 10) {
        throw new BadRequestException(
          'agents.pricing.usdToEurRate : nombre entre 0.1 et 10.',
        );
      }
      values['agents.pricing.usdToEurRate'] = n;
    }
  }

  /**
   * Validation forte des réglages teams.provisioning.* (provisioning Microsoft
   * Teams) AVANT persistance — GUID tenant/app, enums membership/visibility.
   */
  private validateTeamsProvisioningSettings(values: Record<string, unknown>) {
    const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const k of ['teams.provisioning.tenantId', 'teams.provisioning.clientId']) {
      if (k in values) {
        const v = String(values[k] ?? '').trim();
        if (v && !GUID.test(v)) {
          throw new BadRequestException(`${k} invalide : GUID Entra 8-4-4-4-12 attendu`);
        }
      }
    }
    if ('teams.provisioning.visibility' in values) {
      const v = values['teams.provisioning.visibility'];
      if (v != null && v !== '' && !['private', 'public'].includes(String(v))) {
        throw new BadRequestException(`teams.provisioning.visibility invalide : ${String(v)} (private|public)`);
      }
    }
    if ('teams.provisioning.membership' in values) {
      const v = values['teams.provisioning.membership'];
      if (v != null && v !== '' && !['assigned_teams', 'project_members', 'both'].includes(String(v))) {
        throw new BadRequestException(`teams.provisioning.membership invalide : ${String(v)}`);
      }
    }
    if ('teams.provisioning.channelLayout' in values) {
      const v = values['teams.provisioning.channelLayout'];
      if (v != null && v !== '' && !['post', 'chat'].includes(String(v))) {
        throw new BadRequestException(
          `teams.provisioning.channelLayout invalide : ${String(v)} (post|chat)`,
        );
      }
    }
    if ('teams.provisioning.namePattern' in values) {
      const v = String(values['teams.provisioning.namePattern'] ?? '').trim();
      // Teams limite le displayName à 256 caractères ; on garde une marge pour le rendu.
      if (v.length > 240) {
        throw new BadRequestException('teams.provisioning.namePattern trop long (max 240 caractères)');
      }
    }
    // Contexte documentaire SharePoint pour les agents IA.
    if ('teams.provisioning.sharepoint.identityMode' in values) {
      const v = values['teams.provisioning.sharepoint.identityMode'];
      if (v != null && v !== '' && !['read_all', 'selected_granter'].includes(String(v))) {
        throw new BadRequestException(
          `teams.provisioning.sharepoint.identityMode invalide : ${String(v)} (read_all|selected_granter)`,
        );
      }
    }
    if ('teams.provisioning.reader.clientId' in values) {
      const v = String(values['teams.provisioning.reader.clientId'] ?? '').trim();
      if (v && !GUID.test(v)) {
        throw new BadRequestException('teams.provisioning.reader.clientId invalide : GUID Entra attendu');
      }
    }
  }

  /** Lecture destinée au panneau admin : masque les secrets chiffrés (`…Enc`
   *  retiré, remplacé par un booléen `…Set`) ET les secrets stockés en clair
   *  (`WRITE_ONLY_PLAINTEXT_SETTINGS`). Le secret n'est jamais ré-émis en lecture. */
  async getAllForAdmin(orgId: string): Promise<Record<string, unknown>> {
    const all = await this.reader.getAll(orgId);
    for (const s of SECRET_SETTINGS) {
      const hasEnc = typeof all[s.encKey] === 'string' && (all[s.encKey] as string).length > 0;
      delete all[s.encKey];
      delete all[s.plainKey];
      all[s.setKey] = hasEnc;
    }
    for (const s of WRITE_ONLY_PLAINTEXT_SETTINGS) {
      const isSet = typeof all[s.key] === 'string' && (all[s.key] as string).length > 0;
      delete all[s.key];
      all[s.setKey] = isSet;
    }
    // Calculée, jamais stockée — écrase toute valeur qui traînerait en base sous
    // ce nom (cf. garde dans upsertMany). Voir getMcpPublicUrls.
    all.mcpPublicUrls = await this.reader.getMcpPublicUrls(orgId);
    return all;
  }

  /** Upsert multiple settings en une fois. `actor` = trace d'audit (optionnel
   *  pour les écritures internes type branding/holidays — actor SYSTEM). */
  async upsertMany(
    orgId: string,
    values: Record<string, unknown>,
    actor?: { id?: string; email?: string },
  ) {
    // Calculée à la lecture (getMcpPublicUrls) — jamais un OrgSetting, jamais
    // écrite. Ignorée si un client renvoie sans le vouloir le corps complet
    // du GET.
    delete values['mcpPublicUrls'];
    // Booléens d'existence calculés à la lecture : jamais persistés.
    for (const s of WRITE_ONLY_PLAINTEXT_SETTINGS) delete values[s.setKey];
    this.validateWebhookSettings(values);
    this.validateAuditSettings(values);
    this.validateTeamsProvisioningSettings(values);
    this.validateAgentSettings(values);
    this.validateMcpSettings(values);
    validateAutomationSettings(values);
    this.validateCustomFieldSettings(values);
    await this.assertLicensedToggles(values);
    // Secrets : on ne persiste JAMAIS la valeur en clair. Une clé `plainKey`
    // présente est chiffrée vers `encKey` (chaîne vide = effacement) puis retirée
    // du lot. Les booléens `…Set`/`…Enc` éventuellement postés sont ignorés.
    for (const s of SECRET_SETTINGS) {
      delete values[s.setKey];
      delete values[s.encKey];
      if (s.plainKey in values) {
        const raw = values[s.plainKey];
        delete values[s.plainKey];
        const plain = typeof raw === 'string' ? raw.trim() : '';
        values[s.encKey] = plain ? await this.tenantCrypto.encrypt(orgId, plain) : '';
      }
    }
    const entries = Object.entries(values);
    // Snapshot AVANT pour le diff d'audit (uniquement les clés modifiées).
    const beforeRows = await this.prisma.orgSetting.findMany({
      where: { organizationId: orgId, key: { in: entries.map(([k]) => k) } },
    });
    const before: Record<string, unknown> = {};
    for (const r of beforeRows) before[r.key] = r.value as unknown;
    await this.prisma.$transaction(
      entries.map(([key, value]) =>
        this.prisma.orgSetting.upsert({
          where: { organizationId_key: { organizationId: orgId, key } },
          // Prisma JsonNull vs DbNull : on accepte null comme "valeur explicite null".
          update: { value: value as never },
          create: { organizationId: orgId, key, value: value as never },
        }),
      ),
    );
    const diff = auditDiff(before, values, entries.map(([k]) => k));
    if (diff) {
      // WARNING par défaut ; CRITICAL si la modification touche une clé de
      // sécurité (security.* / audit.* / smtp.* / sso.*).
      const touchesSecurity = entries.some(([k]) =>
        SECURITY_SETTING_PREFIXES.some((p) => k.startsWith(p)),
      );
      const severity = touchesSecurity
        ? 'CRITICAL'
        : severityForAction(AUDIT_ACTIONS.SETTINGS_UPDATED);
      const entry = {
        organizationId: orgId,
        action: AUDIT_ACTIONS.SETTINGS_UPDATED,
        severity,
        actorType: (actor?.id ? 'USER' : 'SYSTEM') as 'USER' | 'SYSTEM',
        actorId: actor?.id ?? null,
        actorLabel: actor?.email ?? null,
        resourceType: 'orgSetting',
        detail: diff,
      };
      if (severity === 'CRITICAL') void this.audit.logNow(entry);
      else void this.audit.log(entry);
    }
    // Réponse renvoyée au client (PUT /admin/settings) : même vue masquée que la
    // lecture admin, jamais la lecture brute (secrets en clair + chiffrés `…Enc`).
    return this.getAllForAdmin(orgId);
  }

  /**
   * Validation des réglages `mcp.*`.
   *
   * ⚠️ `upsertMany` n'a **aucune allowlist de clés** : n'importe quelle clé
   * postée est persistée. Ce validateur est donc la seule chose qui empêche un
   * quota mal orthographié (`vaks_lst_projects`) d'être accepté sans rien
   * borner — un plafond qu'on croit posé et qui ne s'applique jamais.
   */
  private validateMcpSettings(values: Record<string, unknown>) {
    if ('mcp.confirmPolicy' in values && values['mcp.confirmPolicy'] != null) {
      const p = values['mcp.confirmPolicy'];
      if (p !== 'off' && p !== 'destructive' && p !== 'all_writes') {
        throw new BadRequestException(
          'mcp.confirmPolicy doit valoir "off", "destructive" ou "all_writes".',
        );
      }
    }
    if ('mcp.toolQuotas' in values && values['mcp.toolQuotas'] != null) {
      const raw = values['mcp.toolQuotas'];
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new BadRequestException('mcp.toolQuotas doit être un objet { "<tool>": nombre }.');
      }
      const normalized: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        // Accepte aussi les identifiants composites `tool:action` des tools
        // fusionnés (ex. `vaks_teams_manage:remove_member`).
        if (!/^(vaks_[a-z0-9_]{1,60}(:[a-z_]{1,30})?|\*)$/.test(k)) {
          throw new BadRequestException(
            `mcp.toolQuotas : clé invalide « ${k} » (attendu un nom de tool vaks_…, un composite vaks_…:action ou « * »).`,
          );
        }
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 100000) {
          throw new BadRequestException(
            `mcp.toolQuotas : valeur invalide pour « ${k} » (entier attendu entre 1 et 100000).`,
          );
        }
        normalized[k] = n;
      }
      // Persiste la forme normalisée (même parti pris que `agents.policies`).
      values['mcp.toolQuotas'] = normalized;
    }
  }
}

