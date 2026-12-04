export default {
  'sales-summary': {
    timeoutMs: 1_000,
    validate({ orders }) {
      if (!Array.isArray(orders) || orders.length > 500 || orders.some((order) =>
        !order || typeof order.region !== 'string' || !order.region || order.region.length > 32 ||
        !Number.isSafeInteger(order.amount_cents) || order.amount_cents < 0 || order.amount_cents > 10_000_000)) {
        throw new TypeError('Provide up to 500 orders with a region and an amount_cents integer from 0 to 10000000.');
      }
    },
    run({ orders }, { signal }) {
      const regions = new Map();
      for (const { region, amount_cents } of orders) {
        signal.throwIfAborted();
        regions.set(region, (regions.get(region) ?? 0) + amount_cents);
      }
      return { orders: orders.length, totals_by_region_cents: Object.fromEntries(regions) };
    },
  },
};
