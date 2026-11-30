import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  createMockDataSource,
  createMockRepository,
  MockDataSource,
  MockRepository,
} from '../../../common/test/mock-repository';
import { RewardEngineService } from '../../rewards/application/reward-engine.service';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';
import { RewardRule } from '../../rewards/infrastructure/persistence/reward-rule.entity';
import { WalletService } from './wallet.service';
import { Wallet } from '../infrastructure/persistence/wallet.entity';
import {
  CreditTransaction,
  TransactionType,
} from '../infrastructure/persistence/credit-transaction.entity';
import { TopupPackage } from '../../payments/infrastructure/persistence/topup-package.entity';
import { PaymentOrder } from '../../payments/infrastructure/persistence/payment-order.entity';
import { PaymentMethod } from '../infrastructure/persistence/payment-method.entity';
import { AuditLog } from '../../admin/audit-log.entity';

describe('WalletService (Phase 1 Ledger & Double-Entry Tests)', () => {
  let service: WalletService;
  let walletRepo: any;
  let txRepo: any;
  let packageRepo: any;
  let orderRepo: any;
  let methodRepo: any;
  let dataSource: any;
  let mockManager: any;

  beforeEach(() => {
    walletRepo = {
      findOne: jest.fn(),
      create: jest.fn((dto: any) => ({ id: 'w-1', ...dto }) as Wallet),
      save: jest.fn(async (w: any) => w),
      update: jest.fn().mockResolvedValue({ affected: 1 } as any),
    };

    txRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((dto: any) => ({ id: 'tx-1', createdAt: new Date(), ...dto }) as CreditTransaction),
      save: jest.fn(async (t: any) => ({ id: 'tx-1', createdAt: new Date(), ...t })),
      createQueryBuilder: jest.fn(),
    };

    packageRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((dto: any) => dto as any),
      save: jest.fn(async (dto: any) => dto),
    };

    orderRepo = {
      create: jest.fn((dto: any) => dto as any),
      save: jest.fn(async (dto: any) => dto),
      findOne: jest.fn(),
    };

    methodRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn((dto: any) => dto as any),
      save: jest.fn(async (dto: any) => dto),
      update: jest.fn(),
      delete: jest.fn(),
    };

    mockManager = {
      findOne: jest.fn(),
      create: jest.fn((entityClass: any, dto: any) => ({ id: 'mock-id', ...dto })),
      save: jest.fn(async (entity: any) => entity),
      update: jest.fn().mockResolvedValue({ affected: 1 } as any),
      query: jest.fn().mockResolvedValue([]),
    };

    dataSource = {
      transaction: jest.fn(async (callback: any) => callback(mockManager)),
      query: jest.fn().mockResolvedValue([]),
    };

    service = new WalletService(
      walletRepo as unknown as Repository<Wallet>,
      txRepo as unknown as Repository<CreditTransaction>,
      packageRepo as unknown as Repository<TopupPackage>,
      orderRepo as unknown as Repository<PaymentOrder>,
      methodRepo as unknown as Repository<PaymentMethod>,
      dataSource as unknown as DataSource,
    );
  });

  describe('ensureWallet and getWallet', () => {
    it('creates a new wallet if user does not have one', async () => {
      walletRepo.findOne.mockResolvedValue(null);
      txRepo.find.mockResolvedValue([]);

      const result = await service.getWallet('user-1');

      expect(walletRepo.create).toHaveBeenCalledWith({ userId: 'user-1', balance: '0', isFrozen: false });
      expect(walletRepo.save).toHaveBeenCalled();
      expect(result.wallet.balance).toBe(0);
      expect(result.wallet.isFrozen).toBe(false);
    });

    it('returns existing wallet balance and recent transactions with ledger metadata', async () => {
      const existingWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '500',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };
      const existingTx: CreditTransaction = {
        id: 'tx-1',
        walletId: 'w-1',
        amount: 50,
        balanceAfter: '500',
        transactionType: TransactionType.SURVEY_REWARD,
        idempotencyKey: 'idemp-1',
        referenceType: 'survey_submission',
        referenceId: 'sub-1',
        metadata: { submissionId: 'sub-1' },
        description: 'Survey reward',
        createdAt: new Date(),
        wallet: existingWallet,
      };

      walletRepo.findOne.mockResolvedValue(existingWallet);
      txRepo.find.mockResolvedValue([existingTx]);

      const result = await service.getWallet('user-1');

      expect(result.wallet.balance).toBe(500);
      expect(result.wallet.isFrozen).toBe(false);
      expect(result.recentTransactions).toHaveLength(1);
      expect(result.recentTransactions[0].balanceAfter).toBe(500);
      expect(result.recentTransactions[0].idempotencyKey).toBe('idemp-1');
    });
  });

  describe('creditUser (Pessimistic Locking & Idempotency)', () => {
    it('credits user atomically with pessimistic lock and records balanceAfter', async () => {
      const existingWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockImplementation(async (entityClass: any, options: any) => {
        if (entityClass === Wallet) {
          expect(options.lock).toEqual({ mode: 'pessimistic_write' });
          return existingWallet;
        }
        return null;
      });

      const res = await service.creditUser(
        'user-1',
        25,
        TransactionType.SURVEY_REWARD,
        'survey',
        's-1',
        'Survey reward',
        { idempotencyKey: 'key-credit-1' },
      );

      expect(dataSource.transaction).toHaveBeenCalled();
      expect(mockManager.update).toHaveBeenCalledWith(Wallet, { id: 'w-1' }, { balance: '125' });
      expect(mockManager.create).toHaveBeenCalledWith(
        CreditTransaction,
        expect.objectContaining({
          walletId: 'w-1',
          amount: 25,
          balanceAfter: '125',
          idempotencyKey: 'key-credit-1',
          transactionType: TransactionType.SURVEY_REWARD,
        }),
      );
      expect(res.newBalance).toBe(125);
    });

    it('rejects credit if the target wallet is frozen', async () => {
      const frozenWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: true,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockImplementation(async (entityClass: any) => {
        if (entityClass === Wallet) return frozenWallet;
        return null;
      });

      await expect(
        service.creditUser('user-1', 25, TransactionType.SURVEY_REWARD, null, null, 'Test credit'),
      ).rejects.toThrow(BadRequestException);
    });

    it('replays existing transaction without duplicating credit when idempotencyKey matches', async () => {
      const existingTx: CreditTransaction = {
        id: 'tx-existing',
        walletId: 'w-1',
        amount: 50,
        balanceAfter: '150',
        transactionType: TransactionType.REVALIDATION_REWARD,
        idempotencyKey: 'duplicate-key-1',
        referenceType: 'revalidation_task',
        referenceId: 'task-1',
        metadata: {},
        description: 'Revalidation reward',
        createdAt: new Date(),
        wallet: {} as any,
      };

      txRepo.findOne.mockResolvedValue(existingTx);
      walletRepo.findOne.mockResolvedValue({ id: 'w-1', balance: '150' } as any);

      const res = await service.creditUser(
        'user-1',
        50,
        TransactionType.REVALIDATION_REWARD,
        'revalidation_task',
        'task-1',
        'Revalidation reward',
        { idempotencyKey: 'duplicate-key-1' },
      );

      expect(res.idempotentReplay).toBe(true);
      expect(res.txId).toBe('tx-existing');
      expect(res.newBalance).toBe(150);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rechecks idempotency after acquiring the wallet lock', async () => {
      const wallet = { id: 'w-1', userId: 'user-1', balance: '100', isFrozen: false };
      const existingTx = {
        id: 'tx-race',
        walletId: 'w-1',
        amount: 25,
        balanceAfter: '125',
      };
      txRepo.findOne.mockResolvedValue(null);
      mockManager.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(wallet)
        .mockResolvedValueOnce(existingTx);

      const result = await service.creditUser(
        'user-1',
        25,
        TransactionType.SURVEY_REWARD,
        null,
        null,
        'Survey reward',
        { idempotencyKey: 'race-key-1' },
      );

      expect(result.idempotentReplay).toBe(true);
      expect(result.txId).toBe('tx-race');
      expect(mockManager.update).not.toHaveBeenCalled();
      expect(mockManager.save).not.toHaveBeenCalled();
    });
  });

  describe('deductUser (Pessimistic Locking & Overdraft Prevention)', () => {
    it('deducts user atomically with pessimistic lock and records balanceAfter', async () => {
      const existingWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '200',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockImplementation(async (entityClass: any, options: any) => {
        if (entityClass === Wallet) {
          expect(options.lock).toEqual({ mode: 'pessimistic_write' });
          return existingWallet;
        }
        return null;
      });

      const res = await service.deductUser(
        'user-1',
        30,
        TransactionType.NAVIGATION_FEE,
        'navigation_session',
        'nav-1',
        'Trip fee',
        { idempotencyKey: 'key-deduct-1' },
      );

      expect(dataSource.transaction).toHaveBeenCalled();
      expect(mockManager.update).toHaveBeenCalledWith(Wallet, { id: 'w-1' }, { balance: '170' });
      expect(mockManager.create).toHaveBeenCalledWith(
        CreditTransaction,
        expect.objectContaining({
          walletId: 'w-1',
          amount: -30,
          balanceAfter: '170',
          idempotencyKey: 'key-deduct-1',
          transactionType: TransactionType.NAVIGATION_FEE,
        }),
      );
      expect(res.newBalance).toBe(170);
    });

    it('throws BadRequestException when user has insufficient balance', async () => {
      const existingWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '20',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockImplementation(async (entityClass: any) => {
        if (entityClass === Wallet) return existingWallet;
        return null;
      });

      await expect(
        service.deductUser('user-1', 50, TransactionType.NAVIGATION_FEE, null, null, 'Fee'),
      ).rejects.toThrow('Insufficient balance');
    });

    it('rejects deduction when wallet is frozen', async () => {
      const frozenWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '200',
        isFrozen: true,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockImplementation(async (entityClass: any) => {
        if (entityClass === Wallet) return frozenWallet;
        return null;
      });

      await expect(
        service.deductUser('user-1', 20, TransactionType.NAVIGATION_FEE, null, null, 'Fee'),
      ).rejects.toThrow('Wallet is frozen');
    });
  });

  describe('manualAdjustment (Admin Audit & Strict Non-Negative Check)', () => {
    it('applies positive manual adjustment and logs audit trail', async () => {
      const targetWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockResolvedValue(targetWallet);

      const res = await service.manualAdjustment(
        'admin-1',
        'w-1',
        {
          amount: 50,
          reason: 'Correction for false rejection appeal',
          referenceType: 'appeal',
          referenceId: 'app-1',
        },
        '127.0.0.1',
      );

      expect(mockManager.update).toHaveBeenCalledWith(Wallet, { id: 'w-1' }, { balance: '150' });
      expect(mockManager.save).toHaveBeenCalledWith(
        AuditLog,
        expect.objectContaining({
          userId: 'admin-1',
          action: 'MANUAL_WALLET_ADJUSTMENT',
          resourceId: 'w-1',
        }),
      );
      expect(res.oldBalance).toBe(100);
      expect(res.newBalance).toBe(150);
    });

    it('applies negative manual adjustment when balance permits', async () => {
      const targetWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockResolvedValue(targetWallet);

      const res = await service.manualAdjustment(
        'admin-1',
        'w-1',
        {
          amount: -40,
          reason: 'Duplicate payout correction',
        },
      );

      expect(mockManager.update).toHaveBeenCalledWith(Wallet, { id: 'w-1' }, { balance: '60' });
      expect(res.oldBalance).toBe(100);
      expect(res.newBalance).toBe(60);
    });

    it('prevents adjustment that would cause negative balance', async () => {
      const targetWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '30',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockResolvedValue(targetWallet);

      await expect(
        service.manualAdjustment('admin-1', 'w-1', {
          amount: -50,
          reason: 'Excessive debit',
        }),
      ).rejects.toThrow('Adjustment would result in negative balance');
    });

    it('requires a reason of at least 5 characters', async () => {
      await expect(
        service.manualAdjustment('admin-1', 'w-1', {
          amount: 50,
          reason: 'fix',
        }),
      ).rejects.toThrow('at least 5 characters');
    });

    it('throws NotFoundException if target wallet does not exist', async () => {
      mockManager.findOne.mockResolvedValue(null);

      await expect(
        service.manualAdjustment('admin-1', 'w-999', {
          amount: 50,
          reason: 'Valid reason here',
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('freezeWallet', () => {
    it('freezes an active wallet and records audit log', async () => {
      const targetWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: false,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockResolvedValue(targetWallet);

      const res = await service.freezeWallet('admin-1', 'w-1', true, 'Suspicious fraud investigation', '10.0.0.1');

      expect(targetWallet.isFrozen).toBe(true);
      expect(mockManager.save).toHaveBeenCalledWith(targetWallet);
      expect(mockManager.save).toHaveBeenCalledWith(
        AuditLog,
        expect.objectContaining({
          userId: 'admin-1',
          action: 'FREEZE_WALLET',
          resourceId: 'w-1',
        }),
      );
      expect(res.isFrozen).toBe(true);
    });

    it('unfreezes a frozen wallet', async () => {
      const targetWallet: Wallet = {
        id: 'w-1',
        userId: 'user-1',
        balance: '100',
        isFrozen: true,
        updatedAt: new Date(),
        user: {} as any,
      };

      mockManager.findOne.mockResolvedValue(targetWallet);

      const res = await service.freezeWallet('admin-1', 'w-1', false, 'Account appeal approved');

      expect(targetWallet.isFrozen).toBe(false);
      expect(res.isFrozen).toBe(false);
    });
  });

  describe('topUp and topUpCustom with MoMo Gateway', () => {
    it('creates MOCK payment order when gateway is default', async () => {
      packageRepo.findOne.mockResolvedValue({ id: 1, packageName: 'Starter', priceVnd: '50000', creditAmount: 50, isActive: true });
      orderRepo.save.mockImplementation(async (o: any) => ({ ...o, id: 'ord-1', createdAt: new Date() }));
      walletRepo.findOne.mockResolvedValue({ id: 'w-1', userId: 'user-1', balance: '0' });

      const res = await service.topUp('user-1', { packageId: 1 });
      expect(res.paymentOrder.gateway).toBe('MOCK');
      expect(res.paymentOrder.amountVnd).toBe('50000');
    });

    it('delegates to momoService when gateway is MOMO', async () => {
      const mockMomoService = {
        createPayment: jest.fn().mockResolvedValue({ payUrl: 'https://test-payment.momo.vn/pay', orderId: 'STM-1' }),
      };
      packageRepo.findOne.mockResolvedValue({ id: 1, packageName: 'Starter', priceVnd: '50000', creditAmount: 50, isActive: true });

      const serviceWithMomo = new WalletService(
        walletRepo,
        txRepo,
        packageRepo,
        orderRepo,
        methodRepo,
        dataSource,
        undefined,
        mockMomoService as any,
      );

      const res: any = await serviceWithMomo.topUp('user-1', { packageId: 1, gateway: 'MOMO' });
      expect(mockMomoService.createPayment).toHaveBeenCalledWith('user-1', { packageId: 1 });
      expect(res.payUrl).toBe('https://test-payment.momo.vn/pay');
    });

    it('replays a MOCK payment order when the database reports an idempotency conflict', async () => {
      packageRepo.findOne.mockResolvedValue({ id: 1, packageName: 'Starter', priceVnd: '50000', creditAmount: 50, isActive: true });
      walletRepo.findOne.mockResolvedValue({ id: 'w-1', userId: 'user-1', balance: '0' });
      orderRepo.save.mockRejectedValueOnce({ code: '23505' });
      orderRepo.findOne.mockResolvedValue({
        id: 'ord-1', orderCode: 'STM-1', packageId: 1, amountVnd: '50000',
        gateway: 'MOCK', status: 'PENDING', createdAt: new Date(),
      });

      const res: any = await service.topUp('user-1', { packageId: 1, idempotencyKey: 'payment-key-1' });

      expect(res.idempotentReplay).toBe(true);
      expect(res.paymentOrder.id).toBe('ord-1');
      expect(orderRepo.findOne).toHaveBeenCalledWith({ where: { userId: 'user-1', idempotencyKey: 'payment-key-1' } });
    });

    it('delegates custom topUp to momoService when gateway is MOMO', async () => {
      const mockMomoService = {
        createPayment: jest.fn().mockResolvedValue({ payUrl: 'https://test-payment.momo.vn/pay', customAmount: 50 }),
      };

      const serviceWithMomo = new WalletService(
        walletRepo,
        txRepo,
        packageRepo,
        orderRepo,
        methodRepo,
        dataSource,
        undefined,
        mockMomoService as any,
      );

      const res: any = await serviceWithMomo.topUpCustom('user-1', { amount: 50, gateway: 'MOMO' });
      expect(mockMomoService.createPayment).toHaveBeenCalledWith('user-1', { customAmount: 50 });
      expect(res.payUrl).toBe('https://test-payment.momo.vn/pay');
    });

    it('creates VietQR payment order with standard QR URL and bank info', async () => {
      packageRepo.findOne.mockResolvedValue({ id: 1, packageName: 'Starter', priceVnd: '50000', creditAmount: 50, isActive: true });
      walletRepo.findOne.mockResolvedValue({ id: 'w-1', userId: 'user-1', balance: '0' });
      orderRepo.create.mockReturnValue({
        id: 'ord-vqr-1',
        orderCode: 'STM-VQR-TEST',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'VIETQR',
        status: 'PENDING',
      });
      orderRepo.save.mockResolvedValue({
        id: 'ord-vqr-1',
        orderCode: 'STM-VQR-TEST',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'VIETQR',
        status: 'PENDING',
        createdAt: new Date(),
      });

      const res: any = await service.topUp('user-1', { packageId: 1, gateway: 'VIETQR' });
      expect(res.paymentOrder.gateway).toBe('VIETQR');
      expect(res.qrCodeUrl).toContain('https://img.vietqr.io/image/');
      expect(res.bankInfo).toBeDefined();
      expect(res.bankInfo.bankId).toBeDefined();
      expect(res.bankInfo.transferContent).toBe('STM-VQR-TEST');
    });

    it('falls back to sandbox order when MoMo gateway fails with BadGatewayException', async () => {
      packageRepo.findOne.mockResolvedValue({ id: 1, packageName: 'Starter', priceVnd: '50000', creditAmount: 50, isActive: true });
      walletRepo.findOne.mockResolvedValue({ id: 'w-1', userId: 'user-1', balance: '0' });
      const mockMomoService = {
        createPayment: jest.fn().mockRejectedValue(new Error('MoMo gateway timeout')),
      };
      orderRepo.create.mockReturnValue({
        id: 'ord-momo-fb',
        orderCode: 'STM-MOMO-FB',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'MOMO',
        status: 'PENDING',
      });
      orderRepo.save.mockResolvedValue({
        id: 'ord-momo-fb',
        orderCode: 'STM-MOMO-FB',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'MOMO',
        status: 'PENDING',
        createdAt: new Date(),
      });

      const serviceWithFailingMomo = new WalletService(
        walletRepo,
        txRepo,
        packageRepo,
        orderRepo,
        methodRepo,
        dataSource,
        undefined,
        mockMomoService as any,
      );

      const res: any = await serviceWithFailingMomo.topUp('user-1', { packageId: 1, gateway: 'MOMO' });
      expect(res.paymentOrder.gateway).toBe('MOMO');
      expect(res.qrCodeUrl).toBeDefined();
      expect(res.payUrl).toContain('/payments/momo/simulate/');
      expect(res.message).toContain('MoMo sandbox payment session created');
    });

    it('topUpCustom does not insert rows into topup_packages and listPackages excludes custom rows', async () => {
      const qb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          { id: 1, packageName: 'Starter', priceVnd: '50000.00', creditAmount: 100, isActive: true },
        ]),
      };
      packageRepo.createQueryBuilder = jest.fn().mockReturnValue(qb);

      const pkgs = await service.listPackages();
      expect(qb.andWhere).toHaveBeenCalledWith("pkg.packageName NOT ILIKE 'Custom % credits'");
      expect(pkgs).toHaveLength(1);

      walletRepo.findOne.mockResolvedValue({ id: 'w-1', userId: 'user-1', balance: '0' });
      packageRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 1, packageName: 'Starter', priceVnd: '50000.00', creditAmount: 100, isActive: true });
      orderRepo.create.mockImplementation((dto: any) => ({ id: 'ord-custom-1', ...dto }));
      orderRepo.save.mockImplementation(async (o: any) => ({ ...o, createdAt: new Date() }));

      const res: any = await service.topUpCustom('user-1', { amount: 36, gateway: 'VIETQR' });

      expect(packageRepo.create).not.toHaveBeenCalled();
      expect(packageRepo.save).not.toHaveBeenCalled();
      expect(res.paymentOrder.orderCode).toMatch(/^STM-CUSTOM-VQR-/);
      expect(res.paymentOrder.packageId).toBe(1);
      expect(res.paymentOrder.amountVnd).toBe('36000');
    });
  });

  describe('DI module & extended branch coverage (transactions, freeze, daily claim, reward rules)', () => {
    let diService: WalletService;
    let diWalletRepo: MockRepository<Wallet>;
    let diTxRepo: MockRepository<CreditTransaction>;
    let diPackageRepo: MockRepository<TopupPackage>;
    let diOrderRepo: MockRepository<PaymentOrder>;
    let diMethodRepo: MockRepository<PaymentMethod>;
    let diRewardRuleRepo: MockRepository<RewardRule>;
    let diCreditRuleRepo: MockRepository<CreditRule>;
    let diAuditRepo: MockRepository<AuditLog>;
    let diDataSource: MockDataSource;
    let rewardEngine: jest.Mocked<Pick<RewardEngineService, 'calculateReward'>>;

    beforeEach(async () => {
      diWalletRepo = createMockRepository<Wallet>();
      diTxRepo = createMockRepository<CreditTransaction>();
      diPackageRepo = createMockRepository<TopupPackage>();
      diOrderRepo = createMockRepository<PaymentOrder>();
      diMethodRepo = createMockRepository<PaymentMethod>();
      diRewardRuleRepo = createMockRepository<RewardRule>();
      diCreditRuleRepo = createMockRepository<CreditRule>();
      diAuditRepo = createMockRepository<AuditLog>();
      rewardEngine = { calculateReward: jest.fn() };

      const repoMap = new Map<unknown, MockRepository>([
        [Wallet, diWalletRepo],
        [CreditTransaction, diTxRepo],
        [AuditLog, diAuditRepo],
      ]);
      diDataSource = createMockDataSource(repoMap);

      const moduleRef = await Test.createTestingModule({
        providers: [
          WalletService,
          { provide: getRepositoryToken(Wallet), useValue: diWalletRepo },
          { provide: getRepositoryToken(CreditTransaction), useValue: diTxRepo },
          { provide: getRepositoryToken(TopupPackage), useValue: diPackageRepo },
          { provide: getRepositoryToken(PaymentOrder), useValue: diOrderRepo },
          { provide: getRepositoryToken(PaymentMethod), useValue: diMethodRepo },
          { provide: DataSource, useValue: diDataSource },
          { provide: RewardEngineService, useValue: rewardEngine },
          { provide: getRepositoryToken(RewardRule), useValue: diRewardRuleRepo },
          { provide: getRepositoryToken(CreditRule), useValue: diCreditRuleRepo },
        ],
      }).compile();

      diService = moduleRef.get(WalletService);
    });

    it('listTransactions applies valid type/date filters and short-circuits invalid type', async () => {
      diWalletRepo.findOne!.mockResolvedValue({ id: 'w-di', userId: 'u-1', balance: '100' });

      const empty = await diService.listTransactions('u-1', { type: 'UNKNOWN_TYPE' });
      expect(empty).toEqual({ items: [], total: 0, page: 1, pageSize: 20 });

      const qb = diTxRepo.createQueryBuilder!();
      qb.getManyAndCount.mockResolvedValueOnce([
        [
          {
            id: 'tx-di-1',
            amount: 10,
            balanceAfter: '110',
            transactionType: TransactionType.REVIEW_REWARD,
            referenceType: 'candidate',
            referenceId: 'c-1',
            idempotencyKey: null,
            metadata: {},
            description: 'Reward',
            createdAt: new Date('2026-11-01T00:00:00Z'),
          },
        ],
        1,
      ]);

      const pageRes = await diService.listTransactions('u-1', {
        page: 2,
        pageSize: 10,
        type: TransactionType.REVIEW_REWARD,
        from: '2026-11-01T00:00:00Z',
        to: '2026-11-30T23:59:59Z',
      });

      expect(qb.andWhere).toHaveBeenCalledWith('t.transactionType = :type', {
        type: TransactionType.REVIEW_REWARD,
      });
      expect(qb.skip).toHaveBeenCalledWith(10);
      expect(qb.take).toHaveBeenCalledWith(10);
      expect(pageRes.total).toBe(1);
      expect(pageRes.items[0].balanceAfter).toBe(110);
    });

    it('freezeWallet freezes target wallet with audit log and throws NotFoundException when missing', async () => {
      diDataSource.manager.findOne.mockResolvedValueOnce(null);
      await expect(diService.freezeWallet('admin-1', 'missing-w', true, 'Fraud')).rejects.toThrow(
        NotFoundException,
      );

      diDataSource.manager.findOne.mockResolvedValueOnce({
        id: 'w-di',
        userId: 'u-1',
        balance: '100',
        isFrozen: false,
      });
      const res = await diService.freezeWallet('admin-1', 'w-di', true, 'Abuse', '127.0.0.1');
      expect(res).toEqual({ walletId: 'w-di', userId: 'u-1', isFrozen: true });
      expect(diAuditRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'FREEZE_WALLET',
          resourceId: 'w-di',
          userId: 'admin-1',
        }),
      );
    });

    it('claimDailyReward returns zero when already claimed today and credits 25 otherwise', async () => {
      diWalletRepo.findOne!.mockResolvedValue({
        id: 'w-di',
        userId: 'u-1',
        balance: '100',
        isFrozen: false,
        updatedAt: new Date(),
      });
      diTxRepo.find.mockResolvedValue([]);
      diTxRepo.findOne!.mockResolvedValueOnce({ id: 'existing-claim' });

      const already = await diService.claimDailyReward('u-1');
      expect(already.creditsAdded).toBe(0);

      diTxRepo.findOne!.mockResolvedValue(null);
      diDataSource.manager.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'w-di', userId: 'u-1', balance: '100', isFrozen: false });

      const claimed = await diService.claimDailyReward('u-1');
      expect(claimed.creditsAdded).toBe(25);
    });

    it('resolveRewardAmount respects RewardEngineService, RewardRule, CreditRule, and fallback', async () => {
      rewardEngine.calculateReward.mockResolvedValueOnce({ eligible: true, amount: 42 } as never);
      await expect(
        diService.resolveRewardAmount(TransactionType.REVIEW_REWARD, 5, 'u-1'),
      ).resolves.toBe(42);

      rewardEngine.calculateReward.mockResolvedValueOnce({ eligible: false, amount: 0 } as never);
      await expect(
        diService.resolveRewardAmount(TransactionType.REVIEW_REWARD, 5, 'u-1'),
      ).resolves.toBe(0);

      diRewardRuleRepo.findOne!.mockResolvedValueOnce({ baseAmount: 18 });
      await expect(
        diService.resolveRewardAmount(TransactionType.SURVEY_REWARD, 5),
      ).resolves.toBe(18);

      diRewardRuleRepo.findOne!.mockResolvedValueOnce(null);
      diCreditRuleRepo.findOne!.mockResolvedValueOnce({ rewardAmount: 12 });
      await expect(
        diService.resolveRewardAmount(TransactionType.SURVEY_REWARD, 5),
      ).resolves.toBe(12);

      diRewardRuleRepo.findOne!.mockResolvedValueOnce(null);
      diCreditRuleRepo.findOne!.mockResolvedValueOnce(null);
      await expect(
        diService.resolveRewardAmount(TransactionType.SURVEY_REWARD, 7),
      ).resolves.toBe(7);
    });
  });
});

