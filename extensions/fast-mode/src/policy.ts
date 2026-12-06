import type { ActiveServiceTier, ServiceTier } from "../../../shared/ui/service-tier.js";

export const TIER_RANK: Readonly<Record<ServiceTier, number>> = {
  default: 0,
  priority: 1,
  ultrafast: 2,
};

export const CANONICAL_TIERS: readonly ServiceTier[] = ["default", "priority", "ultrafast"];

export interface PolicyInput {
  readonly desired: ServiceTier;
  readonly confirmedTiers: readonly ServiceTier[];
  readonly sessionCap?: ServiceTier;
}

export interface PolicyResult {
  readonly choices: readonly ServiceTier[];
  readonly active: ServiceTier;
}

/**
 * Resolve menu choices and active tier from user intent, confirmed account capabilities,
 * and any monotonic session downgrade cap. Never invents unlisted lower tiers.
 */
export function resolvePolicy(input: PolicyInput): PolicyResult {
  const capRank = input.sessionCap ? TIER_RANK[input.sessionCap] : TIER_RANK.ultrafast;
  const confirmed = new Set<ServiceTier>(input.confirmedTiers);

  const choices: ServiceTier[] = ["default"];
  if (confirmed.has("priority") && TIER_RANK.priority <= capRank) {
    choices.push("priority");
  }
  if (confirmed.has("ultrafast") && TIER_RANK.ultrafast <= capRank) {
    choices.push("ultrafast");
  }

  const desiredRank = TIER_RANK[input.desired];
  let active: ServiceTier = "default";
  for (const tier of choices) {
    if (TIER_RANK[tier] <= desiredRank && TIER_RANK[tier] > TIER_RANK[active]) {
      active = tier;
    }
  }

  return { choices, active };
}

/** Step down to the highest choice strictly below `rejectedTier` (never invents unlisted tiers). */
export function stepDownTier(
  rejectedTier: ActiveServiceTier,
  choices: readonly ServiceTier[],
): ServiceTier {
  const limit = TIER_RANK[rejectedTier];
  let best: ServiceTier = "default";
  for (const tier of choices) {
    if (TIER_RANK[tier] < limit && TIER_RANK[tier] > TIER_RANK[best]) {
      best = tier;
    }
  }
  return best;
}

/** Tighten a monotonic session cap for `(partitionKey, modelId)`. */
export function tightenCap(existing: ServiceTier | undefined, nextCap: ServiceTier): ServiceTier {
  if (!existing) return nextCap;
  return TIER_RANK[nextCap] < TIER_RANK[existing] ? nextCap : existing;
}

export function isActiveTier(tier: ServiceTier): tier is ActiveServiceTier {
  return tier === "priority" || tier === "ultrafast";
}

export function parseCommandTier(raw: string): ServiceTier | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "standard" || normalized === "default") return "default";
  if (normalized === "fast" || normalized === "priority" || normalized === "on") return "priority";
  if (normalized === "ultra" || normalized === "ultrafast") return "ultrafast";
  return undefined;
}

export function parseCliServiceTier(raw: string): ServiceTier | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "default") return "default";
  if (normalized === "priority") return "priority";
  if (normalized === "ultrafast") return "ultrafast";
  return undefined;
}
