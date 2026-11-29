import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Permission } from '@vaks-pm/shared';

/**
 * Écritures de contenu projet plafonnées par le rôle projet explicite
 * (cf. {@link RbacService.getEffectivePermissions}). `time:log` n'en fait
 * volontairement PAS partie : un viewer d'un projet facturable continue de
 * pouvoir saisir son temps (règle « view + log time »).
 */
export const PROJECT_ROLE_CAPPED: readonly Permission[] = [
  'task:create',
  'task:update',
  'task:delete',
  'task:review',
  'comment:create',
  'attachment:manage',
] as Permission[];

@Injectable()
export class RbacService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Permissions effectives d'un utilisateur, en combinant son rôle
   * d'organisation et (si fourni) son rôle sur le projet ciblé.
   * Un admin global a toutes les permissions (géré en amont par le guard).
   */
  async getEffectivePermissions(
    userId: string,
    orgId: string,
    projectId?: string,
    teamId?: string,
  ): Promise<Set<Permission>> {
    const perms = new Set<Permission>();

    const membership = await this.prisma.membership.findFirst({
      where: { organizationId: orgId, userId },
      include: { role: true },
    });
    if (membership) {
      for (const p of membership.role.permissions) perms.add(p as Permission);
      // Grant orthogonal « AI administrator » : empilable par-dessus n'importe
      // quel rôle org (un seul rôle org par user), accorde la gestion des agents
      // IA au niveau org. Même mécanisme que le grant lead d'équipe ci-dessous.
      if (membership.isAgentAdmin) perms.add('agent:manage' as Permission);
    }

    if (projectId) {
      // Permissions des rôles projet explicites (direct + hérités d'équipe).
      // `null` = aucun rôle projet explicite sur ce projet.
      let projectRolePerms: Set<Permission> | null = null;

      const pm = await this.prisma.projectMember.findFirst({
        where: { projectId, userId },
        include: { role: true },
      });
      if (pm) {
        projectRolePerms = new Set<Permission>();
        for (const p of pm.role.permissions) projectRolePerms.add(p as Permission);
      }

      // Rôle hérité d'une équipe assignée au projet (ProjectTeam.roleId) : tout
      // membre d'une équipe affectée gagne le niveau d'accès posé sur le lien.
      // Additif avec un éventuel rôle direct ci-dessus (le plus permissif gagne).
      const teamLinks = await this.prisma.projectTeam.findMany({
        where: {
          projectId,
          roleId: { not: null },
          team: { members: { some: { userId } } },
        },
        include: { role: true },
      });
      for (const link of teamLinks) {
        if (!link.role) continue;
        projectRolePerms ??= new Set<Permission>();
        for (const p of link.role.permissions) projectRolePerms.add(p as Permission);
      }

      if (projectRolePerms) {
        for (const p of projectRolePerms) perms.add(p);
        // SÉCURITÉ — le rôle projet est un PLAFOND pour les écritures de contenu
        // projet d'un rôle org non-manager. Sans ça, un ORG_MEMBER (qui porte
        // task:update / comment:create / attachment:manage au niveau org) posé
        // VIEWER/GUEST sur un projet gardait ces droits via son rôle org : le rôle
        // projet restrictif n'avait aucun effet. Les rôles org manager (porteurs
        // de task:delete : ORG_ADMIN, PORTFOLIO_MANAGER, TEAM_MANAGER) gardent la
        // main sur tous les projets — ce plafond ne les concerne pas.
        const orgIsManager = !!membership?.role.permissions.includes('task:delete');
        if (!orgIsManager) {
          for (const p of PROJECT_ROLE_CAPPED) {
            if (!projectRolePerms.has(p)) perms.delete(p);
          }
        }
      }
    }

    // Grant team-scopé : le lead de l'équipe ciblée peut gérer l'équipe et ses
    // membres (mais PAS la créer/supprimer — réservé à team:create/team:delete).
    if (teamId) {
      const lead = await this.prisma.teamMember.findFirst({
        where: { teamId, userId, isLead: true, team: { organizationId: orgId, deletedAt: null } },
        select: { teamId: true },
      });
      if (lead) perms.add('team:manage_members' as Permission);
    }

    return perms;
  }
}
