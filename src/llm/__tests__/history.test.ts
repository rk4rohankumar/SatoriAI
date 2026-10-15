import { windowHistory } from '../history';
import type { ChatMessage } from '../types';

const u = (s: string): ChatMessage => ({ role: 'user', content: s });
const a = (s: string): ChatMessage => ({ role: 'assistant', content: s });

test('returns everything when it fits', () => {
  const h = [u('a'), a('b'), u('c')];
  expect(windowHistory(h, 100)).toEqual(h);
});

test('drops oldest turns first and starts on a user turn', () => {
  const h = [u('11111'), a('22222'), u('33333'), a('44444'), u('55555')];
  // budget fits the last 3 (15 chars) but the 3rd-from-last is an assistant
  // turn, so it is dropped too.
  expect(windowHistory(h, 16)).toEqual([u('33333'), a('44444'), u('55555')]);
  expect(windowHistory(h, 14)).toEqual([u('55555')]);
});

test('always keeps the last message even if it alone exceeds the budget', () => {
  expect(windowHistory([u('x'.repeat(50))], 10)).toEqual([u('x'.repeat(50))]);
});

test('system messages are stripped', () => {
  expect(windowHistory([{ role: 'system', content: 'sys' }, u('hi')], 100)).toEqual([u('hi')]);
  expect(windowHistory([], 100)).toEqual([]);
});
