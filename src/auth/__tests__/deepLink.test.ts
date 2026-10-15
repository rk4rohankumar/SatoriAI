import { parseAuthLink } from '../deepLink';

test('implicit flow: tokens in fragment', () => {
  expect(parseAuthLink('satoriai://callback#access_token=A&refresh_token=R&type=signup')).toEqual({
    kind: 'tokens', accessToken: 'A', refreshToken: 'R',
  });
});

test('pkce flow: code in query', () => {
  expect(parseAuthLink('satoriai://callback?code=abc')).toEqual({ kind: 'code', code: 'abc' });
});

test('error from provider', () => {
  expect(parseAuthLink('satoriai://callback#error=access_denied&error_description=Email+link+is+invalid')).toEqual({
    kind: 'error', message: 'Email link is invalid',
  });
});

test('nothing useful → null', () => {
  expect(parseAuthLink(null)).toBeNull();
  expect(parseAuthLink('satoriai://callback')).toBeNull();
  expect(parseAuthLink('satoriai://callback#access_token=A')).toBeNull();
});
