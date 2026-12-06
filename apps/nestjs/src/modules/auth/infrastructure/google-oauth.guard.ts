import { ExecutionContext, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  encodeOAuthState,
  extractRedirectFromRequest,
} from './google-oauth-redirect.util';

@Injectable()
export class GoogleOAuthGuard extends AuthGuard('google') {
  getAuthenticateOptions(context: ExecutionContext): Record<string, any> {
    const req = context.switchToHttp().getRequest();
    const redirectUrl = extractRedirectFromRequest(req);
    if (redirectUrl) {
      return { state: encodeOAuthState(redirectUrl) };
    }
    return {};
  }
}
