/**
 * Orchestrator tests. Supabase, both providers and consent are mocked so the
 * routing / persistence / error behaviour can be pinned without a device.
 * (babel-plugin-jest-hoist only lets mock factories reference `mock*` names.)
 */
import { useMessages } from '@/src/store/messages';
import { regenerate, sendMessage } from '../chat';
import type { StreamHandler } from '../types';

type Row = Record<string, unknown>;
type ChatFn = (req: unknown, on: StreamHandler) => Promise<void>;

const mockState = {
  inserted: [] as Row[],
  insertFails: false,
  rowCounter: 0,
  modelReady: true,
  consent: false,
};
const mockLocalChat = jest.fn<Promise<void>, [unknown, StreamHandler]>();
const mockCloudChat = jest.fn<Promise<void>, [unknown, StreamHandler]>();

jest.mock('@/src/db/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }),
    },
    from: () => ({
      insert: (row: Row) => ({
        select: () => ({
          single: async () => {
            if (mockState.insertFails) throw new Error('Network request failed');
            mockState.inserted.push(row);
            return {
              data: { ...row, id: `db-${++mockState.rowCounter}`, created_at: 'now' },
              error: null,
            };
          },
        }),
      }),
      update: () => ({ eq: async () => ({ error: null }) }),
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));
jest.mock('../local', () => ({
  LOCAL_N_CTX: 4096,
  isModelDownloaded: () => Promise.resolve(mockState.modelReady),
  localProvider: { chat: (...a: [unknown, StreamHandler]) => mockLocalChat(...a) },
}));
jest.mock('../cloud', () => ({
  cloudProvider: { chat: (...a: [unknown, StreamHandler]) => mockCloudChat(...a) },
}));
jest.mock('../consent', () => ({ loadConsent: () => Promise.resolve(mockState.consent) }));
jest.mock('../ids', () => ({ uuidv4: () => `local-${++mockState.rowCounter}` }));

const streamText =
  (text: string): ChatFn =>
  async (_req, on) => {
    for (const ch of text) on({ type: 'token', text: ch });
    on({ type: 'done', model: 'm' });
  };

beforeEach(() => {
  mockState.inserted.length = 0;
  mockState.insertFails = false;
  mockState.rowCounter = 0;
  mockState.modelReady = true;
  mockState.consent = false;
  mockLocalChat.mockReset();
  mockCloudChat.mockReset();
  useMessages.setState({ byConv: {}, streaming: {}, streamingTool: {}, status: {}, errors: {} });
});

test('offline + local model: inserts fail but the reply still streams and lands in the store', async () => {
  mockState.insertFails = true;
  mockLocalChat.mockImplementation(streamText('hi'));
  await sendMessage('c1', 'hello');
  const msgs = useMessages.getState().byConv.c1;
  expect(msgs.map((m) => [m.role, m.content, m.id])).toEqual([
    ['user', 'hello', 'local-1'],
    ['assistant', 'hi', 'local-2'],
  ]);
  expect(useMessages.getState().errors.c1).toBeNull();
  expect(mockCloudChat).not.toHaveBeenCalled();
});

test('provider error: shown inline, never persisted as an assistant turn', async () => {
  mockLocalChat.mockImplementation(async (_r, on) => on({ type: 'error', message: 'model init failed' }));
  await sendMessage('c1', 'hello');
  expect(mockState.inserted.map((r) => r.role)).toEqual(['user']);
  expect(useMessages.getState().byConv.c1.map((m) => m.role)).toEqual(['user']);
  expect(useMessages.getState().errors.c1).toMatch(/Local error: model init failed/);
});

test('regenerate retries the last user turn without inserting a new user row', async () => {
  mockLocalChat.mockImplementationOnce(async (_r, on) => on({ type: 'error', message: 'boom' }));
  await sendMessage('c1', 'hello');
  mockLocalChat.mockImplementationOnce(streamText('ok'));
  await regenerate('c1');
  expect(mockState.inserted.map((r) => r.role)).toEqual(['user', 'assistant']);
  expect(useMessages.getState().errors.c1).toBeNull();
});

test('cloud failure falls back to local when the model is ready', async () => {
  mockState.consent = true;
  mockCloudChat.mockImplementation(async (_r, on) => on({ type: 'error', message: 'cloud 503' }));
  mockLocalChat.mockImplementation(streamText('local says hi'));
  await sendMessage('c1', 'hello');
  const asst = useMessages.getState().byConv.c1.at(-1)!;
  expect(asst.content).toBe('local says hi');
  expect(asst.route).toBe('local');
});

test('stop: partial text is kept, no error shown, no fallback attempted', async () => {
  mockState.consent = true;
  const controller = new AbortController();
  mockCloudChat.mockImplementation(async (_r, on) => {
    on({ type: 'token', text: 'part' });
    controller.abort();
    on({ type: 'error', message: 'aborted' });
  });
  await sendMessage('c1', 'hello', { signal: controller.signal });
  expect(mockLocalChat).not.toHaveBeenCalled();
  expect(useMessages.getState().byConv.c1.at(-1)?.content).toBe('part');
  expect(useMessages.getState().errors.c1).toBeNull();
});

test('cloud route sends windowed history without a system turn; local gets the system prompt', async () => {
  mockState.consent = true;
  mockCloudChat.mockImplementation(streamText('x'));
  await sendMessage('c1', 'hello');
  const cloudReq = mockCloudChat.mock.calls[0][0] as { messages: { role: string }[]; useLibrary: boolean };
  expect(cloudReq.messages.map((m) => m.role)).toEqual(['user']);
  expect(cloudReq.useLibrary).toBe(true);

  mockState.consent = false;
  mockLocalChat.mockImplementation(streamText('y'));
  await sendMessage('c1', 'again');
  const localReq = mockLocalChat.mock.calls[0][0] as { messages: { role: string }[] };
  expect(localReq.messages[0].role).toBe('system');
  expect(localReq.messages.at(-1)?.role).toBe('user');
});
