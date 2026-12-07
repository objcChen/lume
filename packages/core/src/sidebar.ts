/** Keep existing relative order for notebooks that have no saved position. */
export function orderSidebarItems<T extends { id: string }>(
  items: T[],
  order: string[]
) {
  const remaining = new Map(items.map((item) => [item.id, item]));
  const sorted: T[] = [];
  for (const id of order) {
    const item = remaining.get(id);
    if (!item) continue;
    sorted.push(item);
    remaining.delete(id);
  }
  return sorted.concat([...remaining.values()]);
}

export function moveSidebarItem(
  order: string[],
  siblings: string[],
  source: string,
  target: string
) {
  const from = siblings.indexOf(source);
  const to = siblings.indexOf(target);
  if (from < 0 || to < 0 || from === to) return order;
  const reordered = siblings.slice();
  reordered.splice(from, 1);
  reordered.splice(to, 0, source);
  const remaining = new Set(siblings);
  let index = 0;
  const next = [...new Set(order)].map((id) =>
    remaining.has(id) ? reordered[index++] : id
  );
  return next.concat(reordered.slice(index));
}

export function isSyncServerTimeout(message: string) {
  return (
    message ===
    "Server timeout elapsed without receiving a message from the server."
  );
}
