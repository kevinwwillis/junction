export const INLINE_CHAR_LIMIT = 1500;
export const PREVIEW_CHAR_LIMIT = 200;

export function wakeMarker(messageId, deliveryId) {
  return `[Junction msg:${messageId} del:${deliveryId}]`;
}

export function formatWakePayload({
  messageId,
  deliveryId,
  senderHandle,
  space,
  text,
  replyTo = null,
}) {
  const header = `${wakeMarker(messageId, deliveryId)} From ${senderHandle} in ${space}`;
  const replyLine = replyTo ? `\nReply-To: ${replyTo}` : '';

  if (text.length < INLINE_CHAR_LIMIT) {
    return `${header}${replyLine}\n\n${text}\n\n(Acknowledge with ack_message(messageId="${messageId}") or reply with send_message(replyTo="${messageId}", ...).)`;
  }

  const singleLine = text.replace(/\s+/g, ' ').trim();
  const preview = singleLine.length > PREVIEW_CHAR_LIMIT
    ? `${singleLine.slice(0, PREVIEW_CHAR_LIMIT)}...`
    : singleLine;

  return `${header}${replyLine}\nLong message (${text.length} chars). Preview: ${preview}\nCall read_messages(messageId="${messageId}") to read the full message, then ack_message(messageId="${messageId}").`;
}
