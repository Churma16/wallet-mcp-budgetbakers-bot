import { applicationLogger } from '../../lib/logger.js';

export enum AiModelRoutingStrategy {
  FALLBACK = 'fallback',
  ROUND_ROBIN = 'round-robin',
}

export interface ModelRoutingStrategy {
  readonly strategy: AiModelRoutingStrategy;
  orderCandidates(models: readonly string[]): string[];
}

/**
 * Preserves the configured priority order (primary first, then fallbacks).
 */
export class PriorityFallbackRoutingStrategy implements ModelRoutingStrategy {
  public readonly strategy = AiModelRoutingStrategy.FALLBACK;

  public orderCandidates(models: readonly string[]): string[] {
    return [...models];
  }
}

/**
 * Rotates the starting candidate model on each call while keeping circular fallback order.
 */
export class RoundRobinRoutingStrategy implements ModelRoutingStrategy {
  public readonly strategy = AiModelRoutingStrategy.ROUND_ROBIN;
  private nextIndex = 0;

  public orderCandidates(models: readonly string[]): string[] {
    if (models.length <= 1) {
      return [...models];
    }

    const startIndex = this.nextIndex % models.length;
    this.nextIndex = (startIndex + 1) % models.length;

    return [...models.slice(startIndex), ...models.slice(0, startIndex)];
  }
}

export function parseAiModelRoutingStrategy(rawValue?: string): AiModelRoutingStrategy {
  const normalized = (rawValue || '').trim().toLowerCase();
  if (!normalized || normalized === AiModelRoutingStrategy.FALLBACK) {
    return AiModelRoutingStrategy.FALLBACK;
  }
  if (normalized === AiModelRoutingStrategy.ROUND_ROBIN) {
    return AiModelRoutingStrategy.ROUND_ROBIN;
  }

  applicationLogger.warn(
    `Unknown AI_ROUTING_STRATEGY '${rawValue}'; falling back to '${AiModelRoutingStrategy.FALLBACK}'.`
  );
  return AiModelRoutingStrategy.FALLBACK;
}

export function createModelRoutingStrategy(
  strategyOrEnum: AiModelRoutingStrategy | ModelRoutingStrategy = AiModelRoutingStrategy.FALLBACK
): ModelRoutingStrategy {
  if (typeof strategyOrEnum === 'object' && strategyOrEnum !== null) {
    return strategyOrEnum;
  }
  return strategyOrEnum === AiModelRoutingStrategy.ROUND_ROBIN
    ? new RoundRobinRoutingStrategy()
    : new PriorityFallbackRoutingStrategy();
}
