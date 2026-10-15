import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Linking from 'expo-linking';
import { Link } from 'expo-router';
import { parseAuthLink } from '@/src/auth/deepLink';
import { supabase } from '@/src/db/supabase';
import { useTheme } from '@/src/theme';
import { Text } from '@/src/ui';

/**
 * Target of the email-confirmation link (`satoriai://callback`). Exchanges
 * the tokens/code for a session; the (auth) layout then redirects to tabs
 * on its own once `session` is set.
 */
export default function AuthCallback() {
  const { c, s } = useTheme();
  const url = Linking.useURL();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = parseAuthLink(url);
    if (!params) return;
    (async () => {
      if (params.kind === 'error') {
        setError(params.message);
        return;
      }
      const { error: err } =
        params.kind === 'tokens'
          ? await supabase.auth.setSession({
              access_token: params.accessToken,
              refresh_token: params.refreshToken,
            })
          : await supabase.auth.exchangeCodeForSession(params.code);
      if (err) setError(err.message);
    })();
  }, [url]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ flex: 1, padding: s['6'], justifyContent: 'center', gap: s['3'] }}>
        <Text variant="display">{error ? 'link didn’t work' : 'signing you in…'}</Text>
        {error ? (
          <>
            <Text variant="body" color="danger">
              {error}
            </Text>
            <Link href="/(auth)/sign-in">
              <Text variant="bodyMedium" color="fg">
                Back to sign in
              </Text>
            </Link>
          </>
        ) : (
          <Text variant="body" color="fgMuted">
            Confirming your email.
          </Text>
        )}
      </View>
    </SafeAreaView>
  );
}
