const DEFAULT_WEB_URL = 'https://signmap.site';
const DEFAULT_OPS_URL = 'https://ops.signmap.site';
const DEV_LOCAL_ORIGINS = ['http://localhost:5173', 'http://localhost:5174'];

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function tryParseHttpUrl(raw?: string | null): URL | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function getDefaultWebUrl(): string {
  return stripTrailingSlash(
    process.env.WEB_URL || process.env.FRONTEND_URL || DEFAULT_WEB_URL,
  );
}

export function getDefaultOpsUrl(): string {
  return stripTrailingSlash(process.env.OPS_URL || DEFAULT_OPS_URL);
}

export function getAllowedOAuthRedirectOrigins(): Set<string> {
  const extraOrigins = (process.env.OAUTH_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const candidates = [
    getDefaultWebUrl(),
    process.env.FRONTEND_URL,
    getDefaultOpsUrl(),
    ...DEV_LOCAL_ORIGINS,
    ...extraOrigins,
  ];

  const origins = new Set<string>();
  for (const candidate of candidates) {
    const parsed = tryParseHttpUrl(candidate);
    if (parsed) {
      origins.add(parsed.origin);
    }
  }
  return origins;
}

export function resolveAllowedRedirectUrl(rawCandidate?: string | null): string | null {
  if (!rawCandidate || typeof rawCandidate !== 'string') {
    return null;
  }

  const trimmed = rawCandidate.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'ops') {
    return getDefaultOpsUrl();
  }
  if (lower === 'web') {
    return getDefaultWebUrl();
  }

  const parsed = tryParseHttpUrl(trimmed);
  if (!parsed) {
    return null;
  }

  const allowedOrigins = getAllowedOAuthRedirectOrigins();
  if (!allowedOrigins.has(parsed.origin)) {
    return null;
  }

  if (!parsed.pathname || parsed.pathname === '/') {
    return parsed.origin;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function extractRedirectFromRequest(req: any): string | null {
  const query = req?.query ?? {};
  const queryCandidates = [
    query.redirect,
    query.redirect_uri,
    query.returnTo,
    query.origin,
    query.app,
  ];

  for (const candidate of queryCandidates) {
    if (typeof candidate === 'string') {
      const resolved = resolveAllowedRedirectUrl(candidate);
      if (resolved) {
        return resolved;
      }
    }
  }

  const referer = req?.headers?.referer ?? req?.headers?.referrer;
  const parsedReferer = tryParseHttpUrl(typeof referer === 'string' ? referer : null);
  if (parsedReferer) {
    return resolveAllowedRedirectUrl(parsedReferer.origin);
  }

  return null;
}

export function encodeOAuthState(redirectUrl: string): string {
  return Buffer.from(JSON.stringify({ redirect: redirectUrl }), 'utf8').toString('base64url');
}

export function decodeOAuthStateRedirect(rawState?: string | null): string | null {
  if (!rawState || typeof rawState !== 'string') {
    return null;
  }

  const trimmed = rawState.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const decoded = Buffer.from(trimmed, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed.redirect === 'string') {
      return resolveAllowedRedirectUrl(parsed.redirect);
    }
  } catch {
    // Fall back to plain URL or alias state
  }

  return resolveAllowedRedirectUrl(trimmed);
}

export function buildOAuthCallbackRedirectUrl(
  accessToken: string,
  rawState?: string | null,
): string {
  const baseTarget = decodeOAuthStateRedirect(rawState) || getDefaultWebUrl();
  const url = new URL(baseTarget);
  if (!url.pathname || url.pathname === '/') {
    url.pathname = '/login';
  }
  url.searchParams.set('token', accessToken);
  return url.toString();
}
