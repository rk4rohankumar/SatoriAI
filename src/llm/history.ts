import type { ChatMessage } from './types';

/**
 * Keep the newest turns that fit in `maxChars`, dropping from the front.
 * Always keeps the last message. The first kept message is forced to be a
 * user turn (providers reject a history that opens with the assistant).
 */
export function windowHistory(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  if (messages.length === 0) return [];
  const turns = messages.filter((m) => m.role !== 'system');
  if (turns.length === 0) return [];

  let total = 0;
  let start = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const len = turns[i].content.length;
    if (i < turns.length - 1 && total + len > maxChars) break;
    total += len;
    start = i;
  }
  while (start < turns.length - 1 && turns[start].role !== 'user') start++;
  return turns.slice(start);
}
