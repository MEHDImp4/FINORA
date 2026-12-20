/** Only HTTP(S) origins without embedded user credentials are trusted. */
export function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

export function sameHttpOrigin(target: string, trusted: string): boolean {
  const origin = httpOrigin(target);
  return origin !== null && origin === httpOrigin(trusted);
}

export const CREDENTIAL_HEADERS = new Set([
  "authorization", "x-emby-token", "x-emby-authorization",
  "x-mediabrowser-token", "cookie"
]);

export function carriesCredentialHeaders(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => CREDENTIAL_HEADERS.has(key.toLowerCase()));
}

export function isCredentialQueryParameter(key: string): boolean {
  return /^(api_?key|access_?token|token|x[-_]?emby[-_]?token|x[-_]?mediabrowser[-_]?token|authorization|password)$/i.test(key);
}

export function hasCredentialQuery(url: string): boolean {
  try {
    const parsed = new URL(url);
    let found = Boolean(parsed.username || parsed.password);
    parsed.searchParams.forEach((_value, key) => { if (isCredentialQueryParameter(key)) found = true; });
    return found;
  } catch {
    return true;
  }
}
