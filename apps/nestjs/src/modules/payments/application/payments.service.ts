import {
  Injectable,
  NotFoundException,
  BadRequestException,
  UnauthorizedException,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import * as crypto from 'crypto';
import { PaymentOrder, PaymentStatus } from '../infrastructure/persistence/payment-order.entity';
import { PaymentCallback } from '../infrastructure/persistence/payment-callback.entity';
import { TopupPackage } from '../infrastructure/persistence/topup-package.entity';
import { Wallet } from '../../wallet/infrastructure/persistence/wallet.entity';
import { CreditTransaction } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { PaymentWebhookDto } from '../presentation/dto/payment-webhook.dto';
import { QueryMyPaymentOrdersDto } from '../presentation/dto/admin-payments.dto';
import {
  isCustomOrderCode,
  isCustomTopupPackageName,
  notifyPaymentSucceeded,
  resolveOrderCreditAmount,
  resolveTopUpPricePerCredit,
  settlePaymentOrderInTransaction,
} from './payment-settlement.helper';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectRepository(PaymentOrder) private orders: Repository<PaymentOrder>,
    @InjectRepository(PaymentCallback) private callbacks: Repository<PaymentCallback>,
    @InjectRepository(TopupPackage) private packages: Repository<TopupPackage>,
    @InjectRepository(Wallet) private wallets: Repository<Wallet>,
    @InjectRepository(CreditTransaction) private txRepo: Repository<CreditTransaction>,
    private readonly dataSource: DataSource,
    @Optional()
    @InjectRepository(CreditRule)
    private readonly creditRuleRepo?: Repository<CreditRule>,
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {}

  /**
   * Retrieves active credit top-up packages (excluding ad-hoc custom rows)
   */
  async listPackages() {
    if (typeof this.packages?.createQueryBuilder === 'function') {
      return this.packages
        .createQueryBuilder('pkg')
        .where('pkg.isActive = true')
        .andWhere("pkg.packageName NOT ILIKE 'Custom % credits'")
        .orderBy('pkg.id', 'ASC')
        .getMany();
    }
    const rows = await this.packages.find({
      where: { isActive: true },
      order: { id: 'ASC' },
    });
    return rows.filter((pkg) => !isCustomTopupPackageName(pkg.packageName));
  }

  /**
   * Lists the authenticated user's own payment orders with package metadata
   */
  async listMyOrders(userId: string, query: QueryMyPaymentOrdersDto = {}) {
    const page = Math.min(Math.max(1, query.page ?? 1), 100000);
    const pageSize = Math.min(Math.max(1, query.pageSize ?? 20), 100);

    const qb = this.orders
      .createQueryBuilder('po')
      .where('po.userId = :userId', { userId })
      .orderBy('po.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    if (query.status) {
      qb.andWhere('po.status = :status', { status: query.status });
    }
    if (query.gateway?.trim()) {
      qb.andWhere('UPPER(po.gateway) = UPPER(:gateway)', { gateway: query.gateway.trim() });
    }

    const [orders, total] = await qb.getManyAndCount();
    const pkgIds = Array.from(new Set(orders.map((o) => o.packageId).filter((id) => id != null)));
    const pkgMap = new Map<number, TopupPackage>();
    if (pkgIds.length > 0 && typeof this.packages?.createQueryBuilder === 'function') {
      const pkgs = await this.packages
        .createQueryBuilder('pkg')
        .where('pkg.id IN (:...pkgIds)', { pkgIds })
        .getMany();
      for (const pkg of pkgs) pkgMap.set(pkg.id, pkg);
    }

    return {
      items: orders.map((order) => {
        const pkg = pkgMap.get(order.packageId);
        return {
          ...order,
          amountVnd: Number(order.amountVnd),
          package: pkg
            ? {
                id: pkg.id,
                packageName: pkg.packageName,
                creditAmount: pkg.creditAmount,
                priceVnd: Number(pkg.priceVnd),
              }
            : null,
        };
      }),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  /**
   * Retrieves a single payment order owned by the authenticated user
   */
  async getMyOrder(userId: string, orderCode: string) {
    const order = await this.orders.findOne({ where: { userId, orderCode } });
    if (!order) {
      throw new NotFoundException(`PaymentOrder with orderCode "${orderCode}" not found`);
    }
    const pkg = await this.packages.findOne({ where: { id: order.packageId } });
    return {
      ...order,
      amountVnd: Number(order.amountVnd),
      package: pkg
        ? {
            id: pkg.id,
            packageName: pkg.packageName,
            creditAmount: pkg.creditAmount,
            priceVnd: Number(pkg.priceVnd),
          }
        : null,
    };
  }

  /**
   * Validates HMAC-SHA256 webhook signature against configured secret
   */
  verifyWebhookSignature(dto: PaymentWebhookDto, signature?: string): boolean {
    const secret = process.env.PAYMENT_WEBHOOK_SECRET;

    if (!secret) {
      throw new UnauthorizedException('Missing PAYMENT_WEBHOOK_SECRET configuration');
    }

    if (!signature) {
      throw new UnauthorizedException('Missing webhook signature');
    }

    const secretKey = secret;
    const cleanSig = signature.startsWith('sha256=') ? signature.slice(7) : signature;

    const payloadStr = JSON.stringify(dto);
    const expectedPayloadSig = crypto
      .createHmac('sha256', secretKey)
      .update(payloadStr)
      .digest('hex');

    const expectedOrderCodeSig = crypto
      .createHmac('sha256', secretKey)
      .update(dto.orderCode)
      .digest('hex');

    const matchesPayload = this.safeCompare(cleanSig, expectedPayloadSig);
    const matchesOrderCode = this.safeCompare(cleanSig, expectedOrderCodeSig);

    if (!matchesPayload && !matchesOrderCode) {
      this.logger.warn(`Invalid webhook signature for order ${dto.orderCode}`);
      throw new UnauthorizedException('Invalid webhook signature');
    }

    return true;
  }

  private safeCompare(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'utf-8'), Buffer.from(b, 'utf-8'));
  }

  // POST /api/v1/payments/webhook — simulated gateway callback (FR 4.8 / Flow 11)
  // Idempotency: second SUCCESS callback on same orderCode is ignored (no double credit).
  async handleWebhook(dto: PaymentWebhookDto, signature?: string) {
    const isValid = this.verifyWebhookSignature(dto, signature);

    const order = await this.orders.findOne({ where: { orderCode: dto.orderCode } });
    if (!order) throw new NotFoundException(`PaymentOrder with orderCode "${dto.orderCode}" not found`);

    const rawPayload: any = dto.rawPayload ?? {
      orderCode: dto.orderCode,
      gateway: dto.gateway ?? order.gateway,
      status: dto.status,
      amountVnd: dto.amountVnd ?? order.amountVnd,
    };

    const pkg = await this.packages.findOne({ where: { id: order.packageId } });
    const customOrder = isCustomOrderCode(order.orderCode);
    if (!pkg && !customOrder) {
      throw new NotFoundException(`Top-up package #${order.packageId} not found`);
    }

    const pricePerCredit = customOrder
      ? await resolveTopUpPricePerCredit(this.creditRuleRepo, this.dataSource)
      : 1000;
    const creditToAdd = resolveOrderCreditAmount(order, pkg, pricePerCredit);
    const descriptionLabel = customOrder
      ? `Custom ${creditToAdd} credits`
      : pkg?.packageName ?? `Package #${order.packageId}`;

    // Always record the callback row first (audit)
    const normalizedStatus = dto.status.toUpperCase();

    // Write callback row (outside tx so it is never rolled back even if later logic fails)
    const cb = this.callbacks.create({ paymentOrderId: order.id, rawPayload, isValid });
    const savedCb = await this.callbacks.save(cb);
    savedCb.isValid = isValid;
    savedCb.processedAt = new Date();
    await this.callbacks.save(savedCb);

    if (!isValid) throw new BadRequestException('Invalid payment callback');

    if (normalizedStatus === 'FAILED' || normalizedStatus === 'EXPIRED') {
      const map: Record<string, PaymentStatus> = { FAILED: PaymentStatus.FAILED, EXPIRED: PaymentStatus.EXPIRED };
      order.status = map[normalizedStatus];
      await this.orders.save(order);
      return { callbackId: savedCb.id, orderId: order.id, orderCode: order.orderCode, status: order.status, message: `Order marked ${order.status}` };
    }

    if (normalizedStatus !== 'SUCCESS')
      throw new BadRequestException(`Unsupported status "${dto.status}"; expected SUCCESS|FAILED|EXPIRED`);

    // SUCCESS — if already SUCCESS, idempotency guard: do not double-credit
    if (order.status === PaymentStatus.SUCCESS) {
      return { callbackId: savedCb.id, orderId: order.id, orderCode: order.orderCode, status: PaymentStatus.SUCCESS, credited: false, message: 'Order already settled — callback ignored (idempotency)' };
    }

    // Atomic: set order SUCCESS, credit wallet, insert credit transaction
    const settled = await this.dataSource.transaction(async (manager) =>
      settlePaymentOrderInTransaction(manager, {
        orderId: order.id,
        creditAmount: creditToAdd,
        description: `Top-up ${descriptionLabel} via ${order.gateway} (${order.orderCode})`,
      }),
    );

    if (settled.alreadySettled) {
      return {
        callbackId: savedCb.id,
        orderId: settled.order.id,
        orderCode: settled.order.orderCode,
        status: PaymentStatus.SUCCESS,
        credited: false,
        message: 'Already settled inside transaction — no double credit',
      };
    }

    if (settled.credited) {
      await notifyPaymentSucceeded(
        this.notificationsService,
        {
          userId: settled.order.userId,
          orderId: settled.order.id,
          orderCode: settled.order.orderCode,
          gateway: settled.order.gateway,
          creditAmount: settled.creditAmount,
          amountVnd: settled.order.amountVnd,
        },
        this.logger,
      );
    }

    return {
      callbackId: savedCb.id,
      orderId: settled.order.id,
      orderCode: settled.order.orderCode,
      status: PaymentStatus.SUCCESS,
      credited: true,
      creditAmount: settled.creditAmount,
      walletBalance: settled.walletBalance,
      transaction: settled.transaction
        ? {
            id: settled.transaction.id,
            amount: settled.transaction.amount,
            type: settled.transaction.transactionType,
          }
        : null,
    };
  }
}
