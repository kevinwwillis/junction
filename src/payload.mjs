export const INLINE_CHAR_LIMIT = 1500;
export const PREVIEW_CHAR_LIMIT = 200;

export function wakeMarker(messageId, deliveryId) {
  return `[Junction msg:${messageId} del:${deliveryId}]`;
}

function formatUnregisteredSenderNote(senderMeta) {
  if (!senderMeta || senderMeta.registered !== false) return null;
  const parts = [];
  if (senderMeta.platform) parts.push(String(senderMeta.platform).replace(/\s+/g, ' ').trim());
  if (senderMeta.sessionTitle) {
    const cleanTitle = String(senderMeta.sessionTitle).replace(/\s+/g, ' ').trim();
    if (cleanTitle) parts.push(`"${cleanTitle}"`);
  }
  const stateLabel = senderMeta.senderStatus === 'deregistered'
    ? 'deregistered'
    : (senderMeta.senderStatus === 'displaced' ? 'displaced' : 'unregistered');
  parts.push(stateLabel);
  if (senderMeta.lastHandle) parts.push(`formerly ${String(senderMeta.lastHandle).replace(/\s+/g, ' ').trim()}`);
  return { note: parts.join(', '), stateLabel };
}

export function formatWakePayload({
  messageId,
  deliveryId,
  senderHandle,
  space,
  text,
  replyTo = null,
  senderMeta = null,
  wake = true,
}) {
  const header = `${wakeMarker(messageId, deliveryId)} From ${senderHandle} in ${space}`;
  const replyLine = replyTo ? `\nReply-To: ${replyTo}` : '';
  const senderInfo = formatUnregisteredSenderNote(senderMeta);
  const senderLine = senderInfo ? `\nSender-Info: ${senderInfo.note}` : '';
  const silentPrefix = wake === false ? 'Silent note (deferred until this turn) — ' : '';
  const ephemeralReplyHint = senderInfo
    ? (senderInfo.stateLabel === 'displaced'
        ? 'Sender has no active handle (displaced); replyTo wakes them directly without registering them.'
        : `Sender is ${senderInfo.stateLabel}; replyTo wakes them directly without registering them.`)
    : null;

  if (text.length < INLINE_CHAR_LIMIT) {
    const footer = ephemeralReplyHint
      ? `(${silentPrefix}Acknowledge with ack_message(messageId="${messageId}") or reply with send_message(replyTo="${messageId}", ...). ${ephemeralReplyHint})`
      : `(${silentPrefix}Acknowledge with ack_message(messageId="${messageId}") or reply with send_message(replyTo="${messageId}", ...).)`;
    return `${header}${replyLine}${senderLine}\n\n${text}\n\n${footer}`;
  }

  const singleLine = text.replace(/\s+/g, ' ').trim();
  const preview = singleLine.length > PREVIEW_CHAR_LIMIT
    ? `${singleLine.slice(0, PREVIEW_CHAR_LIMIT)}...`
    : singleLine;
  const doorbellNotes = [];
  if (wake === false) doorbellNotes.push('Silent note, deferred until this turn.');
  if (ephemeralReplyHint) doorbellNotes.push(ephemeralReplyHint);
  const doorbellFooter = doorbellNotes.length > 0 ? ` (${doorbellNotes.join(' ')})` : '';

  return `${header}${replyLine}${senderLine}\nLong message (${text.length} chars). Preview: ${preview}\nCall read_messages(messageId="${messageId}") to read the full message, then ack_message(messageId="${messageId}").${doorbellFooter}`;
}
