/** Compare sealed findings with provider-side controls. Do not echo a
 * malformed descriptor, an error message or any leaked detail on failure. */
export function verifyLongReview(check, request, expected, event, published) {
  const q = request.q;
  check('review control ' + q, !!expected);
  if (!expected) return;
  check('visible labels ' + q, request.visible, expected.visible);
  check('uncertain labels ' + q, request.unavailable, expected.unavailable);
  const messages = event?.fields?.messages;
  check('reviewed projection ' + q, event?.kind === 'model.requested' && event.traceSeq === request.seq
    && request.origin === 'projection' && Array.isArray(messages));
  if (!Array.isArray(messages)) return;
  const errors = [], hidden = [];
  const ref = value => typeof value === 'string' && /^h_[a-f0-9]{32}$/.test(value);
  const length = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  for (const [position, message] of messages.entries()) {
    const field = message?.content;
    if (field?.state === 'not_captured' && field.chars > 0) hidden.push(position);
    if (message?.role !== 'tool' || message.error !== true) continue;
    errors.push({ position, chars: length(field?.chars), bytes: length(field?.bytes) });
    check('private error ' + q + '/' + position, field?.state === 'not_captured'
      && ref(field.version) && ref(message.call) && !published.has(field.version)
      && Object.keys(field).sort().join(',') === 'bytes,chars,state,version'
      && Object.keys(message).sort().join(',') === 'call,content,error,role');
  }
  check('error positions and sizes ' + q, errors, expected.errors);
  check('nonempty hidden fields ' + q, hidden, expected.errors.filter(e => e.chars > 0).map(e => e.position));
}
