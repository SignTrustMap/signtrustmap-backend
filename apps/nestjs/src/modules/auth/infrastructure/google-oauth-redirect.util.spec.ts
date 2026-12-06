import { ExecutionContext } from '@nestjs/common';
import { GoogleOAuthGuard } from './google-oauth.guard';
import {
  buildOAuthCallbackRedirectUrl,
  decodeOAuthStateRedirect,
  encodeOAuthState,
  extractRedirectFromRequest,
  resolveAllowedRedirectUrl,
} from './google-oauth-redirect.util';

describe('Google OAuth redirect whitelist & state handling', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      WEB_URL: 'https://signmap.site',
      OPS_URL: 'https://ops.signmap.site',
    };
    delete process.env.FRONTEND_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('resolveAllowedRedirectUrl', () => {
    it('allows WEB_URL and OPS_URL origins', () => {
      expect(resolveAllowedRedirectUrl('https://signmap.site')).toBe('https://signmap.site');
      expect(resolveAllowedRedirectUrl('https://ops.signmap.site')).toBe('https://ops.signmap.site');
      expect(resolveAllowedRedirectUrl('https://ops.signmap.site/login')).toBe(
        'https://ops.signmap.site/login',
      );
    });

    it('supports web and ops aliases', () => {
      expect(resolveAllowedRedirectUrl('ops')).toBe('https://ops.signmap.site');
      expect(resolveAllowedRedirectUrl('WEB')).toBe('https://signmap.site');
    });

    it('rejects non-whitelisted or malicious URLs in production', () => {
      expect(resolveAllowedRedirectUrl('https://evil.com')).toBeNull();
      expect(resolveAllowedRedirectUrl('https://ops.signmap.site.evil.com/login')).toBeNull();
      expect(resolveAllowedRedirectUrl('javascript:alert(1)')).toBeNull();
      expect(resolveAllowedRedirectUrl('//evil.com')).toBeNull();
    });

    it('allows localhost dev origins even when NODE_ENV is production', () => {
      expect(resolveAllowedRedirectUrl('http://localhost:5174/login')).toBe(
        'http://localhost:5174/login',
      );
      expect(resolveAllowedRedirectUrl('http://localhost:5173')).toBe('http://localhost:5173');
    });

    it('allows additional origins configured in OAUTH_ALLOWED_ORIGINS', () => {
      process.env.OAUTH_ALLOWED_ORIGINS = 'https://preview.signmap.site, http://localhost:3001';
      expect(resolveAllowedRedirectUrl('https://preview.signmap.site/login')).toBe(
        'https://preview.signmap.site/login',
      );
      expect(resolveAllowedRedirectUrl('http://localhost:3001')).toBe('http://localhost:3001');
    });
  });

  describe('extractRedirectFromRequest & GoogleOAuthGuard', () => {
    it('extracts redirect from query param and encodes it in OAuth state', () => {
      const guard = new GoogleOAuthGuard();
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({
            query: { redirect: 'https://ops.signmap.site/login' },
            headers: {},
          }),
        }),
      } as unknown as ExecutionContext;

      const options = guard.getAuthenticateOptions(ctx);
      expect(options.prompt).toBe('select_account');
      expect(typeof options.state).toBe('string');
      expect(decodeOAuthStateRedirect(options.state)).toBe('https://ops.signmap.site/login');
    });

    it('falls back to whitelisted Referer header when query param is absent', () => {
      const redirect = extractRedirectFromRequest({
        query: {},
        headers: { referer: 'https://ops.signmap.site/login' },
      });
      expect(redirect).toBe('https://ops.signmap.site');
    });

    it('ignores untrusted query redirect and untrusted Referer', () => {
      const guard = new GoogleOAuthGuard();
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({
            query: { redirect: 'https://evil.com/phish' },
            headers: { referer: 'https://evil.com/login' },
          }),
        }),
      } as unknown as ExecutionContext;

      expect(guard.getAuthenticateOptions(ctx)).toEqual({ prompt: 'select_account' });
    });
  });

  describe('buildOAuthCallbackRedirectUrl', () => {
    it('builds OPS login redirect with token from encoded state', () => {
      const state = encodeOAuthState('https://ops.signmap.site');
      expect(buildOAuthCallbackRedirectUrl('abc.def.ghi', state)).toBe(
        'https://ops.signmap.site/login?token=abc.def.ghi',
      );
    });

    it('preserves explicit /login path without duplicating it', () => {
      const state = encodeOAuthState('https://ops.signmap.site/login');
      expect(buildOAuthCallbackRedirectUrl('abc.def.ghi', state)).toBe(
        'https://ops.signmap.site/login?token=abc.def.ghi',
      );
    });

    it('supports plain alias state like ops', () => {
      expect(buildOAuthCallbackRedirectUrl('tok123', 'ops')).toBe(
        'https://ops.signmap.site/login?token=tok123',
      );
    });

    it('falls back to WEB_URL/login when state is missing or invalid', () => {
      expect(buildOAuthCallbackRedirectUrl('tok123')).toBe(
        'https://signmap.site/login?token=tok123',
      );
      expect(buildOAuthCallbackRedirectUrl('tok123', encodeOAuthState('https://evil.com'))).toBe(
        'https://signmap.site/login?token=tok123',
      );
    });
  });
});
