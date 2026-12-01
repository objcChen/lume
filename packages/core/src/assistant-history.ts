export type AssistantMessage = { role: "user" | "assistant"; text: string };

export type AssistantSession = {
  id: string;
  title: string;
  updatedAt: number;
  messages: AssistantMessage[];
};

export function groupAssistantMessages(
  records: Iterable<{ id: string; value: string }>
): AssistantSession[] {
  const messages = Array.from(records).flatMap(({ id, value }) => {
    try {
      const { session, at, role, text } = JSON.parse(value);
      if (
        typeof session === "string" &&
        Number.isFinite(at) &&
        (role === "user" || role === "assistant") &&
        typeof text === "string"
      )
        return [{ id, session, at: at as number, role, text }];
    } catch {
      // A malformed record should not hide the remaining history.
    }
    return [];
  });
  messages.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const sessions = new Map<string, AssistantSession>();
  for (const { session, at, role, text } of messages) {
    const existing = sessions.get(session);
    if (existing) {
      existing.messages.push({ role, text });
      existing.updatedAt = at;
    } else {
      sessions.set(session, {
        id: session,
        title: text.trim().replace(/\s+/g, " ").slice(0, 80) || "新会话",
        updatedAt: at,
        messages: [{ role, text }]
      });
    }
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
