import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Composer } from '@/src/components/Composer';
import { MessageBubble } from '@/src/components/MessageBubble';
import { ToolChip } from '@/src/components/ToolChip';
import { regenerate, sendMessage } from '@/src/llm/chat';
import type { ToolEventRecord } from '@/src/llm/types';
import { useConversations } from '@/src/store/conversations';
import { useMessages } from '@/src/store/messages';
import type { Message } from '@/src/store/messages';
import { useTheme } from '@/src/theme';
import { Text, TypingDots } from '@/src/ui';

const EMPTY_MSGS: Message[] = [];
// scrollToEnd on every streamed token janks the list; coalesce to ~6/s.
const SCROLL_THROTTLE_MS = 160;

export default function ChatDetail() {
  const { c, s } = useTheme();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();

  const { id } = useLocalSearchParams<{ id: string }>();
  const conversationId = id!;

  const title = useConversations(
    (st) => st.list.find((conv) => conv.id === conversationId)?.title,
  );

  const messages = useMessages((st) => st.byConv[conversationId] ?? EMPTY_MSGS);
  const streaming = useMessages((st) => st.streaming[conversationId]);
  const streamingTool = useMessages((st) => st.streamingTool[conversationId]);
  const status = useMessages((st) => st.status[conversationId]);
  const error = useMessages((st) => st.errors[conversationId]);
  const setError = useMessages((st) => st.setError);
  const load = useMessages((st) => st.load);
  const subscribe = useMessages((st) => st.subscribe);

  const [busy, setBusy] = useState(false);
  const listRef = useRef<FlatList>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastScrollAt = useRef(0);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Android + SDK54 edge-to-edge: adjustResize is ignored and
  // KeyboardAvoidingView misbehaves, so track the keyboard inset manually.
  const [kbHeight, setKbHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', (e) =>
      setKbHeight(e.endCoordinates.height),
    );
    const hide = Keyboard.addListener('keyboardDidHide', () => setKbHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  useEffect(() => {
    load(conversationId);
    const unsub = subscribe(conversationId);
    return unsub;
  }, [conversationId, load, subscribe]);

  useEffect(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, [messages.length]);

  useEffect(() => {
    if (streaming === undefined) return;
    const now = Date.now();
    const wait = SCROLL_THROTTLE_MS - (now - lastScrollAt.current);
    const go = () => {
      lastScrollAt.current = Date.now();
      listRef.current?.scrollToEnd({ animated: false });
    };
    if (wait <= 0) {
      go();
    } else if (!scrollTimer.current) {
      scrollTimer.current = setTimeout(() => {
        scrollTimer.current = null;
        go();
      }, wait);
    }
  }, [streaming]);

  useEffect(
    () => () => {
      if (scrollTimer.current) clearTimeout(scrollTimer.current);
      abortRef.current?.abort();
    },
    [],
  );

  const run = useCallback(
    async (task: (signal: AbortSignal) => Promise<void>) => {
      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      try {
        await task(controller.signal);
      } catch (e) {
        setError(conversationId, e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [conversationId, setError],
  );

  const onSend = (text: string) => run((signal) => sendMessage(conversationId, text, { signal }));
  const onRetry = () => run((signal) => regenerate(conversationId, { signal }));
  const onStop = () => abortRef.current?.abort();

  const showTyping = busy && !streaming;
  const canRetry = !busy && messages.at(-1)?.role === 'user';

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: c.bg }}
      edges={['left', 'right', 'bottom']}
    >
      <Stack.Screen options={{ title: title ?? 'New chat' }} />
      <KeyboardAvoidingView
        style={{ flex: 1, paddingBottom: Platform.OS === 'android' ? kbHeight : 0 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? headerHeight + insets.bottom : 0}
      >
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m) => m.id}
          renderItem={({ item, index }) => (
            <MessageBubble
              role={item.role}
              content={item.content}
              route={item.route}
              model={item.model}
              toolEvents={item.tool_events as ToolEventRecord[] | null}
              animateEntrance={index >= messages.length - 3}
            />
          )}
          contentContainerStyle={{ paddingVertical: s['3'], flexGrow: 1 }}
          ListEmptyComponent={
            <View
              style={{
                flex: 1,
                alignItems: 'center',
                justifyContent: 'center',
                padding: s['7'],
              }}
            >
              <Text variant="display" align="center" style={{ fontSize: 24 }}>
                a fresh canvas
              </Text>
              <Text variant="meta" color="fgMuted" align="center" style={{ marginTop: 8 }}>
                Type below. Cloud when allowed, on-device otherwise.
              </Text>
            </View>
          }
          ListFooterComponent={
            streaming !== undefined || streamingTool ? (
              <>
                {streamingTool && (
                  <View style={{ paddingHorizontal: s['5'] + 26 + s['2'] }}>
                    <ToolChip event={streamingTool} />
                  </View>
                )}
                {streaming ? (
                  <MessageBubble
                    role="assistant"
                    content={streaming}
                    animateEntrance={false}
                    markdown={false}
                  />
                ) : null}
              </>
            ) : showTyping ? (
              <View style={{ paddingHorizontal: s['5'] + 26 + s['2'], paddingVertical: s['2'], gap: s['1'] }}>
                <TypingDots />
                {status ? (
                  <Text variant="micro" color="fgMuted">
                    {status}
                  </Text>
                ) : null}
              </View>
            ) : null
          }
          removeClippedSubviews
          windowSize={11}
          initialNumToRender={20}
          maxToRenderPerBatch={20}
        />
        {error ? (
          <View
            accessibilityLiveRegion="polite"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: s['3'],
              paddingHorizontal: s['5'],
              paddingVertical: s['2'],
            }}
          >
            <Text variant="meta" color="danger" style={{ flex: 1 }}>
              {error}
            </Text>
            {canRetry && (
              <Pressable accessibilityRole="button" accessibilityLabel="Retry" hitSlop={8} onPress={onRetry}>
                <Text variant="meta" style={{ color: c.accent }}>
                  Retry
                </Text>
              </Pressable>
            )}
          </View>
        ) : null}
        <Composer onSend={onSend} onStop={onStop} busy={busy} />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
