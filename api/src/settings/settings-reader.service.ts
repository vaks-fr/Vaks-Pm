import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { TenantCryptoService } from '../common/crypto/tenant-crypto.service';
import type { EntraCredential } from '../common/entra/client-assertion';
import { SECRET_SETTINGS } from './secret-settings';

/** Langues d'interface supportées (axe distinct de la locale de formatage). */
const SUPPORTED_LANGUAGES = ['en', 'fr', 'it', 'de'];

/** Découpe une liste saisie (tableau ou texte séparé par espaces/virgules). */
export function tokenizeList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

/**
 * Lecture **seule** des réglages d'organisation (`OrgSetting`). Ne dépend que de
 * Prisma, du chiffrement tenant et de la config : n'importe quel module peut
 * l'injecter sans tirer le panneau admin (écriture, validation, audit, licence).
 * L'écriture reste dans `AdminSettingsService`.
 */
@Injectable()
export class SettingsReaderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCrypto: TenantCryptoService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Config résolue du provisioning Microsoft Teams (feature premium
   * `teams-provisioning`). Le **client secret** n'est PAS renvoyé ici : il vit
   * dans l'OrgSetting `teams.provisioning.clientSecretEnc`, **chiffré at-rest**
   * (AES-256-GCM, par tenant — cf. SECRET_SETTINGS) et se lit via
   * `getDecryptedSecret('teams.provisioning.clientSecret')`. (Il n'y a PAS de
   * secret Swarm `msgraph_client_secret` : cette piste v1 a été abandonnée.)
   */
  async getTeamsProvisioningConfig(orgId: string): Promise<TeamsProvisioningConfig> {
    const all = await this.getAll(orgId);
    const str = (k: string, d = '') => {
      const v = all[k];
      return typeof v === 'string' ? v.trim() : d;
    };
    const membership = String(all['teams.provisioning.membership'] ?? 'both');
    const visibility = String(all['teams.provisioning.visibility'] ?? 'private');
    return {
      enabled: all['teams.provisioning.enabled'] === true,
      tenantId: str('teams.provisioning.tenantId'),
      clientId: str('teams.provisioning.clientId'),
      namePattern: str('teams.provisioning.namePattern') || '[PROJECT] - {{project.name}}',
      channels: tokenizeList(all['teams.provisioning.channels']).slice(0, 20),
      channelLayout: String(all['teams.provisioning.channelLayout'] ?? 'post') === 'chat' ? 'chat' : 'post',
      visibility: visibility === 'public' ? 'public' : 'private',
      membership: ['assigned_teams', 'project_members', 'both'].includes(membership)
        ? (membership as TeamsProvisioningConfig['membership'])
        : 'both',
      removeOnLeave: all['teams.provisioning.removeOnLeave'] === true,
      archiveOnClose: all['teams.provisioning.archiveOnClose'] !== false,
    };
  }

  /**
   * Config du contexte documentaire SharePoint (lecture du drive de la team
   * provisionnée par les agents IA). Réutilise l'identité Graph du provisioning
   * Teams (`tenantId`/`clientId`/client secret). `identityMode` :
   *  - `read_all`         : l'app provisioning porte `Sites.Read.All` (lecture large
   *                         côté Graph, filtrage réel par vaks-pm) ;
   *  - `selected_granter` : app « lecteur » minimale (`Sites.Selected`) + l'app
   *                         provisioning (`Sites.FullControl.All`) pose le grant.
   */
  async getSharePointContextConfig(orgId: string): Promise<SharePointContextConfig> {
    const all = await this.getAll(orgId);
    const str = (k: string, d = '') => {
      const v = all[k];
      return typeof v === 'string' ? v.trim() : d;
    };
    const mode = String(all['teams.provisioning.sharepoint.identityMode'] ?? 'read_all');
    return {
      enabled: all['teams.provisioning.sharepointContext.enabled'] === true,
      identityMode: mode === 'selected_granter' ? 'selected_granter' : 'read_all',
      readerClientId: str('teams.provisioning.reader.clientId'),
    };
  }

  /**
   * Résout la credential Entra (secret OU certificat) d'une app registration
   * Graph. La **présence d'une clé privée** (+ empreinte) sous `<prefix>.privateKey`
   * fait basculer en `private_key_jwt` (secretless) ; à défaut on retombe sur le
   * client secret `<prefix>.clientSecret`. `prefix` = `teams.provisioning` ou
   * `teams.provisioning.reader`. Jette si une clé privée est posée sans empreinte.
   */
  async resolveGraphCredential(
    orgId: string,
    tenantId: string,
    clientId: string,
    prefix: 'teams.provisioning' | 'teams.provisioning.reader',
  ): Promise<EntraCredential> {
    const privateKeyPem = await this.getDecryptedSecret(orgId, `${prefix}.privateKey`);
    if (privateKeyPem) {
      const thumbprint = String((await this.getValue(orgId, `${prefix}.certThumbprint`)) ?? '').trim();
      if (!thumbprint) {
        throw new BadRequestException(
          `${prefix}.certThumbprint requis : renseignez l'empreinte du certificat Entra avec la clé privée.`,
        );
      }
      return { tenantId, clientId, authMethod: 'client_assertion', privateKeyPem, thumbprint };
    }
    const clientSecret = await this.getDecryptedSecret(orgId, `${prefix}.clientSecret`);
    return { tenantId, clientId, authMethod: 'client_secret', clientSecret };
  }

  /**
   * Contexte de LECTURE Google Drive, dérivé de la config de PROVISIONING
   * (`gdrive.provisioning.*`). Google Drive est `managedElsewhere` : la lecture
   * (scope `drive.readonly` ⊂ `drive`) réutilise l'identité qui a créé les Shared
   * Drives par projet — **aucun connecteur « Document source » séparé à
   * configurer**. Renvoie `config`/`secret` au format exact attendu par
   * `GoogleDriveProvider` (recompose le blob JSON `serviceAccountKey` en sa_key,
   * puisque le provisioning stocke email + clé PEM séparément).
   */
  async getGoogleDriveReadContext(
    orgId: string,
  ): Promise<{ enabled: boolean; hasCredential: boolean; config: Record<string, unknown>; secret: Record<string, string> }> {
    const all = await this.getAll(orgId);
    const str = (k: string) => (typeof all[k] === 'string' ? (all[k] as string).trim() : '');
    const enabled = all['gdrive.provisioning.enabled'] === true;
    const authMode = all['gdrive.provisioning.authMode'] === 'wif' ? 'wif' : 'sa_key';
    const subject = str('gdrive.provisioning.subjectEmail');
    const serviceAccountEmail = str('gdrive.provisioning.serviceAccountEmail');

    if (authMode === 'wif') {
      const wifSigningKey = await this.getDecryptedSecret(orgId, 'gdrive.provisioning.wifSigningKey');
      return {
        enabled,
        hasCredential: !!(wifSigningKey && serviceAccountEmail && subject),
        config: {
          authMode: 'wif',
          serviceAccountEmail,
          impersonateSubject: subject,
          wifAudience: str('gdrive.provisioning.wifAudience'),
          wifIssuer: str('gdrive.provisioning.wifIssuer'),
          wifKeyId: str('gdrive.provisioning.wifKeyId'),
        },
        secret: wifSigningKey ? { wifSigningKey } : {},
      };
    }

    // sa_key : recompose le JSON `{ client_email, private_key }` attendu par le provider.
    const privateKeyPem = await this.getDecryptedSecret(orgId, 'gdrive.provisioning.privateKey');
    const serviceAccountKey =
      privateKeyPem && serviceAccountEmail
        ? JSON.stringify({ client_email: serviceAccountEmail, private_key: privateKeyPem })
        : '';
    return {
      enabled,
      hasCredential: !!serviceAccountKey,
      config: { authMode: 'sa_key', impersonateSubject: subject },
      secret: serviceAccountKey ? { serviceAccountKey } : {},
    };
  }

  /**
   * Config de l'alerte brute-force (journal d'audit) : N échecs de login sur
   * un même compte en X minutes → email admins + webhook `audit.alert`.
   * Activée par défaut (sécurité opt-out).
   */
  async getAuditAlertLoginFailures(
    orgId: string,
  ): Promise<{ enabled: boolean; threshold: number; windowMinutes: number }> {
    const all = await this.getAll(orgId);
    const enabled = all['audit.alerts.loginFailures.enabled'] !== false;
    const t = Number(all['audit.alerts.loginFailures.threshold']);
    const w = Number(all['audit.alerts.loginFailures.windowMinutes']);
    return {
      enabled,
      threshold: Number.isInteger(t) && t >= 3 && t <= 50 ? t : 5,
      windowMinutes: Number.isInteger(w) && w >= 1 && w <= 120 ? w : 10,
    };
  }

  /** Config de l'export facturation planifié. */
  async getBillingExportSchedule(orgId: string): Promise<{
    enabled: boolean;
    frequency: 'weekly' | 'monthly';
    weekDay: number;   // 1=Lun … 7=Dim
    monthDay: number;  // 1–28
    hour: number;      // 0–23 UTC
    format: 'csv' | 'xlsx';
    recipients: string[];
  }> {
    const all = await this.getAll(orgId);
    const freq = String(all['billing.export.frequency'] ?? 'monthly');
    const weekDay = Math.max(1, Math.min(7, Number(all['billing.export.weekDay']) || 1));
    const monthDay = Math.max(1, Math.min(28, Number(all['billing.export.monthDay']) || 1));
    const hour = Math.max(0, Math.min(23, Number(all['billing.export.hour']) || 7));
    const rawRec = String(all['billing.export.recipients'] ?? '');
    const recipients = rawRec.split(',').map((e) => e.trim()).filter((e) => e.includes('@'));
    return {
      enabled: all['billing.export.enabled'] === true,
      frequency: freq === 'weekly' ? 'weekly' : 'monthly',
      weekDay,
      monthDay,
      hour,
      format: all['billing.export.format'] === 'csv' ? 'csv' : 'xlsx',
      recipients,
    };
  }

  /** Rétention du journal d'audit en jours (clamp 30–3650, défaut 365). */
  async getAuditRetentionDays(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'audit.retentionDays');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 30 && n <= 3650) return Math.floor(n);
    return 365;
  }

  /**
   * Auto-purge des enregistrements soft-deleted activée ? (Data Management)
   * Défaut : **`false`** (OFF) — rien n'est jamais effacé automatiquement tant
   * qu'un admin n'active pas explicitement l'option (produit auto-hébergé :
   * la suppression définitive automatique est un opt-in). Le bouton manuel
   * « Purge now » reste toujours disponible.
   */
  async getAutoPurgeEnabled(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'autoPurge');
    return v === true;
  }

  /**
   * Délai de grâce avant qu'un enregistrement soft-deleted soit définitivement
   * effacé par le cron d'auto-purge. Stocké en **années** dans `OrgSetting`
   * (borné 1–30, défaut 10) ; renvoyé en **jours** pour le calcul du cutoff.
   * N'affecte QUE l'auto-purge — la purge manuelle ignore ce délai.
   */
  async getPurgeAfterDays(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'purgeAfter');
    const years = typeof v === 'number' ? v : parseInt(String(v), 10);
    const y = Number.isFinite(years) && years >= 1 && years <= 30 ? Math.floor(years) : 10;
    return y * 365;
  }

  /** Retourne tous les settings sous forme d'objet `{ key: value }`. Inclut les
   *  valeurs chiffrées `…Enc` — usage **interne** uniquement (accessors). Pour
   *  une lecture exposée à l'admin, utiliser `getAllForAdmin`. */
  async getAll(orgId: string): Promise<Record<string, unknown>> {
    const rows = await this.prisma.orgSetting.findMany({
      where: { organizationId: orgId },
    });
    const out: Record<string, unknown> = {};
    for (const r of rows) out[r.key] = r.value as unknown;
    return out;
  }

  /**
   * URL(s) MCP **publiques**, dérivées du déploiement (jamais saisies par
   * l'admin) : `TENANCY_MCP_DOMAINS` déclaré côté infra (`infra/cluster.json`
   * → `mcp.publicDomains`), combiné au slug de l'org en mode `pooled` (une
   * valeur de config couvre tous les tenants, cf. `TenancyService.slugFromMcpHost`)
   * ou utilisé tel quel en mode `dedicated` (une seule org, pas de slug — le
   * Host n'est de toute façon jamais utilisé pour résoudre le tenant dans ce
   * mode, `TenancyService.resolveFromHost` court-circuite avant). Vide si rien
   * n'est déclaré : c'est le cas normal (MCP publié sur le même domaine que
   * l'app, ou pas de passerelle DMZ du tout) — le front retombe alors sur
   * `window.location.origin`.
   */
  async getMcpPublicUrls(orgId: string): Promise<string[]> {
    const deployment = this.config.get('deployment') as
      | { mode?: 'dedicated' | 'pooled'; mcpDomains?: string[] }
      | undefined;
    const domains = deployment?.mcpDomains ?? [];
    if (!domains.length) return [];
    if (deployment?.mode !== 'pooled') {
      return domains.map((d) => `https://${d}/mcp`);
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { slug: true },
    });
    if (!org?.slug) return [];
    return domains.map((d) => `https://${org.slug}.${d}/mcp`);
  }

  /** Déchiffre un secret stocké at-rest (ex. client secret Graph). Renvoie `''`
   *  si non configuré. Usage interne (provisioning worker). */
  async getDecryptedSecret(orgId: string, plainKey: string): Promise<string> {
    const spec = SECRET_SETTINGS.find((s) => s.plainKey === plainKey);
    if (!spec) return '';
    const v = await this.getValue(orgId, spec.encKey);
    if (typeof v !== 'string' || !v) return '';
    try {
      return await this.tenantCrypto.decrypt(orgId, v);
    } catch {
      return '';
    }
  }

  /**
   * Locale par défaut de l'organisation (BCP47). Sert notamment au parsing
   * des dates dans les imports CSV. Valeurs reconnues :
   *   en-GB, en-US, fr-FR, de-DE, es-ES
   * Défaut : en-GB (format DD/MM/YYYY).
   */
  async getDefaultLocale(orgId: string): Promise<string> {
    const v = await this.getValue(orgId, 'locale');
    const allowed = ['en-GB', 'en-US', 'fr-FR', 'de-DE', 'es-ES'];
    if (typeof v === 'string' && allowed.includes(v)) return v;
    return 'en-GB';
  }

  /**
   * Langue d'INTERFACE par défaut de l'org ('en'|'fr'|'it'|'de'). Distincte de
   * `locale` (formatage dates/nombres). Stockée sous `i18n.defaultLanguage`.
   * Défaut : dérivée de la locale (`fr-FR` → `fr`), sinon `en`.
   */
  async getDefaultLanguage(orgId: string): Promise<string> {
    const v = await this.getValue(orgId, 'i18n.defaultLanguage');
    if (typeof v === 'string' && SUPPORTED_LANGUAGES.includes(v)) return v;
    const locale = await this.getValue(orgId, 'locale');
    if (typeof locale === 'string') {
      const sub = locale.toLowerCase().split('-')[0];
      if (SUPPORTED_LANGUAGES.includes(sub)) return sub;
    }
    return 'en';
  }

  /**
   * Langues d'interface activées (sous-ensemble des supportées) — pilote les
   * options du sélecteur de langue. Stockée sous `i18n.enabledLanguages`.
   * Défaut : toutes les langues supportées.
   */
  async getEnabledLanguages(orgId: string): Promise<string[]> {
    const v = await this.getValue(orgId, 'i18n.enabledLanguages');
    if (Array.isArray(v)) {
      const list = v.filter((x): x is string => typeof x === 'string' && SUPPORTED_LANGUAGES.includes(x));
      if (list.length) return [...new Set(list)];
    }
    return [...SUPPORTED_LANGUAGES];
  }

  /**
   * Idle timeout des sessions, en minutes. **Aligné sur le défaut de l'UI**
   * (`admin-schema.ts` → `sessionTimeout: 60`) : si l'admin n'a jamais édité le
   * réglage, la clé n'existe pas en DB (l'AdminPanel n'envoie que les valeurs
   * modifiées) — la valeur affichée (60) doit malgré tout faire foi côté
   * serveur, sinon le logout par inactivité ne se déclenche jamais.
   *
   * Une valeur **explicite** 0 désactive le timeout. Bornée [0, 1440] comme l'UI.
   */
  async getSessionIdleTimeoutMinutes(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'sessionTimeout');
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return Math.min(1440, Math.floor(v));
    }
    return 60; // défaut produit (la clé absente = jamais sauvegardée, pas "désactivé").
  }

  /**
   * Devise de l'organisation (code ISO 4217, ex. `EUR`, `USD`, `GBP`). Sert au
   * formatage de tous les montants finance (budget, taux, coûts). Défaut `EUR`.
   * Stocké sous la clé `finance.currency`.
   */
  async getCurrency(orgId: string): Promise<string> {
    const v = await this.getValue(orgId, 'finance.currency');
    if (typeof v === 'string' && /^[A-Z]{3}$/.test(v)) return v;
    return 'EUR';
  }

  /**
   * Mois de début d'exercice fiscal (1 = janvier … 12 = décembre). Défaut 1.
   * Stocké sous la clé `finance.fiscalYearStartMonth`. Sert aux filtres période
   * (trimestre / semestre / exercice) de la finance globale.
   */
  async getFiscalYearStartMonth(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'finance.fiscalYearStartMonth');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 12) return Math.floor(n);
    return 1;
  }

  /**
   * URL publique du logo de l'org (setting `org.logoUrl`, alimenté par
   * l'upload de branding). Chaîne vide si aucun logo custom n'est configuré
   * — l'UI retombe alors sur le BrandMark Vaks. Exposé dans `/settings/public`
   * et `/public/branding/org` pour que la sidebar et l'écran de login
   * affichent le logo client (parité avec les emails).
   */
  async getOrgLogoUrl(orgId: string): Promise<string> {
    const v = await this.getValue(orgId, 'org.logoUrl');
    return typeof v === 'string' ? v.trim() : '';
  }

  /** Accesseurs typés pour les settings consommés par d'autres modules. */
  async getHoursPerDay(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'hoursPerDay');
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    if (Number.isFinite(n) && n > 0) return n;
    return 8; // défaut codé en dur si la clé n'a pas été initialisée.
  }

  /**
   * Premier jour de la semaine pour l'affichage (timeline / workload).
   * Stocké comme 'Monday' | 'Sunday' (legacy strings du schéma UI), exposé
   * normalisé en 'monday' | 'sunday'.
   */
  async getWeekStart(orgId: string): Promise<'monday' | 'sunday'> {
    const v = await this.getValue(orgId, 'weekStart');
    if (typeof v === 'string' && v.toLowerCase() === 'sunday') return 'sunday';
    return 'monday';
  }

  /**
   * Curseur de concentration de l'auto-plan (Lot 2.2, AUTOPLAN_IMPROVEMENTS.md
   * §2.2) : défaut org, surchargeable par run (`AutoplanRequestDto.concentration`).
   * Stocké sous la clé `autoplan.concentration`. Défaut `balanced` (comportement
   * du lot 1b) si non initialisée.
   */
  async getAutoplanConcentration(orgId: string): Promise<'focus' | 'balanced' | 'spread'> {
    const v = await this.getValue(orgId, 'autoplan.concentration');
    if (v === 'focus' || v === 'balanced' || v === 'spread') return v;
    return 'balanced';
  }

  /**
   * Mode de journalisation forensic des lectures (`OrgSetting audit.logReads`,
   * cf. `AuditLogInterceptor`). Défaut `off` (comportement historique : seules
   * les mutations sont auditées).
   */
  async getAuditLogReadsMode(orgId: string): Promise<'off' | 'agents' | 'all'> {
    const v = await this.getValue(orgId, 'audit.logReads');
    if (v === 'agents' || v === 'all') return v;
    return 'off';
  }

  /** Retourne 7 booléens [mon..sun]. Défaut Mon-Fri. */
  async getDefaultWorkDays(orgId: string): Promise<boolean[]> {
    const v = await this.getValue(orgId, 'defaultWorkDays');
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return [
        bool(o.mon, true),
        bool(o.tue, true),
        bool(o.wed, true),
        bool(o.thu, true),
        bool(o.fri, true),
        bool(o.sat, false),
        bool(o.sun, false),
      ];
    }
    return [true, true, true, true, true, false, false];
  }

  /**
   * Lit la policy de création d'un type de projet (billable / non-billable).
   * Clés stockées :
   *   - `projectCreation.billable`    → { mode, roleKeys[], teamIds[] }
   *   - `projectCreation.nonBillable` → idem
   * Mode :
   *   - 'everyone' : tout user authentifié peut créer ce type de projet.
   *   - 'roles'    : seuls les users dont le rôle org est dans roleKeys[].
   *   - 'teams'    : seuls les users membres d'une équipe de teamIds[] et
   *                  dont l'override `User.canCreateNonBillableProject` (ou
   *                  `Team.canCreateNonBillableProject` pour mode billable)
   *                  est résolu à true.
   * Défaut si non initialisée :
   *   - billable    : 'roles' avec ['ORG_ADMIN','PORTFOLIO_MANAGER']
   *   - nonBillable : 'everyone'
   */
  async getProjectCreationPolicy(
    orgId: string,
    kind: 'billable' | 'nonBillable',
  ): Promise<ProjectCreationPolicy> {
    const key = kind === 'billable' ? 'projectCreation.billable' : 'projectCreation.nonBillable';
    const v = await this.getValue(orgId, key);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const mode = ['everyone', 'roles', 'teams'].includes(String(o.mode))
        ? (String(o.mode) as ProjectCreationPolicyMode)
        : (kind === 'billable' ? 'roles' : 'everyone');
      const roleKeys = Array.isArray(o.roleKeys)
        ? (o.roleKeys.filter((k) => typeof k === 'string') as string[])
        : [];
      const teamIds = Array.isArray(o.teamIds)
        ? (o.teamIds.filter((k) => typeof k === 'string') as string[])
        : [];
      return { mode, roleKeys, teamIds };
    }
    return kind === 'billable'
      ? { mode: 'roles', roleKeys: ['ORG_ADMIN', 'PORTFOLIO_MANAGER'], teamIds: [] }
      : { mode: 'everyone', roleKeys: [], teamIds: [] };
  }

  /**
   * Niveau max autorisé sur un UserSkill (1..maxLevel). Stocké sous la clé
   * `skills.maxLevel`. Borné [1, 100] côté serveur ; défaut 10 si absent.
   */
  async getSkillsMaxLevel(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'skills.maxLevel');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 100) return Math.floor(n);
    return 10;
  }

  /**
   * Si vrai, un utilisateur peut éditer ses propres skills. Sinon, seuls
   * les Org Admins et les Team Leads des équipes de l'user peuvent le faire.
   * Défaut : false (politique restrictive — l'admin assume).
   */
  async getSkillsSelfEditEnabled(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'skills.selfEditEnabled');
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return false;
  }

  /**
   * Qui peut créer / renommer / supprimer un skill du catalogue org.
   * Cumulatif (chaque niveau inclut tous les précédents) :
   *   - 'admin'             : Org Admins uniquement
   *   - 'portfolio_manager' : + rôle PORTFOLIO_MANAGER
   *   - 'team_lead'         : + leads d'au moins une équipe (défaut)
   *   - 'everyone'          : tout utilisateur authentifié
   *
   * Défaut = 'team_lead' : la gestion du catalogue de compétences est
   * déléguée aux leads d'équipe ; l'Org Admin se réserve l'organisationnel.
   */
  async getSkillsCatalogWriteMode(orgId: string): Promise<SkillsCatalogWriteMode> {
    const v = await this.getValue(orgId, 'skills.catalogWriteMode');
    if (
      v === 'admin' ||
      v === 'portfolio_manager' ||
      v === 'team_lead' ||
      v === 'everyone'
    )
      return v;
    return 'team_lead';
  }

  /**
   * Qui peut créer/éditer/supprimer une définition de champ personnalisé.
   * Mêmes 4 modes que le catalogue skills ; défaut `admin` (plus restrictif que
   * skills : un champ custom structure le modèle de données, pas juste un tag).
   */
  async getCustomFieldsWriteMode(orgId: string): Promise<SkillsCatalogWriteMode> {
    const v = await this.getValue(orgId, 'customFields.writeMode');
    if (v === 'admin' || v === 'portfolio_manager' || v === 'team_lead' || v === 'everyone') return v;
    return 'admin';
  }

  /** Qui peut gérer les sous-statuts (Custom Status). Mêmes modes que les
   *  champs personnalisés, défaut `admin`. */
  async getCustomStatusesWriteMode(orgId: string): Promise<SkillsCatalogWriteMode> {
    const v = await this.getValue(orgId, 'customStatuses.writeMode');
    if (v === 'admin' || v === 'portfolio_manager' || v === 'team_lead' || v === 'everyone') return v;
    return 'admin';
  }

  // ---------- Skills lifecycle (auto-bump à la clôture + decay annuel) ----------

  /**
   * À la clôture d'un projet (`status` → COMPLETED), monte d'autant de niveaux
   * les UserSkill des participants sur les ProjectSkill du projet. Défaut true
   * — c'est la principale fonction métier qui rend Skills utile en ESN
   * (l'historique de compétences se construit naturellement).
   */
  async getSkillsAutoBumpEnabled(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'skills.autoBumpOnProjectClose');
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return true;
  }

  /** Niveaux ajoutés par participant à la clôture (capé par maxLevel). Défaut 1. */
  async getSkillsAutoBumpDelta(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'skills.autoBumpDelta');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 10) return Math.floor(n);
    return 1;
  }

  /**
   * Si vrai, un cron quotidien décrémente les UserSkill non touchés depuis
   * `skills.decayPeriodDays`. Modélise l'oubli / la perte de pratique. Défaut
   * false — option opt-in (peut sembler punitif si l'utilisateur ne l'attend
   * pas).
   */
  async getSkillsDecayEnabled(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'skills.decayEnabled');
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return false;
  }

  /** Période d'inactivité au bout de laquelle on décrémente. Défaut 365 jours. */
  async getSkillsDecayPeriodDays(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'skills.decayPeriodDays');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 30 && n <= 3650) return Math.floor(n);
    return 365;
  }

  /** Combien de niveaux retirer à chaque période. Défaut 1. */
  async getSkillsDecayDelta(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'skills.decayDelta');
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 10) return Math.floor(n);
    return 1;
  }

  /**
   * Grille de référence des niveaux : `[{ level, label }]` triée par level
   * croissant. Affichée sous le slider de niveau pour donner une sémantique
   * partagée à 1/3/5/7/… (ex. 1=Découverte, 3=Autonome, 5=Senior, 7=Expert).
   * Vide par défaut → l'UI tombe sur les nombres bruts.
   */
  async getSkillsLevelScale(
    orgId: string,
  ): Promise<Array<{ level: number; label: string }>> {
    const v = await this.getValue(orgId, 'skills.levelScale');
    if (!Array.isArray(v)) return [];
    const out: Array<{ level: number; label: string }> = [];
    for (const it of v) {
      if (!it || typeof it !== 'object') continue;
      const lvl = (it as { level: unknown }).level;
      const lbl = (it as { label: unknown }).label;
      const n = typeof lvl === 'number' ? lvl : parseInt(String(lvl), 10);
      if (Number.isFinite(n) && n >= 1 && typeof lbl === 'string' && lbl.trim()) {
        out.push({ level: Math.floor(n), label: lbl.trim() });
      }
    }
    return out.sort((a, b) => a.level - b.level);
  }

  /**
   * Mode de saisie du niveau de skill dans l'UI :
   *   - 'number' : input/stepper numérique 1..maxLevel (défaut, historique).
   *   - 'scale'  : dropdown des libellés de la grille (Découverte/Autonome/…).
   *                Le chiffre stocké en base reste celui du palier choisi, mais
   *                il n'est plus exposé à l'utilisateur — il choisit un palier.
   *                Fallback silencieux en 'number' si la grille est vide.
   * S'applique au niveau requis sur tâche (TaskDetail) ET au niveau d'un
   * UserSkill dans le dialog équipe.
   */
  async getSkillsLevelInputMode(orgId: string): Promise<'number' | 'scale'> {
    const v = await this.getValue(orgId, 'skills.levelInputMode');
    return v === 'scale' ? 'scale' : 'number';
  }

  // ---------- Webhooks (gouvernance) ----------

  /**
   * Qui peut créer/gérer des webhooks (au-delà de l'Org Admin, qui peut
   * toujours) :
   *   - 'admin'             : Org Admin uniquement.
   *   - 'portfolio_manager' : + rôle PORTFOLIO_MANAGER.
   *   - 'project_manager'   : + PROJECT_MANAGER sur SON projet / lead sur SON
   *                           équipe (self-service encadré, défaut).
   *
   * Défaut = 'project_manager' : un PM branche son projet à son canal Teams en
   * autonomie, sans pouvoir toucher les webhooks ORG (réservés à l'admin).
   */
  async getWebhookManagePolicy(orgId: string): Promise<WebhookManagePolicy> {
    const v = await this.getValue(orgId, 'webhooks.managePolicy');
    if (v === 'admin' || v === 'portfolio_manager' || v === 'project_manager') return v;
    return 'project_manager';
  }

  /**
   * Allowlist de domaines autorisés comme cible de webhook (ex.
   * ['webhook.office.com', 'hooks.slack.com']). Vide = tout hôte public
   * autorisé (la protection anti-SSRF reste appliquée dans tous les cas). Un
   * sous-domaine matche si l'hôte est égal OU se termine par `.<domaine>`.
   */
  async getWebhookDomainAllowlist(orgId: string): Promise<string[]> {
    const v = await this.getValue(orgId, 'webhooks.domainAllowlist');
    const raw = Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v.split(/[\s,]+/)
        : [];
    return raw
      .map((d) => String(d).trim().toLowerCase().replace(/^\*\./, ''))
      .filter(Boolean);
  }

  /**
   * Allowlist de tenants **Entra ID** (Azure AD), par GUID. Quand non vide, un
   * webhook ciblant un Incoming Webhook Teams (`*.webhook.office.com`) n'est
   * accepté que si le GUID de tenant porté par l'URL (`…@<tenantId>/…`) est dans
   * la liste. Anti-dataleak : empêche d'envoyer vers le Teams d'un locataire
   * Microsoft non autorisé. Les entrées non-GUID sont ignorées.
   */
  async getWebhookEntraTenantAllowlist(orgId: string): Promise<string[]> {
    const v = await this.getValue(orgId, 'webhooks.entraTenantAllowlist');
    const raw = Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v.split(/[\s,]+/)
        : [];
    const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    return raw
      .map((d) => String(d).trim().toLowerCase())
      .filter((d) => GUID.test(d));
  }

  /**
   * CIDR internes approuvés pour les callbacks de nudge agent (mode on-prem).
   * Format "X.X.X.X/XX" (v4/v6). Vide = aucun → anti-SSRF strict. N'a d'effet que
   * si le double-gate est actif (déploiement `dedicated` ou
   * `ALLOW_INTERNAL_NUDGE_CALLBACKS=true`) — gate évalué dans `AgentNudgeService`.
   */
  async getInternalNudgeCidrs(orgId: string): Promise<string[]> {
    const v = await this.getValue(orgId, 'nudge.internalCallbackCidrs');
    const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : [];
    return raw.map((d) => String(d).trim()).filter(Boolean);
  }

  /**
   * Gate de capacité du nudge (AGENT_NUDGE_CAPACITY.md) — **ON par défaut**.
   *
   * Interrupteur de sûreté : le gate change le comportement de réveil de tous
   * les agents, et une dérive silencieuse (réservations qui fuient, `room`
   * coincé à 0) serait invisible de l'extérieur. Le passer à `false` restaure le
   * comportement d'avant (un nudge par événement, sans plafond).
   */
  async getNudgeCapacityGating(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'agents.nudge.capacityGating');
    return v === undefined || v === null ? true : v === true || v === 'true';
  }

  /**
   * Plafond de réveils simultanés par agent (0 = pas de plafond explicite, on
   * retombe sur `DEFAULT_FANOUT_CAP`).
   *
   * Repli si le provider **sérialise** ses runs (concurrency control d'un
   * trigger Logic Apps / Power Automate) : à 1, on revient à un réveil à la fois
   * sans rien redéployer.
   */
  async getNudgeMaxParallel(orgId: string): Promise<number> {
    const v = await this.getValue(orgId, 'agents.nudge.maxParallel');
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 50) : 0;
  }

  // ---------- MCP (connecteur IA, phase 11) ----------

  /**
   * Connecteur MCP activé pour l'org. **Opt-in strict** : désactivé par défaut.
   * Tant que l'admin n'a pas explicitement basculé ce réglage, la façade OAuth
   * refuse d'émettre un jeton MCP (cf. `OAuthService.consent`) — l'IA ne peut
   * donc rien faire, quel que soit le client branché. Réglage **par tenant**
   * (clé `OrgSetting` isolée dans la base du tenant).
   */
  async getMcpEnabled(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'mcp.enabled');
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === 1 || v === '1';
  }

  /**
   * Si vrai, les jetons MCP se voient accorder les scopes d'écriture (bornés par
   * le RBAC de l'utilisateur). Défaut false — lecture seule. Consommé par
   * `OAuthService.computeScopes`.
   */
  async getMcpAllowWrites(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'mcp.allowWrites');
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === 1 || v === '1';
  }

  async getMcpAllowFinance(orgId: string): Promise<boolean> {
    const v = await this.getValue(orgId, 'mcp.allowFinance');
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === 1 || v === '1';
  }

  /**
   * Qui peut se créer un PAT (`POST /me/api-tokens`) : `everyone` (défaut),
   * `admins_only` ou `disabled`. Ne gouverne que la création en libre-service :
   * clés org, jetons d'agent et émission OAuth interne ne sont pas concernés.
   * Valeur inconnue → `everyone` (défaut historique, pas de lock-out surprise).
   */
  async getApiTokenSelfServicePolicy(orgId: string): Promise<'everyone' | 'admins_only' | 'disabled'> {
    const v = await this.getValue(orgId, 'apiTokens.selfServicePolicy');
    return v === 'admins_only' || v === 'disabled' ? v : 'everyone';
  }

  /**
   * Politique de confirmation des actions MCP destructrices.
   *
   * ⚠️ Défaut **`destructive`**, et non `off` comme les autres réglages MCP
   * (`mcp.enabled`, `mcp.allowWrites` sont en opt-in strict). La distinction est
   * volontaire : ceux-là gatent une **capacité** — l'opt-in strict est le bon
   * réflexe — tandis que celui-ci est un **garde-fou**, et un garde-fou livré
   * éteint est un garde-fou que personne n'a. Le pire cas est un aller-retour
   * supplémentaire et un message lisible, pas un échec.
   */
  async getMcpConfirmPolicy(orgId: string): Promise<'off' | 'destructive' | 'all_writes'> {
    const v = await this.getValue(orgId, 'mcp.confirmPolicy');
    return v === 'off' || v === 'destructive' || v === 'all_writes' ? v : 'destructive';
  }

  /**
   * Quotas d'appel **par tool MCP**, en appels/minute : `{ "<tool>": n, "*": n }`.
   * `*` sert de défaut pour les tools non listés. Vide = aucun plafond (seul le
   * palier par jeton d'`ApiThrottlerGuard` s'applique alors).
   */
  async getMcpToolQuotas(orgId: string): Promise<Record<string, number>> {
    const v = await this.getValue(orgId, 'mcp.toolQuotas');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0) out[k] = n;
    }
    return out;
  }

  async getValue(orgId: string, key: string): Promise<unknown> {
    const row = await this.prisma.orgSetting.findUnique({
      where: { organizationId_key: { organizationId: orgId, key } },
    });
    return row?.value;
  }
}

export type SkillsCatalogWriteMode =
  | 'admin'
  | 'portfolio_manager'
  | 'team_lead'
  | 'everyone';

export type WebhookManagePolicy = 'admin' | 'portfolio_manager' | 'project_manager';

export type ProjectCreationPolicyMode = 'everyone' | 'roles' | 'teams';
export interface ProjectCreationPolicy {
  mode: ProjectCreationPolicyMode;
  roleKeys: string[];
  teamIds: string[];
}

/** Config résolue du provisioning Microsoft Teams (secret exclu — Swarm). */
export interface TeamsProvisioningConfig {
  enabled: boolean;
  tenantId: string;
  clientId: string;
  namePattern: string;
  channels: string[];
  /** Disposition des channels créés : `post` = Publications, `chat` = Fils de discussion. */
  channelLayout: 'post' | 'chat';
  visibility: 'private' | 'public';
  membership: 'assigned_teams' | 'project_members' | 'both';
  removeOnLeave: boolean;
  archiveOnClose: boolean;
}

/** Config du contexte documentaire SharePoint (agents IA). */
export interface SharePointContextConfig {
  enabled: boolean;
  identityMode: 'read_all' | 'selected_granter';
  readerClientId: string;
}

function bool(v: unknown, def: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return def;
}
