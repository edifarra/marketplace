import assert from "node:assert/strict";
import test from "node:test";
import { MESSAGE_WINDOW_MS, reconcilePendingMessages, scanRecentMessages } from "../lib/pending-message-reconciliation";

const now = Date.parse("2026-12-15T03:00:00Z");
const cutoff = now - MESSAGE_WINDOW_MS;
const identify = (message: { id: string; time: number; relevant: boolean }) => message;

test("one selection per round; empty, unchanged, changed and raced writes", async () => {
  for (const scenario of [
    { rows: [], remote: 0, writes: 0, changed: 0 },
    { rows: ["pending"], remote: 1, writes: 0, changed: 0 },
    { rows: ["answered"], remote: 1, writes: 1, changed: 1 },
    { rows: ["raced"], remote: 1, writes: 1, changed: 0 },
    { rows: ["failure", "answered"], remote: 2, writes: 1, changed: 1 }
  ]) {
    let selects = 0, remote = 0, writes = 0;
    const result = await reconcilePendingMessages({
      select: async () => { selects++; return scenario.rows; },
      inspect: async (row, start) => {
        remote++;
        assert.equal(start, cutoff);
        if (row === "failure") throw Error("unavailable");
        return row === "pending" ? undefined : row;
      },
      persist: async row => { writes++; return row !== "raced"; }
    }, now);
    assert.deepEqual({ selects, remote, writes, changed: result.changed },
      { selects: 1, remote: scenario.remote, writes: scenario.writes, changed: scenario.changed });
    assert.equal(result.failed, Number(scenario.rows.includes("failure")));
  }
});

test("300 messages require only one page beyond the window; system events use the existing relevance decision", async () => {
  const history = Array.from({ length: 300 }, (_, index) => ({
    id: String(index + 1), time: index < 3 ? now - index * 1000 : cutoff - index,
    relevant: index === 1 || index === 4
  }));
  let requests = 0;
  const load = async (cursor: string) => {
    requests++;
    const index = Number(cursor);
    return { messages: [history[index]], next: String(index + 1) };
  };
  assert.deepEqual((await scanRecentMessages(load, identify, cutoff, true)).map(message => message.id), ["1", "2"]);
  assert.equal(requests, 2);
  requests = 0;
  assert.deepEqual((await scanRecentMessages(load, identify, cutoff)).map(message => message.id), ["1", "2", "3"]);
  assert.equal(requests, 4);
});

test("scanner stops at the cutoff without inferring relevance from older messages", async () => {
  const page = { messages: [{ id: "1", time: cutoff - 1, relevant: true }], next: "2" };
  assert.deepEqual(await scanRecentMessages(async () => page, identify, cutoff, true), []);
});

test("scanner rejects repeated cursors, duplicate messages, invalid timestamps and inversion", async () => {
  const message = { id: "1", time: now, relevant: false };
  await assert.rejects(scanRecentMessages(async () => ({ messages: [message], next: "0" }), identify, cutoff), /cursor/);
  await assert.rejects(scanRecentMessages(async () => ({ messages: [message, message] }), identify, cutoff), /pagination/);
  await assert.rejects(scanRecentMessages(async () => ({ messages: [message, { ...message, id: "2", time: now + 1 }] }), identify, cutoff), /pagination/);
  await assert.rejects(scanRecentMessages(async () => ({ messages: [{ ...message, time: NaN }] }), identify, cutoff), /pagination/);
});
