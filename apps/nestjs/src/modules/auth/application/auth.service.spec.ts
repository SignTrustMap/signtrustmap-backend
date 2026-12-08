import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { AuthService } from './auth.service';
import { UserStatus } from '../infrastructure/persistence/user.entity';

describe('AuthService (Registration and Role Assignment)', () => {
  let service: AuthService;
  let mockUserRepo: any;
  let mockUserRoleRepo: any;
  let mockRoleRepo: any;
  let mockWalletRepo: any;
  let mockJwtService: any;
  let mockDataSource: any;
  let mockConfigService: any;
  let mockManager: any;

  const mockRoleMap: Record<string, { id: number; code: string }> = {
    SURVEYOR: { id: 1, code: 'SURVEYOR' },
    DRIVER: { id: 2, code: 'DRIVER' },
    REVIEWER: { id: 3, code: 'REVIEWER' },
  };

  beforeEach(() => {
    mockUserRepo = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
    };

    mockUserRoleRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
      save: jest.fn(),
      create: jest.fn(),
    };

    mockRoleRepo = {
      findOne: jest.fn(),
    };

    mockWalletRepo = {
      findOne: jest.fn(),
      save: jest.fn(),
      create: jest.fn(),
    };

    mockJwtService = {
      sign: jest.fn().mockReturnValue('mock-jwt-token'),
    };

    mockConfigService = {
      get: jest.fn(),
    };

    mockDataSource = {
      transaction: jest.fn().mockImplementation(async (cb) => {
        mockManager = {
          create: jest.fn().mockImplementation((entityClass, data) => data),
          save: jest.fn().mockImplementation(async (data) => ({ id: 'new-user-id', ...data })),
          findOne: jest.fn().mockImplementation(async (entityClass, opts) => {
            const code = opts?.where?.code;
            return mockRoleMap[code] || null;
          }),
          query: jest.fn().mockResolvedValue([]),
        };
        return cb(mockManager);
      }),
      query: jest.fn().mockResolvedValue([]),
    };

    service = new AuthService(
      mockUserRepo,
      mockUserRoleRepo,
      mockRoleRepo,
      mockWalletRepo,
      mockJwtService,
      mockDataSource,
      mockConfigService,
    );
  });

  it('registers with default DRIVER role when role is omitted', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      email: 'driver@test.dev',
      password: 'Password@123',
      fullName: 'Test Driver',
    });

    expect(result.user.roles).toEqual(['DRIVER']);
    expect(result.accessToken).toBe('mock-jwt-token');
  });

  it('registers with SURVEYOR role when requested', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      email: 'surveyor@test.dev',
      password: 'Password@123',
      fullName: 'Test Surveyor',
      role: 'surveyor',
    });

    expect(result.user.roles).toEqual(['SURVEYOR']);
    expect(result.accessToken).toBe('mock-jwt-token');
  });

  it('registers with DRIVER role when requested', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      email: 'driver@test.dev',
      password: 'Password@123',
      fullName: 'Test Driver',
      role: 'driver',
    });

    expect(result.user.roles).toEqual(['DRIVER']);
    expect(result.accessToken).toBe('mock-jwt-token');
  });

  it('registers with REVIEWER role when requested', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      email: 'reviewer@test.dev',
      password: 'Password@123',
      fullName: 'Test Reviewer',
      role: 'REVIEWER',
    });

    expect(result.user.roles).toEqual(['REVIEWER']);
  });

  it('rejects self-registration with ADMIN role', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);

    await expect(
      service.register({
        email: 'hacker@test.dev',
        password: 'Password@123',
        fullName: 'Fake Admin',
        role: 'ADMIN',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects registration if email already exists', async () => {
    mockUserRepo.findOne.mockResolvedValue({ id: 'existing-id' });

    await expect(
      service.register({
        email: 'existing@test.dev',
        password: 'Password@123',
        fullName: 'Existing User',
      }),
    ).rejects.toThrow(ConflictException);
  });

  describe('login', () => {
    it('throws UnauthorizedException if user not found or no password hash', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);
      await expect(service.login({ email: 'missing@test.dev', password: 'pwd' })).rejects.toThrow(
        UnauthorizedException,
      );

      mockUserRepo.findOne.mockResolvedValue({ id: 'u1', passwordHash: null });
      await expect(service.login({ email: 'nopass@test.dev', password: 'pwd' })).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('throws UnauthorizedException if user status is suspended', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'u1',
        passwordHash: 'hash',
        status: 'SUSPENDED',
      });
      await expect(service.login({ email: 'susp@test.dev', password: 'pwd' })).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('logs in successfully with valid password and includes avatarUrl', async () => {
      const hash = await bcrypt.hash('CorrectPassword@123', 10);
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        avatarUrl: 'https://s3.signmap.site/stm-sign-crops/avatars/user-1-abc.png',
        passwordHash: hash,
        status: 'ACTIVE',
      });
      mockUserRoleRepo.find.mockResolvedValue([
        { role: { code: 'DRIVER' }, isActive: true },
      ]);

      const res = await service.login({ email: 'driver@test.dev', password: 'CorrectPassword@123' });
      expect(res.user.email).toBe('driver@test.dev');
      expect(res.user.avatarUrl).toBe('https://s3.signmap.site/stm-sign-crops/avatars/user-1-abc.png');
      expect(res.accessToken).toBe('mock-jwt-token');
      expect(res.user.roles).toEqual(['DRIVER']);
    });

    it('returns avatarUrl as null on login when user has no avatar', async () => {
      const hash = await bcrypt.hash('CorrectPassword@123', 10);
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        passwordHash: hash,
        status: 'ACTIVE',
      });
      mockUserRoleRepo.find.mockResolvedValue([
        { role: { code: 'DRIVER' }, isActive: true },
      ]);

      const res = await service.login({ email: 'driver@test.dev', password: 'CorrectPassword@123' });
      expect(res.user.avatarUrl).toBeNull();
    });
  });

  describe('googleLogin', () => {
    const googleUser = {
      email: 'google@test.dev',
      fullName: 'Google User',
      avatarUrl: null,
      providerUserId: 'google-sub-1',
      emailVerified: true,
    };

    it('issues a token for an ACTIVE existing user', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        email: googleUser.email,
        fullName: googleUser.fullName,
        status: UserStatus.ACTIVE,
      });
      mockUserRoleRepo.find.mockResolvedValue([]);

      const result = await service.googleLogin(googleUser);

      expect(result.accessToken).toBe('mock-jwt-token');
      expect(mockJwtService.sign).toHaveBeenCalledTimes(1);
    });

    it('initializes a driver profile atomically for a new Google user', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);

      await service.googleLogin(googleUser);

      expect(mockManager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO driver_profiles'),
        ['new-user-id'],
      );
    });

    it.each([UserStatus.SUSPENDED, UserStatus.BANNED])(
      'rejects a %s existing user before issuing a token',
      async (status) => {
        mockUserRepo.findOne.mockResolvedValue({
          id: 'user-1',
          email: googleUser.email,
          fullName: googleUser.fullName,
          status,
        });

        await expect(service.googleLogin(googleUser)).rejects.toThrow(UnauthorizedException);
        expect(mockJwtService.sign).not.toHaveBeenCalled();
      },
    );

    it('resolves an existing linked Google identity before matching by email', async () => {
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM "oauth_accounts"') && sql.includes('provider_user_id')) {
          return [{ user_id: 'linked-user-1' }];
        }
        return [];
      });
      mockUserRepo.findOne.mockResolvedValue({
        id: 'linked-user-1',
        email: 'local-email@example.com',
        fullName: 'Linked User',
        status: UserStatus.ACTIVE,
      });
      mockUserRoleRepo.find.mockResolvedValue([]);

      const result = await service.googleLogin({
        ...googleUser,
        email: 'changed-google-email@example.com',
        emailVerified: false,
      });

      expect(result.accessToken).toBe('mock-jwt-token');
      expect(mockUserRepo.findOne).toHaveBeenCalledWith({ where: { id: 'linked-user-1' } });
    });

    it('rejects an unverified Google email before email-based linking', async () => {
      await expect(service.googleLogin({ ...googleUser, emailVerified: false })).rejects.toThrow(UnauthorizedException);
      expect(mockUserRepo.findOne).not.toHaveBeenCalled();
      expect(mockJwtService.sign).not.toHaveBeenCalled();
    });

    it('requires email_verified in a Google ID token', async () => {
      mockConfigService.get.mockReturnValue('google-client-id');
      const verifySpy = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken');
      (verifySpy as any).mockResolvedValue({
        getPayload: () => ({ email: 'google@test.dev', email_verified: false, sub: 'google-sub-1' }),
      } as any);

      await expect(service.googleTokenLogin('id-token')).rejects.toThrow(UnauthorizedException);
      expect(mockUserRepo.findOne).not.toHaveBeenCalled();
      verifySpy.mockRestore();
    });

    it('rejects linking when the local account already has another Google identity', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'local-user-1',
        email: googleUser.email,
        fullName: 'Local User',
        status: UserStatus.ACTIVE,
      });
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('WHERE "user_id" = $1') && sql.includes('"provider" = $2')) {
          return [{ id: 'oauth-1', providerUserId: 'different-google-sub' }];
        }
        return [];
      });

      await expect(service.googleLogin(googleUser)).rejects.toThrow(ConflictException);
      expect(mockJwtService.sign).not.toHaveBeenCalled();
    });

    it('rejects a conflicting OAuth insert instead of silently ignoring it', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'local-user-1',
        email: googleUser.email,
        fullName: 'Local User',
        status: UserStatus.ACTIVE,
      });
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('WHERE "user_id" = $1') && sql.includes('"provider" = $2')) return [];
        if (sql.startsWith('INSERT INTO "oauth_accounts"')) throw { code: '23505' };
        return [];
      });

      await expect(service.googleLogin(googleUser)).rejects.toThrow(ConflictException);
      expect(mockJwtService.sign).not.toHaveBeenCalled();
    });
  });

  describe('getProfile & updateProfile', () => {
    it('getProfile throws if user missing', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);
      await expect(service.getProfile('missing-id')).rejects.toThrow(UnauthorizedException);
    });

    it('getProfile returns user with wallet and profile stats', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        status: 'ACTIVE',
      });
      mockUserRoleRepo.find.mockResolvedValue([
        { role: { code: 'DRIVER' }, isActive: true },
      ]);
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('wallets')) return [{ balance: '150' }];
        return [];
      });

      const res = await service.getProfile('user-1');
      expect(res.id).toBe('user-1');
      expect(res.walletBalance).toBe(150);
      expect(res.roles).toEqual(['DRIVER']);
      expect(res.registeredRoles).toEqual(['DRIVER']);
      expect(res.address).toBeNull();
    });

    it('getProfile returns registeredRoles including inactive roles and user address', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        phone: '0901234567',
        address: '123 Lê Lợi, Phường Bến Thành, TP.HCM',
        avatarUrl: null,
        status: 'ACTIVE',
      });
      mockUserRoleRepo.find.mockImplementation(async (opts: any) => {
        if (opts?.where?.isActive === true) {
          return [{ role: { code: 'DRIVER' }, isActive: true }];
        }
        return [
          { role: { code: 'DRIVER' }, isActive: true },
          { role: { code: 'SURVEYOR' }, isActive: false },
          { role: { code: 'REVIEWER' }, isActive: false },
        ];
      });
      mockDataSource.query.mockResolvedValue([]);

      const res = await service.getProfile('user-1');
      expect(res.address).toBe('123 Lê Lợi, Phường Bến Thành, TP.HCM');
      expect(res.roles).toEqual(['DRIVER']);
      expect(res.registeredRoles).toEqual(['DRIVER', 'SURVEYOR', 'REVIEWER']);
    });

    it('updateProfile updates fields including address and returns refreshed user with registeredRoles', async () => {
      const user = {
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Old Name',
        phone: null,
        address: null,
        avatarUrl: null,
        status: 'ACTIVE',
      };
      mockUserRepo.findOne.mockResolvedValue(user);
      mockUserRepo.save.mockResolvedValue(user);
      mockUserRoleRepo.find.mockImplementation(async (opts: any) => {
        if (opts?.where?.isActive === true) {
          return [{ role: { code: 'DRIVER' }, isActive: true }];
        }
        return [
          { role: { code: 'DRIVER' }, isActive: true },
          { role: { code: 'SURVEYOR' }, isActive: false },
        ];
      });

      const res = await service.updateProfile('user-1', {
        fullName: 'New Name',
        phone: '0901234567',
        address: '45 Nguyễn Huệ, TP.HCM',
        avatarUrl: 'https://s3/pic.jpg',
      });
      expect(res.fullName).toBe('New Name');
      expect(res.phone).toBe('0901234567');
      expect(res.address).toBe('45 Nguyễn Huệ, TP.HCM');
      expect(res.avatarUrl).toBe('https://s3/pic.jpg');
      expect(res.roles).toEqual(['DRIVER']);
      expect(res.registeredRoles).toEqual(['DRIVER', 'SURVEYOR']);
      expect(mockUserRepo.save).toHaveBeenCalled();
    });
  });

  describe('uploadAvatar', () => {
    let mockMinioStorage: { putObject: jest.Mock; getPublicUrl: jest.Mock };
    let serviceWithMinio: AuthService;

    beforeEach(() => {
      mockMinioStorage = {
        putObject: jest.fn().mockResolvedValue(undefined),
        getPublicUrl: jest.fn().mockImplementation((bucket: string, key: string) => `https://s3.signmap.site/${bucket}/${key}`),
      };
      serviceWithMinio = new AuthService(
        mockUserRepo,
        mockUserRoleRepo,
        mockRoleRepo,
        mockWalletRepo,
        mockJwtService,
        mockDataSource,
        mockConfigService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mockMinioStorage as any,
      );
    });

    it('uploads a valid GIF avatar to stm-sign-crops, saves avatarUrl, and returns profile response', async () => {
      const user = {
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        phone: null,
        address: null,
        avatarUrl: null as string | null,
        status: UserStatus.ACTIVE,
      };
      mockUserRepo.findOne.mockResolvedValue(user);
      mockUserRepo.save.mockResolvedValue(user);
      mockUserRoleRepo.find.mockResolvedValue([{ role: { code: 'DRIVER' }, isActive: true }]);

      const gifBuffer = Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii');
      const file = {
        originalname: 'me.gif',
        mimetype: 'image/gif',
        size: gifBuffer.length,
        buffer: gifBuffer,
      } as Express.Multer.File;

      const res = await serviceWithMinio.uploadAvatar('user-1', file);

      expect(mockMinioStorage.putObject).toHaveBeenCalledWith(
        'stm-sign-crops',
        expect.stringMatching(/^avatars\/user-1-[0-9a-f-]+\.gif$/),
        gifBuffer,
        'image/gif',
      );
      expect(mockUserRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'user-1',
          avatarUrl: expect.stringMatching(/^https:\/\/s3\.signmap\.site\/stm-sign-crops\/avatars\/user-1-[0-9a-f-]+\.gif$/),
        }),
      );
      expect(res.avatarUrl).toMatch(/^https:\/\/s3\.signmap\.site\/stm-sign-crops\/avatars\/user-1-[0-9a-f-]+\.gif$/);
      expect(res.id).toBe('user-1');
      expect(res.roles).toEqual(['DRIVER']);
      expect(res.registeredRoles).toEqual(['DRIVER']);
    });

    it('rejects missing or empty file', async () => {
      await expect(serviceWithMinio.uploadAvatar('user-1', undefined)).rejects.toThrow(BadRequestException);
      await expect(
        serviceWithMinio.uploadAvatar('user-1', { mimetype: 'image/png', size: 0, buffer: Buffer.alloc(0) } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects unsupported mime types', async () => {
      const file = {
        mimetype: 'application/pdf',
        size: 10,
        buffer: Buffer.from('%PDF-1.4\n'),
      } as Express.Multer.File;
      await expect(serviceWithMinio.uploadAvatar('user-1', file)).rejects.toThrow(BadRequestException);
    });

    it('accepts files up to 20 MB', async () => {
      const user = {
        id: 'user-1',
        email: 'driver@test.dev',
        fullName: 'Test Driver',
        phone: null,
        address: null,
        avatarUrl: null as string | null,
        status: UserStatus.ACTIVE,
      };
      mockUserRepo.findOne.mockResolvedValue(user);
      mockUserRepo.save.mockResolvedValue(user);
      mockUserRoleRepo.find.mockResolvedValue([{ role: { code: 'DRIVER' }, isActive: true }]);

      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const file = {
        mimetype: 'image/png',
        size: 20 * 1024 * 1024,
        buffer: pngHeader,
      } as Express.Multer.File;
      const res = await serviceWithMinio.uploadAvatar('user-1', file);
      expect(res.avatarUrl).toMatch(/^https:\/\/s3\.signmap\.site\/stm-sign-crops\/avatars\/user-1-[0-9a-f-]+\.png$/);
    });

    it('rejects files larger than 20 MB', async () => {
      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const file = {
        mimetype: 'image/png',
        size: 20 * 1024 * 1024 + 1,
        buffer: pngHeader,
      } as Express.Multer.File;
      await expect(serviceWithMinio.uploadAvatar('user-1', file)).rejects.toThrow(BadRequestException);
    });

    it('rejects files whose magic bytes do not match an accepted image signature', async () => {
      const file = {
        mimetype: 'image/png',
        size: 16,
        buffer: Buffer.from('not-a-real-image'),
      } as Express.Multer.File;
      await expect(serviceWithMinio.uploadAvatar('user-1', file)).rejects.toThrow(BadRequestException);
    });

    it('throws UnauthorizedException if user does not exist', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);
      const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const file = {
        mimetype: 'image/jpeg',
        size: jpegBuffer.length,
        buffer: jpegBuffer,
      } as Express.Multer.File;
      await expect(serviceWithMinio.uploadAvatar('missing-user', file)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('Password Recovery (OTP)', () => {
    it('forgotPassword handles missing email safely', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);
      const res = await service.forgotPassword('missing@test.dev');
      expect(res.sent).toBe(true);
    });

    it('forgotPassword generates OTP and records token', async () => {
      mockUserRepo.findOne.mockResolvedValue({ id: 'u-1', email: 'user@test.dev' });
      const res = await service.forgotPassword('user@test.dev');
      expect(res.sent).toBe(true);
      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO auth_otp_tokens'),
        expect.any(Array),
      );
    });

    it('verifyOtp validates unexpired token', async () => {
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, expires_at FROM auth_otp_tokens')) {
          return [{ id: 'otp-1', expires_at: new Date(Date.now() + 60000) }];
        }
        return [];
      });
      const res = await service.verifyOtp('user@test.dev', '123456');
      expect(res.valid).toBe(true);
    });

    it('verifyOtp rejects invalid or expired token', async () => {
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, expires_at FROM auth_otp_tokens')) {
          return [];
        }
        return [];
      });
      await expect(service.verifyOtp('user@test.dev', 'wrong')).rejects.toThrow(BadRequestException);

      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, expires_at FROM auth_otp_tokens')) {
          return [{ id: 'otp-1', expires_at: new Date(Date.now() - 60000) }];
        }
        return [];
      });
      await expect(service.verifyOtp('user@test.dev', 'expired')).rejects.toThrow(BadRequestException);
    });

    it('resetPassword updates user passwordHash and marks OTP used', async () => {
      mockDataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, expires_at FROM auth_otp_tokens')) {
          return [{ id: 'otp-1', expires_at: new Date(Date.now() + 60000) }];
        }
        return [];
      });
      const user = { id: 'u-1', email: 'user@test.dev', passwordHash: 'old' };
      mockUserRepo.findOne.mockResolvedValue(user);
      mockUserRepo.save.mockResolvedValue(user);

      const res = await service.resetPassword('user@test.dev', '123456', 'NewPassword@123');
      expect(res.reset).toBe(true);
      expect(user.passwordHash).not.toBe('old');
      expect(mockUserRepo.save).toHaveBeenCalled();
    });
  });

  describe('toggleRole (Community role self-management)', () => {
    it('activates SURVEYOR role and initializes surveyor profile', async () => {
      mockUserRepo.findOne.mockResolvedValue({ id: 'user-1', email: 'user@test.dev', status: UserStatus.ACTIVE });
      mockRoleRepo.findOne.mockResolvedValue({ id: 1, code: 'SURVEYOR' });
      mockUserRoleRepo.findOne.mockResolvedValue(null);
      mockUserRoleRepo.find.mockResolvedValue([
        { role: { code: 'DRIVER' } },
        { role: { code: 'SURVEYOR' } },
      ]);

      const result = await service.toggleRole('user-1', 'SURVEYOR', true);

      expect(mockUserRoleRepo.save).toHaveBeenCalled();
      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO surveyor_profiles'),
        ['user-1'],
      );
      expect(result.user.roles).toEqual(['DRIVER', 'SURVEYOR']);
      expect(result.accessToken).toBe('mock-jwt-token');
    });

    it('deactivates SURVEYOR role', async () => {
      mockUserRepo.findOne.mockResolvedValue({ id: 'user-1', email: 'user@test.dev', status: UserStatus.ACTIVE });
      mockRoleRepo.findOne.mockResolvedValue({ id: 1, code: 'SURVEYOR' });
      const existingUserRole = { id: 'ur-1', isActive: true };
      mockUserRoleRepo.findOne.mockResolvedValue(existingUserRole);
      mockUserRoleRepo.find.mockResolvedValue([
        { role: { code: 'DRIVER' } },
      ]);

      const result = await service.toggleRole('user-1', 'surveyor', false);

      expect(existingUserRole.isActive).toBe(false);
      expect(mockUserRoleRepo.save).toHaveBeenCalledWith(existingUserRole);
      expect(result.user.roles).toEqual(['DRIVER']);
    });

    it('rejects toggling non-community roles (ADMIN)', async () => {
      await expect(service.toggleRole('user-1', 'ADMIN', true)).rejects.toThrow(BadRequestException);
    });

    it('rejects if user does not exist', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);
      await expect(service.toggleRole('missing-user', 'SURVEYOR', true)).rejects.toThrow(UnauthorizedException);
    });
  });
});
