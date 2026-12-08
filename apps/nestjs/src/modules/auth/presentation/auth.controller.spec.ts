import { AuthController } from './auth.controller';
import { AuthService } from '../application/auth.service';
import { encodeOAuthState } from '../infrastructure/google-oauth-redirect.util';

describe('AuthController', () => {
  let controller: AuthController;
  let service: {
    register: jest.Mock;
    login: jest.Mock;
    forgotPassword: jest.Mock;
    verifyOtp: jest.Mock;
    resendOtp: jest.Mock;
    resetPassword: jest.Mock;
    googleTokenLogin: jest.Mock;
    googleLogin: jest.Mock;
    getProfile: jest.Mock;
    updateProfile: jest.Mock;
    uploadAvatar: jest.Mock;
    toggleRole: jest.Mock;
  };

  const mockUser = { id: 'u-123', email: 'test@example.com' };

  beforeEach(() => {
    service = {
      register: jest.fn().mockResolvedValue({ token: 'jwt-token' }),
      login: jest.fn().mockResolvedValue({ token: 'jwt-token' }),
      forgotPassword: jest.fn().mockResolvedValue({ message: 'OTP sent' }),
      verifyOtp: jest.fn().mockResolvedValue({ valid: true }),
      resendOtp: jest.fn().mockResolvedValue({ message: 'OTP resent' }),
      resetPassword: jest.fn().mockResolvedValue({ message: 'Password reset' }),
      googleTokenLogin: jest.fn().mockResolvedValue({ accessToken: 'jwt-token', token: 'jwt-token' }),
      googleLogin: jest.fn().mockResolvedValue({ accessToken: 'jwt-token', token: 'jwt-token' }),
      getProfile: jest.fn().mockResolvedValue({ id: 'u-123', email: 'test@example.com' }),
      updateProfile: jest.fn().mockResolvedValue({ id: 'u-123', fullName: 'Updated' }),
      uploadAvatar: jest.fn().mockResolvedValue({ id: 'u-123', avatarUrl: 'https://s3.signmap.site/stm-sign-crops/avatars/u-123-uuid.png' }),
      toggleRole: jest.fn().mockResolvedValue({ user: { id: 'u-123', roles: ['DRIVER', 'SURVEYOR'] }, accessToken: 'new-token' }),
    };

    controller = new AuthController(service as unknown as AuthService);
  });

  it('register delegates to authService.register', async () => {
    const dto = { email: 'a@b.com', password: 'pass', fullName: 'Alice' } as any;
    const res = await controller.register(dto);
    expect(res).toEqual({ token: 'jwt-token' });
    expect(service.register).toHaveBeenCalledWith(dto);
  });

  it('login delegates to authService.login', async () => {
    const dto = { email: 'a@b.com', password: 'pass' } as any;
    const res = await controller.login(dto);
    expect(res).toEqual({ token: 'jwt-token' });
    expect(service.login).toHaveBeenCalledWith(dto);
  });

  it('forgotPassword delegates to authService.forgotPassword', async () => {
    const res = await controller.forgotPassword({ email: 'a@b.com' });
    expect(res).toEqual({ message: 'OTP sent' });
    expect(service.forgotPassword).toHaveBeenCalledWith('a@b.com');
  });

  it('verifyOtp delegates to authService.verifyOtp', async () => {
    const res = await controller.verifyOtp({ email: 'a@b.com', otp: '123456' });
    expect(res).toEqual({ valid: true });
    expect(service.verifyOtp).toHaveBeenCalledWith('a@b.com', '123456');
  });

  it('resendOtp delegates to authService.resendOtp', async () => {
    const res = await controller.resendOtp({ email: 'a@b.com' });
    expect(res).toEqual({ message: 'OTP resent' });
    expect(service.resendOtp).toHaveBeenCalledWith('a@b.com');
  });

  it('resetPassword delegates to authService.resetPassword', async () => {
    const res = await controller.resetPassword({ email: 'a@b.com', otp: '123456', newPassword: 'new' });
    expect(res).toEqual({ message: 'Password reset' });
    expect(service.resetPassword).toHaveBeenCalledWith('a@b.com', '123456', 'new');
  });

  it('googleTokenLogin delegates to authService.googleTokenLogin', async () => {
    const res = await controller.googleTokenLogin({ token: 'google-token' });
    expect(res).toEqual({ accessToken: 'jwt-token', token: 'jwt-token' });
    expect(service.googleTokenLogin).toHaveBeenCalledWith('google-token');
  });

  it('googleCallback delegates to authService.googleLogin', async () => {
    const req = { user: { email: 'g@b.com' } };
    const res = await controller.googleCallback(req);
    expect(res).toEqual({ accessToken: 'jwt-token', token: 'jwt-token' });
    expect(service.googleLogin).toHaveBeenCalledWith(req.user);
  });

  it('googleCallback redirects to default WEB_URL when no state is provided', async () => {
    const prevWebUrl = process.env.WEB_URL;
    process.env.WEB_URL = 'https://signmap.site';
    try {
      const req = { user: { email: 'g@b.com' }, query: {}, headers: {} };
      const res = { redirect: jest.fn() };
      await controller.googleCallback(req, res);
      expect(res.redirect).toHaveBeenCalledWith('https://signmap.site/login?token=jwt-token');
    } finally {
      if (prevWebUrl === undefined) delete process.env.WEB_URL;
      else process.env.WEB_URL = prevWebUrl;
    }
  });

  it('googleCallback redirects to OPS_URL when state encodes OPS_URL', async () => {
    const prevOpsUrl = process.env.OPS_URL;
    process.env.OPS_URL = 'https://ops.signmap.site';
    try {
      const state = encodeOAuthState('https://ops.signmap.site');
      const req = { user: { email: 'ops@b.com' }, query: { state }, headers: {} };
      const res = { redirect: jest.fn() };
      await controller.googleCallback(req, res);
      expect(res.redirect).toHaveBeenCalledWith('https://ops.signmap.site/login?token=jwt-token');
    } finally {
      if (prevOpsUrl === undefined) delete process.env.OPS_URL;
      else process.env.OPS_URL = prevOpsUrl;
    }
  });

  it('googleCallback falls back to WEB_URL when state contains non-whitelisted origin', async () => {
    const prevWebUrl = process.env.WEB_URL;
    process.env.WEB_URL = 'https://signmap.site';
    try {
      const state = encodeOAuthState('https://evil.example.com/steal');
      const req = { user: { email: 'g@b.com' }, query: { state }, headers: {} };
      const res = { redirect: jest.fn() };
      await controller.googleCallback(req, res);
      expect(res.redirect).toHaveBeenCalledWith('https://signmap.site/login?token=jwt-token');
    } finally {
      if (prevWebUrl === undefined) delete process.env.WEB_URL;
      else process.env.WEB_URL = prevWebUrl;
    }
  });

  it('me delegates to authService.getProfile', async () => {
    const res = await controller.me(mockUser);
    expect(res).toEqual({ id: 'u-123', email: 'test@example.com' });
    expect(service.getProfile).toHaveBeenCalledWith(mockUser.id);
  });

  it('updateMe delegates to authService.updateProfile', async () => {
    const dto = { fullName: 'Updated' } as any;
    const res = await controller.updateMe(mockUser, dto);
    expect(res).toEqual({ id: 'u-123', fullName: 'Updated' });
    expect(service.updateProfile).toHaveBeenCalledWith(mockUser.id, dto);
  });

  it('uploadAvatar delegates to authService.uploadAvatar', async () => {
    const file = { originalname: 'avatar.png', mimetype: 'image/png', buffer: Buffer.from('png') } as any;
    const res = await controller.uploadAvatar(mockUser, file);
    expect(res).toEqual({ id: 'u-123', avatarUrl: 'https://s3.signmap.site/stm-sign-crops/avatars/u-123-uuid.png' });
    expect(service.uploadAvatar).toHaveBeenCalledWith(mockUser.id, file);
  });

  it('toggleRole delegates to authService.toggleRole', async () => {
    const dto = { role: 'SURVEYOR', enabled: true };
    const res = await controller.toggleRole(mockUser, dto);
    expect(res).toEqual({ user: { id: 'u-123', roles: ['DRIVER', 'SURVEYOR'] }, accessToken: 'new-token' });
    expect(service.toggleRole).toHaveBeenCalledWith(mockUser.id, 'SURVEYOR', true);
  });

  it('enrollRole delegates to authService.toggleRole with enabled=true by default', async () => {
    const dto = { role: 'REVIEWER' };
    const res = await controller.enrollRole(mockUser, dto);
    expect(res).toEqual({ user: { id: 'u-123', roles: ['DRIVER', 'SURVEYOR'] }, accessToken: 'new-token' });
    expect(service.toggleRole).toHaveBeenCalledWith(mockUser.id, 'REVIEWER', true);
  });
});
