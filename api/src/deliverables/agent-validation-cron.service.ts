import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { TenancyService } from '../tenancy/tenancy.service';
import { TenantConnectionService } from '../tenancy/tenant-connection.service';
import { TenantContext } from '../tenancy/tenant-context.service';
import { listTenantSlugs } from '../tenancy/tenant-db-name';

const TICK_MS = 5 * 60 * 1000; // 5 min

/**
 * Balayage des baux de validation expirés (phase D, §8.7). Un agent validateur
 * zombie (mort pendant la revue) voit son bail expirer : ce cron **libère** le
 * livrable (remet `validatorClaimedById/At/LeaseExpiresAt` à null) pour qu'il
 * retombe dans la file de validation. Filet déterministe côté serveur — pas de
 * gardien-du-gardien.
 *
 * Le `claimValidation` traite DÉJÀ un bail expiré comme disponible (OR sur
 * `validatorLeaseExpiresAt < now`) → ce cron n'est PAS requis pour la correction,
 * il assure l'hygiène (champs remis à zéro) + une trace d'audit. Idempotent →
 * pas de lock distribué ; énumère les bases tenant en pooled.
 */
@Injectable()
export class AgentValidationCronService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AgentValidationCronService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly tenancy: TenancyService,
    private readonly conn: TenantConnectionService,
    private readonly tenantCtx: TenantContext,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    setTimeout(() => void this.tick(), 4 * 60_000).unref();
    this.log.log('Agent validation lease sweeper armé (interval 5min).');
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.tenancy.mode === 'pooled') {
      for (const slug of await this.tenantSlugs()) {
        try {
          const client = this.conn.getClient({ id: slug, slug });
          await this.tenantCtx.run({ client, slug }, () => this.sweepCurrent(slug));
        } catch (err) {
          this.log.warn(`validation sweep tenant=${slug} failed: ${(err as Error).message}`);
        }
      }
    }
    await this.sweepCurrent(null);
  }

  private async sweepCurrent(slug: string | null): Promise<void> {
    const tag = slug ? ` tenant=${slug}` : '';
    try {
      const now = new Date();
      const expired = await this.prisma.deliverable.findMany({
        where: {
          reviewStatus: 'PENDING',
          validatorClaimedById: { not: null },
          validatorLeaseExpiresAt: { lt: now },
        },
        select: { id: true, organizationId: true, taskId: true, validatorClaimedById: true },
      });
      if (!expired.length) return;
      let released = 0;
      for (const e of expired) {
        // Libération CONDITIONNELLE (même claimant, bail toujours expiré) : avec
        // plusieurs répliques, ou si le validateur reprend le livrable entre la
        // lecture et l'écriture, un `updateMany` par id effacerait un bail tout
        // neuf et doublerait l'entrée d'audit. Seule l'instance qui libère
        // effectivement (count === 1) journalise.
        const res = await this.prisma.deliverable.updateMany({
          where: {
            id: e.id,
            reviewStatus: 'PENDING',
            validatorClaimedById: e.validatorClaimedById,
            validatorLeaseExpiresAt: { lt: now },
          },
          data: { validatorClaimedById: null, validatorClaimedAt: null, validatorLeaseExpiresAt: null },
        });
        if (res.count !== 1) continue;
        released++;
        void this.audit.log({
          organizationId: e.organizationId,
          action: 'agent.validation.lease_expired',
          severity: 'WARNING',
          actorType: 'SYSTEM',
          resourceType: 'deliverable',
          resourceId: e.id,
          detail: { taskId: e.taskId, previousValidatorId: e.validatorClaimedById },
        });
      }
      if (released) this.log.log(`validation sweep${tag}: ${released} bail(s) expiré(s) libéré(s)`);
    } catch (err) {
      this.log.warn(`validation sweep${tag} skipped: ${(err as Error).message}`);
    }
  }

  private async tenantSlugs(): Promise<string[]> {
    return listTenantSlugs(this.prisma, process.env.DATABASE_URL, 'vakspm');
  }
}
