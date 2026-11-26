export function readSessionMessage(event, origin, expectedSource) {
  if (event.origin !== origin || event.source !== expectedSource) return;
  const message = event.data;
  if (message?.type !== "family-session") return;
  if (message.subject === null && message.token === null) return message;
  if (typeof message.subject === "string" && message.subject &&
      typeof message.token === "string" && message.token) return message;
}
