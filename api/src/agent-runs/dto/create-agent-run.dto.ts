import { IsInt, IsNumber, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';

/**
 * Bornes hautes d'un run déclaré : un agent ne peut pas épuiser un budget ni
 * fausser la facturation avec un coût/volume absurde (l'anti-triche
 * `detectAnomaly` ne voit que les coûts trop BAS). `AgentRun.cost` est un
 * Decimal(12,4) (< 1e8) et les tokens des Int (< 2^31).
 */
export const AGENT_RUN_MAX_TOKENS = 100_000_000;
export const AGENT_RUN_MAX_COST = 100_000;

/** Déclaration d'un run d'agent (coût réel). Un agent ne déclare que le sien. */
export class CreateAgentRunDto {
  @IsOptional()
  @IsUUID()
  taskId?: string;

  @IsOptional()
  @IsUUID()
  deliverableId?: string;

  @IsOptional()
  @IsString()
  @Length(0, 100)
  model?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AGENT_RUN_MAX_TOKENS)
  tokensIn?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AGENT_RUN_MAX_TOKENS)
  tokensOut?: number;

  /** Coût réel en € (devise org). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AGENT_RUN_MAX_COST)
  cost?: number;

  /**
   * Clé d'idempotence (optionnelle) : un retry avec la même clé met à jour le
   * run au lieu d'en créer un doublon (évite le double comptage du coût).
   */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  runKey?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  note?: string;
}
