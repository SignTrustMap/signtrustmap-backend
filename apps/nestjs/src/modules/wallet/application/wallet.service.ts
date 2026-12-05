import { Injectable, NotFoundException, BadRequestException, ServiceUnavailableException, Optional, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { CreditTransaction, TransactionType } from '../infrastructure/persistence/credit-transaction.entity';
import { PaymentMethod } from '../infrastructure/persistence/payment-method.entity';
import { Wallet } from '../infrastructure/persistence/wallet.entity';
import { PaymentOrder, PaymentStatus } from '../../payments/infrastructure/persistence/payment-order.entity';
import { TopupPackage } from '../../payments/infrastructure/persistence/topup-package.entity';
import { TopUpDto, CustomTopUpDto, CreatePaymentMethodDto } from '../presentation/dto/wallet.dto';
import { RewardEngineService } from '../../rewards/application/reward-engine.service';
import { MomoPaymentService } from '../../payments/application/momo-payment.service';
import { VnpayPaymentService } from '../../payments/application/vnpay-payment.service';
import {
  isCustomTopupPackageName,
  resolveTopUpPricePerCredit,
} from '../../payments/application/payment-settlement.helper';
import { AuditLog } from '../../admin/audit-log.entity';
import { RewardRule } from '../../rewards/infrastructure/persistence/reward-rule.entity';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    @InjectRepository(Wallet) private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(CreditTransaction) private readonly txRepo: Repository<CreditTransaction>,
    @InjectRepository(TopupPackage) private readonly packageRepo: Repository<TopupPackage>,
    @InjectRepository(PaymentOrder) private readonly orderRepo: Repository<PaymentOrder>,
    @InjectRepository(PaymentMethod) private readonly methodRepo: Repository<PaymentMethod>,
    private readonly dataSource: DataSource,
    @Optional() private readonly rewardEngine?: RewardEngineService,
    @Optional() private readonly momoService?: MomoPaymentService,
    @Optional() @InjectRepository(AuditLog) private readonly auditLogRepo?: Repository<AuditLog>,
    @Optional() @InjectRepository(RewardRule) private readonly rewardRuleRepo?: Repository<RewardRule>,
    @Optional() @InjectRepository(CreditRule) private readonly creditRuleRepo?: Repository<CreditRule>,
    @Optional() private readonly vnpayService?: VnpayPaymentService,
  ) { }

  private async ensureWallet(userId: string): Promise<Wallet> {
    let wallet = await this.walletRepo.findOne({ where: { userId } });
    if (!wallet) {
      wallet = this.walletRepo.create({ userId, balance: '0', isFrozen: false });
      wallet = await this.walletRepo.save(wallet);
    }
    return wallet;
  }

  async getWallet(userId: string) {
    const wallet = await this.ensureWallet(userId);
    const recentTransactions = await this.txRepo.find({
      where: { walletId: wallet.id },
      order: { createdAt: 'DESC' },
      take: 20,
    });
    return {
      wallet: {
        id: wallet.id,
        userId: wallet.userId,
        balance: Number(wallet.balance),
        isFrozen: wallet.isFrozen ?? false,
        updatedAt: wallet.updatedAt,
      },
      recentTransactions: recentTransactions.map((t) => ({
        id: t.id,
        amount: t.amount,
        balanceAfter: t.balanceAfter ? Number(t.balanceAfter) : null,
        transactionType: t.transactionType,
        referenceType: t.referenceType,
        referenceId: t.referenceId,
        idempotencyKey: t.idempotencyKey,
        metadata: t.metadata,
        description: t.description,
        createdAt: t.createdAt,
      })),
    };
  }

  async listTransactions(userId: string, q: { page?: number; pageSize?: number; type?: string; from?: string; to?: string }) {
    const wallet = await this.ensureWallet(userId);
    const p = Math.min(Math.max(1, q.page ?? 1), 100000);
    const ps = Math.min(Math.max(1, q.pageSize ?? 20), 100);
    const qb = this.txRepo.createQueryBuilder('t')
      .where('t.walletId = :walletId', { walletId: wallet.id })
      .orderBy('t.createdAt', 'DESC')
      .skip((p - 1) * ps).take(ps);
    if (q.type && Object.values(TransactionType).includes(q.type as TransactionType)) {
      qb.andWhere('t.transactionType = :type', { type: q.type });
    } else if (q.type) {
      return { items: [], total: 0, page: p, pageSize: ps };
    }
    if (q.from) {
      const fromDate = new Date(q.from);
      if (!isNaN(fromDate.getTime())) {
        qb.andWhere('t.createdAt >= :from', { from: fromDate });
      }
    }
    if (q.to) {
      const toDate = new Date(q.to);
      if (!isNaN(toDate.getTime())) {
        qb.andWhere('t.createdAt <= :to', { to: toDate });
      }
    }
    const [items, total] = await qb.getManyAndCount();
    return {
      items: items.map((t) => ({
        id: t.id,
        amount: t.amount,
        balanceAfter: t.balanceAfter ? Number(t.balanceAfter) : null,
        transactionType: t.transactionType,
        referenceType: t.referenceType,
        referenceId: t.referenceId,
        idempotencyKey: t.idempotencyKey,
        metadata: t.metadata,
        description: t.description,
        createdAt: t.createdAt,
      })),
      total,
      page: p,
      pageSize: ps,
      totalPages: Math.ceil(total / ps),
    };
  }

  async listPackages() {
    if (typeof this.packageRepo?.createQueryBuilder === 'function') {
      return this.packageRepo
        .createQueryBuilder('pkg')
        .where('pkg.isActive = true')
        .andWhere("pkg.packageName NOT ILIKE 'Custom % credits'")
        .orderBy('pkg.creditAmount', 'ASC')
        .addOrderBy('pkg.id', 'ASC')
        .getMany();
    }
    const rows = await this.packageRepo.find({
      where: { isActive: true } as any,
      order: { creditAmount: 'ASC' } as any,
    });
    return rows.filter((pkg) => !isCustomTopupPackageName(pkg.packageName));
  }

  async topUp(userId: string, dto: TopUpDto, options?: { baseUrl?: string; ipAddr?: string }) {
    const pkg = await this.packageRepo.findOne({ where: { id: dto.packageId } });
    if (!pkg) throw new NotFoundException(`Top-up package #${dto.packageId} not found`);
    if (!pkg.isActive) throw new NotFoundException(`Top-up package #${dto.packageId} is inactive`);

    const gateway = (dto.gateway || dto.paymentMethod || 'MOCK').toUpperCase();
    if (gateway === 'MOMO') {
      if (!this.momoService) {
        throw new ServiceUnavailableException('Dịch vụ thanh toán MoMo hiện chưa khả dụng.');
      }
      const payload = {
        packageId: dto.packageId,
        ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
      };
      return options
        ? await this.momoService.createPayment(userId, payload, options)
        : await this.momoService.createPayment(userId, payload);
    }

    if (gateway === 'VNPAY') {
      if (!this.vnpayService) {
        throw new ServiceUnavailableException('Dịch vụ thanh toán VNPay hiện chưa khả dụng.');
      }
      const payload = {
        packageId: dto.packageId,
        ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
      };
      return options?.ipAddr
        ? await this.vnpayService.createPayment(userId, payload, { ipAddr: options.ipAddr })
        : await this.vnpayService.createPayment(userId, payload);
    }

    await this.ensureWallet(userId);
    const prefix = gateway === 'VIETQR' ? 'STM-VQR' : gateway === 'MOMO' ? 'STM-MOMO' : 'STM';
    const orderCode = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const order = this.orderRepo.create({
      userId,
      packageId: pkg.id,
      orderCode,
      amountVnd: pkg.priceVnd,
      gateway: gateway === 'VIETQR' ? 'VIETQR' : gateway === 'MOMO' ? 'MOMO' : (dto.gateway || 'MOCK'),
      status: PaymentStatus.PENDING,
      idempotencyKey: dto.idempotencyKey?.trim() || null,
    } as any);
    let saved: PaymentOrder;
    try {
      saved = (await this.orderRepo.save(order as any)) as unknown as PaymentOrder;
    } catch (error: any) {
      if (error?.code !== '23505' || !dto.idempotencyKey) throw error;
      const existing = await this.orderRepo.findOne({
        where: { userId, idempotencyKey: dto.idempotencyKey.trim() },
      });
      if (!existing) throw error;
      return {
        paymentOrder: {
          id: existing.id,
          orderCode: existing.orderCode,
          packageId: existing.packageId,
          packageName: pkg.packageName,
          amountVnd: existing.amountVnd,
          creditAmount: pkg.creditAmount,
          gateway: existing.gateway,
          status: existing.status,
          createdAt: existing.createdAt,
        },
        idempotentReplay: true,
      };
    }

    const amountVnd = Math.round(Number(pkg.priceVnd));

    if (gateway === 'VIETQR') {
      const bankId = process.env.VIETQR_BANK_ID || 'MB';
      const accountNo = process.env.VIETQR_ACCOUNT_NO || '0912345678';
      const accountName = process.env.VIETQR_ACCOUNT_NAME || 'SIGNTRUSTMAP';
      const qrCodeUrl = `https://img.vietqr.io/image/${bankId}-${accountNo}-compact2.png?amount=${amountVnd}&addInfo=${encodeURIComponent(saved.orderCode)}&accountName=${encodeURIComponent(accountName)}`;
      return {
        paymentOrder: {
          id: saved.id,
          orderCode: saved.orderCode,
          packageId: saved.packageId,
          packageName: pkg.packageName,
          amountVnd: saved.amountVnd,
          creditAmount: pkg.creditAmount,
          gateway: 'VIETQR',
          status: saved.status,
          createdAt: saved.createdAt,
        },
        payUrl: qrCodeUrl,
        qrCodeUrl,
        deeplink: qrCodeUrl,
        bankInfo: {
          bankId,
          accountNo,
          accountName,
          amount: amountVnd,
          transferContent: saved.orderCode,
        },
        message: 'VietQR payment order created successfully',
      };
    }

    if (gateway === 'MOMO') {
      const isProd = process.env.NODE_ENV === 'production';
      const defaultAppUrl = isProd ? 'https://api.signmap.site' : 'http://localhost:3000';
      const appUrl = (process.env.APP_URL || process.env.API_BASE_URL || defaultAppUrl).replace(/\/$/, '');
      const simulateBaseUrl = (options?.baseUrl || process.env.MOMO_SIMULATE_BASE_URL || `${appUrl}/api/v1`).replace(/\/$/, '');
      const payUrl = `${simulateBaseUrl}/payments/momo/simulate/${saved.orderCode}`;
      const deeplink = `momo://app?action=payWithApp&orderId=${saved.orderCode}&amount=${amountVnd}`;
      const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(payUrl)}`;
      return {
        paymentOrder: {
          id: saved.id,
          orderCode: saved.orderCode,
          packageId: saved.packageId,
          packageName: pkg.packageName,
          amountVnd: saved.amountVnd,
          creditAmount: pkg.creditAmount,
          gateway: 'MOMO',
          status: saved.status,
          createdAt: saved.createdAt,
        },
        payUrl,
        paymentUrl: payUrl,
        deeplink,
        qrCodeUrl,
        orderId: saved.orderCode,
        amount: amountVnd,
        resultCode: 0,
        message: 'MoMo sandbox payment session created',
      };
    }

    const isProd = process.env.NODE_ENV === 'production';
    const defaultAppUrl = isProd ? 'https://api.signmap.site' : 'http://localhost:3000';
    const defaultAppUrlClean = (process.env.APP_URL || process.env.API_BASE_URL || defaultAppUrl).replace(/\/$/, '');
    const defaultSimUrl = (options?.baseUrl || process.env.MOMO_SIMULATE_BASE_URL || `${defaultAppUrlClean}/api/v1`).replace(/\/$/, '');
    const defaultPayUrl = `${defaultSimUrl}/payments/momo/simulate/${saved.orderCode}`;
    return {
      paymentOrder: {
        id: saved.id, orderCode: saved.orderCode, packageId: saved.packageId,
        packageName: pkg.packageName, amountVnd: saved.amountVnd,
        creditAmount: pkg.creditAmount, gateway: saved.gateway,
        status: saved.status, createdAt: saved.createdAt,
      },
      payUrl: defaultPayUrl,
      paymentUrl: defaultPayUrl,
      qrCodeUrl: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(saved.orderCode)}`,
      message: 'Payment order created. Complete via gateway callback.',
    };
  }

  async topUpCustom(userId: string, dto: CustomTopUpDto, options?: { baseUrl?: string; ipAddr?: string }) {
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < 10 || amount > 10000) {
      throw new BadRequestException('amount must be an integer in [10, 10000]');
    }

    const gateway = (dto.gateway || dto.paymentMethod || 'MOCK').toUpperCase();
    if (gateway === 'MOMO') {
      if (!this.momoService) {
        throw new ServiceUnavailableException('Dịch vụ thanh toán MoMo hiện chưa khả dụng.');
      }
      const payload = {
        customAmount: amount,
        ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
      };
      return options
        ? await this.momoService.createPayment(userId, payload, options)
        : await this.momoService.createPayment(userId, payload);
    }

    if (gateway === 'VNPAY') {
      if (!this.vnpayService) {
        throw new ServiceUnavailableException('Dịch vụ thanh toán VNPay hiện chưa khả dụng.');
      }
      const payload = {
        customAmount: amount,
        ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
      };
      return options?.ipAddr
        ? await this.vnpayService.createPayment(userId, payload, { ipAddr: options.ipAddr })
        : await this.vnpayService.createPayment(userId, payload);
    }

    await this.ensureWallet(userId);
    // Price rule: 1 credit = 1000 VND (configurable via credit_rules table)
    const pricePerCredit = await resolveTopUpPricePerCredit(
      this.creditRuleRepo,
      this.dataSource,
    );
    const amountVnd = String(amount * pricePerCredit);
    const formattedVnd = Number(amountVnd).toFixed(2);
    // Reuse an exact active preset package if one matches, otherwise reference fallback package #1
    // without inserting dynamic "Custom <N> credits" rows into topup_packages.
    let packageId = 1;
    try {
      const matchingPkg = await this.packageRepo.findOne({
        where: { creditAmount: amount, priceVnd: formattedVnd, isActive: true } as any,
      });
      if (matchingPkg?.id && !isCustomTopupPackageName(matchingPkg.packageName)) {
        packageId = matchingPkg.id;
      } else {
        const fallbackPkg = await this.packageRepo.findOne({ where: { id: 1 } as any });
        if (fallbackPkg?.id) {
          packageId = fallbackPkg.id;
        } else if (typeof this.packageRepo.find === 'function') {
          const [firstPkg] = await this.packageRepo.find({ order: { id: 'ASC' }, take: 1 } as any);
          if (firstPkg?.id) packageId = firstPkg.id;
        }
      }
    } catch { }
    const prefix = gateway === 'VIETQR' ? 'STM-CUSTOM-VQR' : gateway === 'MOMO' ? 'STM-CUSTOM-MOMO' : 'STM-CUSTOM';
    const orderCode = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const order = this.orderRepo.create({
      userId, packageId,
      orderCode, amountVnd,
      gateway: gateway === 'VIETQR' ? 'VIETQR' : gateway === 'MOMO' ? 'MOMO' : (dto.gateway || 'MOCK'),
      status: PaymentStatus.PENDING,
      idempotencyKey: dto.idempotencyKey?.trim() || null,
    } as any);
    let saved: PaymentOrder;
    try {
      saved = (await this.orderRepo.save(order as any)) as unknown as PaymentOrder;
    } catch (error: any) {
      if (error?.code !== '23505' || !dto.idempotencyKey) throw error;
      const existing = await this.orderRepo.findOne({
        where: { userId, idempotencyKey: dto.idempotencyKey.trim() },
      });
      if (!existing) throw error;
      return {
        paymentOrder: {
          id: existing.id,
          orderCode: existing.orderCode,
          packageId: existing.packageId,
          packageName: `Custom ${amount} credits`,
          amountVnd: existing.amountVnd,
          creditAmount: amount,
          gateway: existing.gateway,
          status: existing.status,
          createdAt: existing.createdAt,
        },
        idempotentReplay: true,
      };
    }

    const numAmountVnd = Math.round(Number(amountVnd));

    if (gateway === 'VIETQR') {
      const bankId = process.env.VIETQR_BANK_ID || 'MB';
      const accountNo = process.env.VIETQR_ACCOUNT_NO || '0912345678';
      const accountName = process.env.VIETQR_ACCOUNT_NAME || 'SIGNTRUSTMAP';
      const qrCodeUrl = `https://img.vietqr.io/image/${bankId}-${accountNo}-compact2.png?amount=${numAmountVnd}&addInfo=${encodeURIComponent(saved.orderCode)}&accountName=${encodeURIComponent(accountName)}`;
      return {
        paymentOrder: {
          id: saved.id,
          orderCode: saved.orderCode,
          packageId: saved.packageId,
          customAmount: amount,
          amountVnd,
          gateway: 'VIETQR',
          status: saved.status,
          createdAt: saved.createdAt,
        },
        payUrl: qrCodeUrl,
        qrCodeUrl,
        deeplink: qrCodeUrl,
        bankInfo: {
          bankId,
          accountNo,
          accountName,
          amount: numAmountVnd,
          transferContent: saved.orderCode,
        },
        message: 'VietQR custom payment order created successfully',
      };
    }

    if (gateway === 'MOMO') {
      const isProd = process.env.NODE_ENV === 'production';
      const defaultAppUrl = isProd ? 'https://api.signmap.site' : 'http://localhost:3000';
      const appUrl = (process.env.APP_URL || process.env.API_BASE_URL || defaultAppUrl).replace(/\/$/, '');
      const simulateBaseUrl = (options?.baseUrl || process.env.MOMO_SIMULATE_BASE_URL || `${appUrl}/api/v1`).replace(/\/$/, '');
      const payUrl = `${simulateBaseUrl}/payments/momo/simulate/${saved.orderCode}`;
      const deeplink = `momo://app?action=payWithApp&orderId=${saved.orderCode}&amount=${numAmountVnd}`;
      const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(payUrl)}`;
      return {
        paymentOrder: {
          id: saved.id,
          orderCode: saved.orderCode,
          packageId: saved.packageId,
          customAmount: amount,
          amountVnd,
          gateway: 'MOMO',
          status: saved.status,
          createdAt: saved.createdAt,
        },
        payUrl,
        paymentUrl: payUrl,
        deeplink,
        qrCodeUrl,
        orderId: saved.orderCode,
        amount: numAmountVnd,
        resultCode: 0,
        message: 'MoMo sandbox custom payment session created',
      };
    }

    // Override credit amount for custom orders (stored in note / callback payload)
    const isProd = process.env.NODE_ENV === 'production';
    const defaultAppUrl = isProd ? 'https://api.signmap.site' : 'http://localhost:3000';
    const customAppUrl = (process.env.APP_URL || process.env.API_BASE_URL || defaultAppUrl).replace(/\/$/, '');
    const customSimUrl = (options?.baseUrl || process.env.MOMO_SIMULATE_BASE_URL || `${customAppUrl}/api/v1`).replace(/\/$/, '');
    const customPayUrl = `${customSimUrl}/payments/momo/simulate/${saved.orderCode}`;
    return {
      paymentOrder: {
        id: saved.id, orderCode: saved.orderCode, packageId: saved.packageId,
        customAmount: amount, amountVnd, gateway: saved.gateway, status: saved.status, createdAt: saved.createdAt,
      },
      payUrl: customPayUrl,
      paymentUrl: customPayUrl,
      qrCodeUrl: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(saved.orderCode)}`,
      message: `Custom order: ${amount} credits for ${amountVnd} VND. Complete via payment gateway.`,
    };
  }

  async claimDailyReward(userId: string) {
    await this.ensureWallet(userId);
    const bonus = 25;
    const today = new Date().toISOString().split('T')[0];
    const idempotencyKey = `daily_claim:${userId}:${today}`;

    // Check if user already claimed today via transactions log
    const existing = await this.txRepo.findOne({
      where: { userId, referenceType: 'daily_reward_claim', referenceId: today } as any,
    });
    if (existing) {
      const walletInfo = await this.getWallet(userId);
      return {
        creditsAdded: 0,
        newBalance: walletInfo.wallet.balance,
        message: 'Daily reward already claimed today',
      };
    }

    await this.creditUser(
      userId,
      bonus,
      TransactionType.DAILY_TASK_REWARD,
      'daily_reward_claim',
      today,
      'Phần thưởng điểm danh hàng ngày',
      { idempotencyKey },
    );
    const walletInfo = await this.getWallet(userId);
    return {
      creditsAdded: bonus,
      newBalance: walletInfo.wallet.balance,
      message: `Đã nhận thành công +${bonus} credits điểm danh!`,
    };
  }

  // ── Saved payment methods ──
  async listPaymentMethods(userId: string) {
    try {
      return await this.methodRepo.find({ where: { userId }, order: { isDefault: 'DESC', createdAt: 'DESC' } as any });
    } catch {
      return [];
    }
  }

  async addPaymentMethod(userId: string, dto: CreatePaymentMethodDto) {
    // Validate last4 and expiry
    if (!/^\d{4}$/.test(dto.cardLast4)) throw new BadRequestException('cardLast4 must be 4 digits');
    const row = this.methodRepo.create({
      userId, cardHolderName: dto.cardHolderName, cardLast4: dto.cardLast4,
      cardBrand: (dto.cardBrand ?? 'VISA').toUpperCase(),
      expiryMonth: dto.expiryMonth, expiryYear: dto.expiryYear,
      isDefault: dto.isDefault ?? false,
    } as any);
    if ((dto.isDefault ?? false) === true) {
      await this.methodRepo.update({ userId } as any, { isDefault: false } as any);
    }
    return this.methodRepo.save(row);
  }

  async removePaymentMethod(userId: string, methodId: string) {
    const m = await this.methodRepo.findOne({ where: { id: methodId } as any });
    if (!m) throw new NotFoundException('PaymentMethod ' + methodId + ' not found');
    if (m.userId !== userId) throw new BadRequestException('PaymentMethod does not belong to you');
    await this.methodRepo.delete({ id: methodId } as any);
    return { deleted: true, id: methodId };
  }

  // ── Internal: credit a user (used by Consensus / Survey / Revalidation) ──
  async creditUser(
    userId: string,
    amount: number,
    type: TransactionType,
    referenceType: string | null,
    referenceId: string | null,
    description: string,
    options?: { idempotencyKey?: string; metadata?: Record<string, any> },
  ): Promise<{ walletId: string; newBalance: number; txId: string; idempotentReplay?: boolean }> {
    if (!amount || amount <= 0) {
      // nothing to credit
      const w = await this.ensureWallet(userId);
      return { walletId: w.id, newBalance: Number(w.balance), txId: '' };
    }

    if (options?.idempotencyKey) {
      const existing = await this.txRepo.findOne({ where: { idempotencyKey: options.idempotencyKey } });
      if (existing) {
        const w = await this.ensureWallet(userId);
        return {
          walletId: existing.walletId,
          newBalance: existing.balanceAfter ? Number(existing.balanceAfter) : Number(w.balance),
          txId: existing.id,
          idempotentReplay: true,
        };
      }
    }

    return this.dataSource.transaction(async (manager) => {
      if (options?.idempotencyKey) {
        const existingInTx = await manager.findOne(CreditTransaction, {
          where: { idempotencyKey: options.idempotencyKey },
        });
        if (existingInTx) {
          const w = await manager.findOne(Wallet, { where: { id: existingInTx.walletId } });
          return {
            walletId: existingInTx.walletId,
            newBalance: existingInTx.balanceAfter ? Number(existingInTx.balanceAfter) : Number(w?.balance ?? 0),
            txId: existingInTx.id,
            idempotentReplay: true,
          };
        }
      }

      let wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        wallet = manager.create(Wallet, { userId, balance: '0', isFrozen: false } as any);
        wallet = await manager.save(wallet);
      }

      if (options?.idempotencyKey) {
        const existingAfterWalletLock = await manager.findOne(CreditTransaction, {
          where: { idempotencyKey: options.idempotencyKey },
        });
        if (existingAfterWalletLock) {
          const balance = existingAfterWalletLock.balanceAfter
            ? Number(existingAfterWalletLock.balanceAfter)
            : Number(wallet.balance);
          return {
            walletId: existingAfterWalletLock.walletId,
            newBalance: balance,
            txId: existingAfterWalletLock.id,
            idempotentReplay: true,
          };
        }
      }

      if (wallet.isFrozen) {
        throw new BadRequestException('Wallet is frozen. Credit operation rejected.');
      }

      const newBal = BigInt(wallet.balance) + BigInt(amount);
      await manager.update(Wallet, { id: wallet.id }, { balance: newBal.toString() });

      const tx = manager.create(CreditTransaction, {
        walletId: wallet.id,
        amount,
        balanceAfter: newBal.toString(),
        transactionType: type,
        idempotencyKey: options?.idempotencyKey ?? null,
        referenceType,
        referenceId,
        metadata: options?.metadata ?? {},
        description,
      } as any);
      const savedTx = await manager.save(tx);
      return { walletId: wallet.id, newBalance: Number(newBal), txId: savedTx.id };
    });
  }

  // ── Internal: deduct credits (used by FastAPI navigation sessions) ──
  async deductUser(
    userId: string,
    amount: number,
    type: TransactionType,
    referenceType: string | null,
    referenceId: string | null,
    description: string,
    options?: { idempotencyKey?: string; metadata?: Record<string, any> },
  ): Promise<{ walletId: string; newBalance: number; txId: string; idempotentReplay?: boolean }> {
    if (!amount || amount <= 0) throw new BadRequestException('Deduction amount must be positive');
    const pos = Math.abs(amount);

    if (options?.idempotencyKey) {
      const existing = await this.txRepo.findOne({ where: { idempotencyKey: options.idempotencyKey } });
      if (existing) {
        const w = await this.ensureWallet(userId);
        return {
          walletId: existing.walletId,
          newBalance: existing.balanceAfter ? Number(existing.balanceAfter) : Number(w.balance),
          txId: existing.id,
          idempotentReplay: true,
        };
      }
    }

    return this.dataSource.transaction(async (manager) => {
      if (options?.idempotencyKey) {
        const existingInTx = await manager.findOne(CreditTransaction, {
          where: { idempotencyKey: options.idempotencyKey },
        });
        if (existingInTx) {
          const w = await manager.findOne(Wallet, { where: { id: existingInTx.walletId } });
          return {
            walletId: existingInTx.walletId,
            newBalance: existingInTx.balanceAfter ? Number(existingInTx.balanceAfter) : Number(w?.balance ?? 0),
            txId: existingInTx.id,
            idempotentReplay: true,
          };
        }
      }

      const wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new BadRequestException(`No wallet found for user ${userId}`);

      if (options?.idempotencyKey) {
        const existingAfterWalletLock = await manager.findOne(CreditTransaction, {
          where: { idempotencyKey: options.idempotencyKey },
        });
        if (existingAfterWalletLock) {
          return {
            walletId: existingAfterWalletLock.walletId,
            newBalance: existingAfterWalletLock.balanceAfter
              ? Number(existingAfterWalletLock.balanceAfter)
              : Number(wallet.balance),
            txId: existingAfterWalletLock.id,
            idempotentReplay: true,
          };
        }
      }

      if (wallet.isFrozen) {
        throw new BadRequestException('Wallet is frozen. Deduction operation rejected.');
      }

      const cur = BigInt(wallet.balance);
      if (cur < BigInt(pos)) throw new BadRequestException('Insufficient balance');

      const newBal = cur - BigInt(pos);
      await manager.update(Wallet, { id: wallet.id }, { balance: newBal.toString() });

      const tx = manager.create(CreditTransaction, {
        walletId: wallet.id,
        amount: -pos,
        balanceAfter: newBal.toString(),
        transactionType: type,
        idempotencyKey: options?.idempotencyKey ?? null,
        referenceType,
        referenceId,
        metadata: options?.metadata ?? {},
        description,
      } as any);
      const savedTx = await manager.save(tx);
      return { walletId: wallet.id, newBalance: Number(newBal), txId: savedTx.id };
    });
  }

  // ── Admin: Manual adjustment with mandatory audit reason ──
  async manualAdjustment(
    adminUserId: string,
    targetWalletIdOrUserId: string,
    dto: { amount: number; reason: string; referenceType?: string; referenceId?: string; idempotencyKey?: string },
    ip?: string,
  ): Promise<{ walletId: string; userId: string; oldBalance: number; newBalance: number; txId: string }> {
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      throw new BadRequestException('Adjustment amount must be a non-zero integer');
    }
    if (!dto.reason || dto.reason.trim().length < 5) {
      throw new BadRequestException('A descriptive audit reason (at least 5 characters) is required for manual adjustments');
    }

    if (dto.idempotencyKey) {
      const existing = await this.txRepo.findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) {
        const w = await this.walletRepo.findOne({ where: { id: existing.walletId } });
        return {
          walletId: existing.walletId,
          userId: w?.userId ?? '',
          oldBalance: Number(existing.balanceAfter ?? 0) - existing.amount,
          newBalance: existing.balanceAfter ? Number(existing.balanceAfter) : Number(w?.balance ?? 0),
          txId: existing.id,
        };
      }
    }

    return this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(Wallet, {
        where: [{ id: targetWalletIdOrUserId }, { userId: targetWalletIdOrUserId }],
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        throw new NotFoundException(`Wallet not found for identifier ${targetWalletIdOrUserId}`);
      }

      if (wallet.isFrozen) {
        throw new BadRequestException('Target wallet is frozen. Unfreeze before adjusting.');
      }

      const cur = BigInt(wallet.balance);
      const delta = BigInt(amount);
      const newBal = cur + delta;

      if (newBal < 0n) {
        throw new BadRequestException(
          `Adjustment would result in negative balance (${newBal.toString()}). Current balance is ${cur.toString()}.`,
        );
      }

      await manager.update(Wallet, { id: wallet.id }, { balance: newBal.toString() });

      const tx = manager.create(CreditTransaction, {
        walletId: wallet.id,
        amount,
        balanceAfter: newBal.toString(),
        transactionType: TransactionType.MANUAL_ADJUSTMENT,
        idempotencyKey: dto.idempotencyKey ?? null,
        referenceType: dto.referenceType ?? 'admin_adjustment',
        referenceId: dto.referenceId ?? null,
        metadata: {
          adjustedBy: adminUserId,
          reason: dto.reason.trim(),
          ip: ip ?? null,
        },
        description: `Manual adjustment by admin: ${dto.reason.trim()}`,
      } as any);
      const savedTx = await manager.save(tx);

      try {
        if (typeof manager.getRepository === 'function') {
          const auditRepo = manager.getRepository(AuditLog);
          await auditRepo.save(
            auditRepo.create({
              userId: adminUserId,
              action: 'MANUAL_WALLET_ADJUSTMENT',
              resourceName: 'wallets',
              resourceId: wallet.id,
              oldValues: { balance: cur.toString() },
              newValues: { balance: newBal.toString(), amount, reason: dto.reason.trim() },
              ipAddress: ip ?? null,
            }),
          );
        } else if (typeof manager.save === 'function') {
          await manager.save(AuditLog, {
            userId: adminUserId,
            action: 'MANUAL_WALLET_ADJUSTMENT',
            resourceName: 'wallets',
            resourceId: wallet.id,
            oldValues: { balance: cur.toString() },
            newValues: { balance: newBal.toString(), amount, reason: dto.reason.trim() },
            ipAddress: ip ?? null,
          });
        }
      } catch { }

      return {
        walletId: wallet.id,
        userId: wallet.userId,
        oldBalance: Number(cur),
        newBalance: Number(newBal),
        txId: savedTx.id,
      };
    });
  }

  // ── Admin: Freeze or unfreeze a wallet ──
  async freezeWallet(
    adminUserId: string,
    targetWalletIdOrUserId: string,
    freeze: boolean,
    reason?: string,
    ip?: string,
  ): Promise<{ walletId: string; userId: string; isFrozen: boolean }> {
    return this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(Wallet, {
        where: [{ id: targetWalletIdOrUserId }, { userId: targetWalletIdOrUserId }],
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        throw new NotFoundException(`Wallet not found for identifier ${targetWalletIdOrUserId}`);
      }

      const oldFrozen = wallet.isFrozen;
      wallet.isFrozen = freeze;
      await manager.save(wallet);

      try {
        if (typeof manager.getRepository === 'function') {
          const auditRepo = manager.getRepository(AuditLog);
          await auditRepo.save(
            auditRepo.create({
              userId: adminUserId,
              action: 'FREEZE_WALLET',
              resourceName: 'wallets',
              resourceId: wallet.id,
              oldValues: { isFrozen: oldFrozen },
              newValues: { isFrozen: freeze, reason: reason ?? null },
              ipAddress: ip ?? null,
            }),
          );
        } else if (typeof manager.save === 'function') {
          await manager.save(AuditLog, {
            userId: adminUserId,
            action: 'FREEZE_WALLET',
            resourceName: 'wallets',
            resourceId: wallet.id,
            oldValues: { isFrozen: oldFrozen },
            newValues: { isFrozen: freeze, reason: reason ?? null },
            ipAddress: ip ?? null,
          });
        }
      } catch { }

      return {
        walletId: wallet.id,
        userId: wallet.userId,
        isFrozen: wallet.isFrozen,
      };
    });
  }

  /** Resolve reward amount for a given transaction type from `reward_rules` or `credit_rules`. Fallback to defaults. */
  async resolveRewardAmount(
    type: TransactionType,
    fallback: number,
    userId?: string,
    context?: { reliabilityScore?: number; candidateCount?: number },
  ): Promise<number> {
    if (this.rewardEngine && userId) {
      try {
        const evalRes = await this.rewardEngine.calculateReward(userId, type, context);
        if (evalRes.eligible) return evalRes.amount;
        return 0; // daily limit reached
      } catch { }
    }
    try {
      const rRepo =
        this.rewardRuleRepo ??
        (typeof this.dataSource?.getRepository === 'function'
          ? this.dataSource.getRepository(RewardRule)
          : null);
      if (rRepo && typeof rRepo.findOne === 'function') {
        const rule = await rRepo.findOne({
          where: { activityType: type as any, isActive: true },
        });
        if (rule && Number.isFinite(Number(rule.baseAmount))) return Number(rule.baseAmount);
      }

      const cRepo =
        this.creditRuleRepo ??
        (typeof this.dataSource?.getRepository === 'function'
          ? this.dataSource.getRepository(CreditRule)
          : null);
      if (cRepo && typeof cRepo.findOne === 'function') {
        const cRule = await cRepo.findOne({
          where: { transactionType: type, isActive: true },
        });
        if (cRule && Number.isFinite(Number(cRule.rewardAmount))) return Number(cRule.rewardAmount);
      }
    } catch {
      // table may not have rows yet
    }
    return fallback;
  }
}
