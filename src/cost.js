// Keep these units stable across coordinators, restarts and browser experiments.
export const costUnitMs = 100;
export const minimumSamples = 3;
const maxCost = 1000;

export function observeDuration(previous, durationMs) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new RangeError('Invalid handler duration.');
  const sample = Math.min(durationMs, maxCost * costUnitMs);
  return {
    samples: (previous?.samples ?? 0) + 1,
    ewma_ms: previous ? (4 * previous.ewma_ms + sample) / 5 : sample,
  };
}

export function dispatchCost(mode, declared, profile) {
  const samples = profile?.samples ?? 0;
  const estimate = samples ? Math.min(maxCost, Math.max(1, Math.round(profile.ewma_ms / costUnitMs))) : null;
  const applied = mode === 'adaptive' && samples >= minimumSamples;
  return {
    cost_mode: mode,
    declared_cost: declared,
    estimated_cost: estimate,
    cost_samples: samples,
    cost: applied ? estimate : declared,
    cost_source: applied ? 'history' : 'declared',
  };
}
