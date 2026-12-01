export type SharedUpdate = { id: string; cipher: string };

export function retainPendingUpdates(
  beforePoll: SharedUpdate[],
  afterPoll: SharedUpdate[],
  current: SharedUpdate[]
) {
  const originalIds = new Set(beforePoll.map(({ id }) => id));
  const newUpdates = current.filter(({ id }) => !originalIds.has(id));
  return newUpdates.length ? [...afterPoll, ...newUpdates] : afterPoll;
}
