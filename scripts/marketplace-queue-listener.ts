import { readFileSync } from "node:fs";
import { Client } from "pg";

export const workerQueueChannels = {
  incoming: "marketplace_worker_incoming",
  outgoing: "marketplace_worker_outgoing"
} as const;
export type WorkerQueue = keyof typeof workerQueueChannels;

export function startMarketplaceQueueListener(
  connectionString: string,
  caPath: string,
  onReady: () => void,
  onQueue: (queue: WorkerQueue) => void,
  log: (event: string, details: Record<string, unknown>) => void
) {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      url.port === "6543" || url.search || !url.host || !url.username || !caPath) {
    throw new Error("Marketplace listener requires a direct or session PostgreSQL URL and a CA file");
  }
  const ca = readFileSync(caPath, "utf8");
  let stopped = false;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let client: Client | undefined;

  function connect() {
    const session = new Client({
      connectionString,
      application_name: "marketplace-worker-listener",
      ssl: { ca, rejectUnauthorized: true, servername: url.hostname },
      keepAlive: true,
      keepAliveInitialDelayMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 10_000
    });
    client = session;
    let subscribed = false;
    session.on("notification", ({ channel }) => {
      if (!subscribed) return;
      if (client !== session || stopped) return;
      if (channel === workerQueueChannels.incoming) onQueue("incoming");
      if (channel === workerQueueChannels.outgoing) onQueue("outgoing");
    });
    const disconnected = () => {
      if (client !== session || stopped) return;
      client = undefined;
      clearInterval(heartbeat);
      const delayMs = Math.min(300_000, 5_000 * 2 ** Math.min(failures, 6));
      if (failures === 0 || failures === 6) log("queue_listener_disconnected", { delayMs });
      failures++;
      void session.end().catch(() => {}).finally(() => {
        if (!stopped) retryTimer = setTimeout(connect, delayMs);
      });
    };
    session.on("error", disconnected);
    session.on("end", disconnected);
    void (async () => {
      await session.connect();
      await session.query(`LISTEN ${workerQueueChannels.incoming}`);
      await session.query(`LISTEN ${workerQueueChannels.outgoing}`);
      if (client !== session || stopped) return;
      subscribed = true;
      failures = 0;
      log("queue_listener_ready", {});
      onReady();
      heartbeat = setInterval(() => {
        void session.query("SELECT 1").catch(disconnected);
      }, 60_000);
    })().catch(disconnected);
  }

  connect();
  return async () => {
    stopped = true;
    clearTimeout(retryTimer);
    clearInterval(heartbeat);
    const session = client;
    client = undefined;
    await session?.end().catch(() => {});
  };
}
