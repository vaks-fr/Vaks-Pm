import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Permission, PERMISSIONS, permissionsForCapabilities } from '@vaks-pm/shared';
import { PERMISSIONS_KEY } from './require-permissions.decorator';
import { PROJECT_ACCESS_KEY, ProjectAccessSource } from './project-access.decorator';
import { RbacService } from './rbac.service';
import { ProjectAccessService } from './project-access.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly rbac: RbacService,
    private readonly access: ProjectAccessService,
  ) {}

  /**
   * Projet ciblé par la requête, pour évaluer le rôle PROJET de l'appelant.
   *
   *  - `params.projectId` (URL) ;
   *  - `body.<key>` UNIQUEMENT pour une route déclarant `fromProjectBody(key)` ;
   *  - le projet RÉEL d'une entité déclarée via `@ProjectAccess` (task / comment /
   *    dependency / attachment / allocation / timeEntry, en param, query ou body)
   *    → les routes par id (`/tasks/:taskId`, `/attachments/:id`…) tiennent
   *    enfin compte du rôle projet (un PM « Org Member » peut supprimer une
   *    tâche de SON projet ; un VIEWER y est plafonné). Résolu depuis la base,
   *    jamais affirmé par le client → pas de rejeu du piège body-projectId.
   *
   * Si les sources désignent des projets DIFFÉRENTS, aucun scope projet n'est
   * retenu (rôle org seul — conservateur) ; la ProjectAccessGuard contrôle
   * de toute façon l'appartenance à chacun.
   */
  private async resolveTargetProject(
    ctx: ExecutionContext,
    req: {
      params?: Record<string, unknown>;
      body?: Record<string, unknown>;
      query?: Record<string, unknown>;
    },
    orgId: string,
  ): Promise<string | undefined> {
    const p = req.params?.projectId;
    const paramPid = typeof p === 'string' && p ? p : undefined;
    let bodyPid: string | undefined;
    const entityPids = new Set<string>();

    const sources =
      this.reflector.getAllAndOverride<ProjectAccessSource[] | undefined>(PROJECT_ACCESS_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]) ?? [];
    for (const s of sources) {
      const bag = s.in === 'body' ? req.body : s.in === 'query' ? req.query : req.params;
      const raw = bag?.[s.key];
      if (typeof raw !== 'string' || !raw) continue;
      if (s.kind === 'project') {
        // projectId affirmé par le client : seulement l'URL (déjà lue) ou un
        // body explicitement déclaré — jamais la query.
        if (s.in === 'body') bodyPid ??= raw;
        continue;
      }
      if (!UUID_RE.test(raw)) continue;
      const pid = await this.access.resolveProjectId(orgId, s.kind, raw);
      if (pid) entityPids.add(pid);
    }
    // L'URL fait foi (prime sur un body déclaré), sauf si une entité ciblée
    // appartient à un AUTRE projet → aucun scope projet (rôle org seul).
    if (paramPid) {
      return [...entityPids].every((pid) => pid === paramPid) ? paramPid : undefined;
    }
    const candidates = new Set(entityPids);
    if (bodyPid) candidates.add(bodyPid);
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<Permission[]>(PERMISSIONS_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const req = ctx.switchToHttp().getRequest();
    const user = req.user;
    if (!user) throw new ForbiddenException('Non authentifié');

    // projectId / teamId : le scope projet/équipe des permissions est lu dans
    // les params d'URL. SÉCURITÉ — le body n'est honoré QUE si la route déclare
    // explicitement une source `@ProjectAccess(fromProjectBody(...))` : les
    // guards tournent avant le ValidationPipe et express.json parse aussi le
    // corps d'un DELETE, donc lire `req.body.projectId` partout permettait à un
    // PM du projet X d'emporter ses droits projet (task:delete, allocation:manage…)
    // sur une route visant une entité du projet Y en glissant `{"projectId": X}`.
    const projectId = await this.resolveTargetProject(ctx, req, user.orgId);
    const teamId = req.params?.teamId;

    // Jeton d'API : droits = scopes du jeton (ORG) ou RBAC du user ∩ scopes
    // (USER). On NE court-circuite PAS sur isAdmin si le jeton est restreint.
    if (user.viaApiToken) {
      let effective: Set<Permission>;
      if (user.isOrgToken) {
        effective = new Set<Permission>(user.tokenScopes ?? []);
      } else {
        const base = user.isAdmin
          ? new Set<Permission>(PERMISSIONS as readonly Permission[])
          : await this.rbac.getEffectivePermissions(user.userId, user.orgId, projectId, teamId);
        const scopes: Permission[] = user.tokenScopes ?? [];
        effective = scopes.length ? new Set([...base].filter((p) => scopes.includes(p))) : base;
        // Agent IA : droits = RBAC ∩ scopes ∩ permissions dérivées des
        // capabilities (dérivation vivante — jamais de hardcode par agent).
        // Un agent sans capability n'a AUCUN droit.
        if (user.actorKind === 'AGENT') {
          const capPerms = new Set(permissionsForCapabilities(user.capabilities ?? []));
          effective = new Set([...effective].filter((p) => capPerms.has(p)));
        }
      }
      if (!required.every((p) => effective.has(p))) {
        throw new ForbiddenException('Scope du jeton insuffisant');
      }
      return true;
    }

    if (user.isAdmin) return true;

    // Cache request-scoped : un même handler peut être traversé par plusieurs
    // guards/intercepteurs ; on évite les requêtes DB redondantes pour
    // (userId, orgId, projectId, teamId) sur la durée de la requête HTTP.
    const cacheKey = `${user.userId}|${user.orgId}|${projectId ?? ''}|${teamId ?? ''}`;
    const cache: Map<string, Set<Permission>> = (req._rbacPermCache ??= new Map());
    let effective = cache.get(cacheKey);
    if (!effective) {
      effective = await this.rbac.getEffectivePermissions(
        user.userId,
        user.orgId,
        projectId,
        teamId,
      );
      cache.set(cacheKey, effective);
    }

    const ok = required.every((p) => effective!.has(p));
    if (!ok) throw new ForbiddenException('Permission insuffisante');
    return true;
  }
}
