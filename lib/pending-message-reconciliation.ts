export const MESSAGE_WINDOW_MS = 60 * 60_000;

export async function scanRecentMessages<T>(
  load: (cursor: string) => Promise<{ messages: T[]; next?: string }>,
  identify: (message: T) => { id: string; time: number; relevant: boolean },
  cutoff: number,
  stopAtRelevant = false
) {
  const messages: T[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor = "0";
  let previousTime = Infinity;
  for (;;) {
    if (cursors.has(cursor)) throw new Error("Repeated message cursor");
    cursors.add(cursor);
    const page = await load(cursor);
    for (const message of page.messages) {
      const { id, time, relevant } = identify(message);
      if (!id || !Number.isFinite(time) || time > previousTime || ids.has(id)) {
        throw new Error("Invalid message pagination");
      }
      previousTime = time;
      ids.add(id);
      if (time < cutoff) return messages;
      messages.push(message);
      if (stopAtRelevant && relevant) return messages;
    }
    if (!page.next || !page.messages.length) return messages;
    cursor = page.next;
  }
}

export async function reconcilePendingMessages<Row, Change>(dependencies: {
  select: () => Promise<Row[]>;
  inspect: (row: Row, cutoff: number) => Promise<Change | undefined>;
  persist: (row: Row, change: Change, cutoff: number) => Promise<boolean>;
}, now = Date.now()) {
  const cutoff = now - MESSAGE_WINDOW_MS;
  const rows = await dependencies.select();
  const result = { eligible: rows.length, changed: 0, failed: 0 };
  for (const row of rows) {
    try {
      const change = await dependencies.inspect(row, cutoff);
      if (change && await dependencies.persist(row, change, cutoff)) result.changed++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
