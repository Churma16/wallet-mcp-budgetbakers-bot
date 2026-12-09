import { applicationLogger } from '../../lib/logger.js';

export enum AiModelRoutingStrategy {
  FALLBACK = 'fallback',
  ROUND_ROBIN = 'round-robin',
  NINE_ROUTER = '9router',
}

export interface ModelRoutingStrategy {
  readonly strategy: AiModelRoutingStrategy;
  orderCandidates<T>(candidates: readonly T[]): T[];
}

/**
 * Preserves the configured priority order (primary first, then fallbacks).
 */
export class PriorityFallbackRoutingStrategy implements ModelRoutingStrategy {
  public readonly strategy = AiModelRoutingStrategy.FALLBACK;

  public orderCandidates<T>(candidates: readonly T[]): T[] {
    return [...candidates];
  }
}

/**
 * Rotates the starting candidate on each call while keeping circular fallback order.
 */
export class RoundRobinRoutingStrategy implements ModelRoutingStrategy {
  public readonly strategy = AiModelRoutingStrategy.ROUND_ROBIN;
  private nextIndex = 0;

  public orderCandidates<T>(candidates: readonly T[]): T[] {
    if (candidates.length <= 1) {
      return [...candidates];
    }

    const startIndex = this.nextIndex % candidates.length;
    this.nextIndex = (startIndex + 1) % candidates.length;

    return [...candidates.slice(startIndex), ...candidates.slice(0, startIndex)];
  }
}

/**
 * Delegates fallback and model routing to an external router (e.g. 9Router)
 * by forwarding only the primary model/combo without local rotation or fallback.
 */
export class ExternalRouterRoutingStrategy implements ModelRoutingStrategy {
  public readonly strategy = AiModelRoutingStrategy.NINE_ROUTER;

  public orderCandidates<T>(candidates: readonly T[]): T[] {
    return candidates.length > 0 ? [candidates[0]] : [];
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
  if (normalized === AiModelRoutingStrategy.NINE_ROUTER) {
    return AiModelRoutingStrategy.NINE_ROUTER;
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
  if (strategyOrEnum === AiModelRoutingStrategy.ROUND_ROBIN) {
    return new RoundRobinRoutingStrategy();
  }
  if (strategyOrEnum === AiModelRoutingStrategy.NINE_ROUTER) {
    return new ExternalRouterRoutingStrategy();
  }
  return new PriorityFallbackRoutingStrategy();
}
