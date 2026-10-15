/**
 * Parse the auth parameters Supabase appends to an email-confirmation /
 * magic-link redirect. Implicit flow puts tokens in the fragment
 * (`#access_token=…&refresh_token=…`), PKCE puts `?code=…` in the query.
 */
export type AuthLinkParams =
  | { kind: 'tokens'; accessToken: string; refreshToken: string }
  | { kind: 'code'; code: string }
  | { kind: 'error'; message: string }
  | null;

export function parseAuthLink(url: string | null | undefined): AuthLinkParams {
  if (!url) return null;
  const hashIdx = url.indexOf('#');
  const queryIdx = url.indexOf('?');
  const fragment = hashIdx >= 0 ? url.slice(hashIdx + 1) : '';
  const query = queryIdx >= 0 ? url.slice(queryIdx + 1, hashIdx >= 0 ? hashIdx : undefined) : '';
  const params = new URLSearchParams(fragment || query);

  const err = params.get('error_description') ?? params.get('error');
  if (err) return { kind: 'error', message: err.replace(/\+/g, ' ') };

  const access = params.get('access_token');
  const refresh = params.get('refresh_token');
  if (access && refresh) return { kind: 'tokens', accessToken: access, refreshToken: refresh };

  const code = params.get('code');
  if (code) return { kind: 'code', code };

  return null;
}
