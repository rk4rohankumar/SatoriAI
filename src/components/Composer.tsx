import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { useTheme } from '@/src/theme';
import { IconButton } from '@/src/ui';

type Props = {
  onSend: (text: string) => void;
  /** Shown while a reply is in flight; the send button becomes a stop button. */
  onStop?: () => void;
  busy?: boolean;
  placeholder?: string;
};

export function Composer({ onSend, onStop, busy, placeholder = 'Ask anything' }: Props) {
  const { c, r, s, t } = useTheme();
  const [text, setText] = useState('');

  const submit = () => {
    const tt = text.trim();
    if (!tt || busy) return;
    onSend(tt);
    setText('');
  };

  const canSend = !!text.trim() && !busy;

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'flex-end',
        gap: s['2'],
        paddingHorizontal: s['4'],
        paddingVertical: s['3'],
        borderTopWidth: 1,
        borderColor: c.border,
        backgroundColor: c.bg,
      }}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: c.surface2,
          borderRadius: r['2xl'],
          paddingHorizontal: s['4'],
          paddingVertical: s['3'],
          minHeight: 44,
        }}
      >
        <TextInput
          accessibilityLabel="Message"
          value={text}
          onChangeText={setText}
          placeholder={placeholder}
          placeholderTextColor={c.fgSubtle}
          multiline
          style={[
            t.body,
            { color: c.fg, minHeight: 24, maxHeight: 140, padding: 0 },
          ]}
        />
      </View>
      {busy && onStop ? (
        <IconButton
          icon="stop.fill"
          accessibilityLabel="Stop generating"
          variant="soft"
          size={44}
          iconSize={20}
          onPress={onStop}
        />
      ) : (
        <IconButton
          icon="arrow.up"
          accessibilityLabel="Send message"
          variant="primary"
          size={44}
          iconSize={20}
          disabled={!canSend}
          onPress={submit}
        />
      )}
    </View>
  );
}
