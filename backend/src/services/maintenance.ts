import { prisma } from "../lib/prisma.js";

const HOUR_MS = 60 * 60 * 1000;
const WEBHOOK_DELIVERY_RETENTION_MS = 7 * 24 * HOUR_MS;

/**
 * Prunes expired rate-limit buckets (resetAt older than 1h) and webhook delivery ids older than 7 days.
 * @returns {Promise<{rateLimitBuckets: number, webhookDeliveries: number}>}
 */
export async function runMaintenance() {
  const now = Date.now();
  const [buckets, deliveries] = await Promise.all([
    prisma.rateLimitBucket.deleteMany({ where: { resetAt: { lt: new Date(now - HOUR_MS) } } }),
    prisma.webhookDelivery.deleteMany({ where: { createdAt: { lt: new Date(now - WEBHOOK_DELIVERY_RETENTION_MS) } } }),
  ]);
  return { rateLimitBuckets: buckets.count, webhookDeliveries: deliveries.count };
}

/**
 * Runs runMaintenance immediately and then every intervalMs. No overlapping runs; errors are logged.
 * @returns {() => void} stop function
 */
export function startMaintenanceLoop({ intervalMs = HOUR_MS } = {}) {
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await runMaintenance();
    } catch (error) {
      console.error("Maintenance run failed:", error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
