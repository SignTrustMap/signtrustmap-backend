import {
  Injectable,
  NotFoundException,
  BadRequestException,
  BadGatewayException,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import * as crypto from 'crypto';
import { getVnpayConfig, VnpayConfig } from '../../../config/vnpay.config';
import {
  PaymentOrder,
  PaymentStatus,
} from '../infrastructure/persistence/payment-order.entity';
import { PaymentCallback } from '../infrastructure/persistence/payment-callback.entity';
import { TopupPackage } from '../infrastructure/persistence/topup-package.entity';
import { Wallet } from '../../wallet/infrastructure/persistence/wallet.entity';
import { CreditTransaction } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { Notification } from '../../notifications/notification.entity';
import { CreateVnpayPaymentDto } from '../presentation/dto/create-vnpay-payment.dto';
import { VnpayCallbackQueryDto } from '../presentation/dto/vnpay-callback.dto';
import {
  isCustomTopupPackageName,
  notifyPaymentSucceeded,
  resolveOrderCreditAmount,
  resolveTopUpPricePerCredit,
  settlePaymentOrderInTransaction,
} from './payment-settlement.helper';

export interface VnpayQueryResponse {
  vnp_ResponseId?: string;
  vnp_Command?: string;
  vnp_ResponseCode: string;
  vnp_Message?: string;
  vnp_TmnCode?: string;
  vnp_TxnRef?: string;
  vnp_Amount?: string | number;
  vnp_BankCode?: string;
  vnp_PayDate?: string;
  vnp_TransactionNo?: string;
  vnp_TransactionType?: string;
  vnp_TransactionStatus?: string;
  vnp_OrderInfo?: string;
  vnp_SecureHash?: string;
}

@Injectable()
export class VnpayPaymentService {
  private readonly logger = new Logger(VnpayPaymentService.name);
  private readonly config: VnpayConfig;

  constructor(
    @InjectRepository(PaymentOrder)
    private readonly orderRepo: Repository<PaymentOrder>,
    @InjectRepository(PaymentCallback)
    private readonly callbackRepo: Repository<PaymentCallback>,
    @InjectRepository(TopupPackage)
    private readonly packageRepo: Repository<TopupPackage>,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(CreditTransaction)
    private readonly txRepo: Repository<CreditTransaction>,
    private readonly dataSource: DataSource,
    @Optional()
    @InjectRepository(CreditRule)
    private readonly creditRuleRepo?: Repository<CreditRule>,
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {
    this.config = getVnpayConfig();
  }

  /**
   * Formats a Date as yyyyMMddHHmmss in Asia/Ho_Chi_Minh (UTC+7), as required by VNPay.
   */
  formatVnpayDate(date: Date): string {
    const utcPlus7 = new Date(date.getTime() + 7 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
      `${utcPlus7.getUTCFullYear()}` +
      `${pad(utcPlus7.getUTCMonth() + 1)}` +
      `${pad(utcPlus7.getUTCDate())}` +
      `${pad(utcPlus7.getUTCHours())}` +
      `${pad(utcPlus7.getUTCMinutes())}` +
      `${pad(utcPlus7.getUTCSeconds())}`
    );
  }

  /**
   * Normalizes client IP addresses (IPv6 loopback / IPv4-mapped IPv6) to an IPv4 string for VNPay.
   */
  normalizeIpAddress(rawIp?: string | null): string {
    if (!rawIp) return '127.0.0.1';
    const first = rawIp.split(',')[0].trim();
    if (!first || first === '::1') return '127.0.0.1';
    if (first.startsWith('::ffff:')) return first.slice(7);
    return first;
  }

  /**
   * Encodes a VNPay query parameter value according to VNPay 2.1.0 specification
   * (application/x-www-form-urlencoded where spaces are '+').
   */
  private encodeVnpayValue(value: string): string {
    return encodeURIComponent(value).replace(/%20/g, '+');
  }

  /**
   * Builds canonical sorted query string (excluding vnp_SecureHash / vnp_SecureHashType).
   */
  buildSignData(params: Record<string, string | number | undefined | null>): string {
    const keys = Object.keys(params)
      .filter(
        (key) =>
          key !== 'vnp_SecureHash' &&
          key !== 'vnp_SecureHashType' &&
          params[key] !== undefined &&
          params[key] !== null &&
          String(params[key]) !== '',
      )
      .sort();

    return keys
      .map((key) => `${encodeURIComponent(key)}=${this.encodeVnpayValue(String(params[key]))}`)
      .join('&');
  }

  /**
   * Computes HMAC-SHA512 hex signature using VNPay hash secret.
   */
  sign(rawData: string): string {
    return crypto
      .createHmac('sha512', this.config.hashSecret)
      .update(Buffer.from(rawData, 'utf-8'))
      .digest('hex');
  }

  /**
   * Verifies VNPay callback (IPN / Return) HMAC-SHA512 signature in constant time.
   */
  verifySignature(params: VnpayCallbackQueryDto | Record<string, any>): boolean {
    const providedHash = params?.vnp_SecureHash;
    if (!providedHash || typeof providedHash !== 'string' || !this.config.hashSecret) {
      return false;
    }

    const signData = this.buildSignData(params as Record<string, any>);
    const expectedHash = this.sign(signData).toLowerCase();
    const actualHash = providedHash.trim().toLowerCase();

    if (expectedHash.length !== actualHash.length) {
      return false;
    }

    return crypto.timingSafeEqual(
      Buffer.from(expectedHash, 'utf-8'),
      Buffer.from(actualHash, 'utf-8'),
    );
  }

  /**
   * Initiates a VNPay payment session and returns the signed checkout URL.
   */
  async createPayment(
    userId: string,
    dto: CreateVnpayPaymentDto,
    options?: { ipAddr?: string; returnUrl?: string },
  ) {
    if (
      process.env.NODE_ENV !== 'test' &&
      (!this.config.tmnCode || !this.config.hashSecret)
    ) {
      throw new ServiceUnavailableException(
        'Chưa cấu hình biến môi trường VNPay (VNPAY_TMN_CODE, VNPAY_HASH_SECRET).',
      );
    }

    const idempotencyKey = dto.idempotencyKey?.trim();
    if (idempotencyKey) {
      const existing = await this.orderRepo.findOne({
        where: { userId, idempotencyKey },
      });
      if (existing) {
        return { paymentOrder: existing, idempotentReplay: true };
      }
    }

    let pkg: TopupPackage | null = null;
    let amountVnd = 0;
    let creditAmount = 0;
    let packageName = 'Custom credits';
    let packageId = 1;

    if (dto.packageId) {
      pkg = await this.packageRepo.findOne({ where: { id: dto.packageId } });
      if (!pkg) {
        throw new NotFoundException(`Top-up package #${dto.packageId} not found`);
      }
      if (!pkg.isActive) {
        throw new BadRequestException(`Top-up package #${dto.packageId} is inactive`);
      }
      amountVnd = Math.round(Number(pkg.priceVnd));
      creditAmount = pkg.creditAmount;
      packageName = pkg.packageName;
      packageId = pkg.id;
    } else if (dto.customAmount) {
      const amount = Number(dto.customAmount);
      if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < 10 || amount > 10000) {
        throw new BadRequestException('customAmount must be an integer between 10 and 10000');
      }
      creditAmount = amount;
      const pricePerCredit = await resolveTopUpPricePerCredit(
        this.creditRuleRepo,
        this.dataSource,
      );
      amountVnd = amount * pricePerCredit;
      packageName = `Custom ${creditAmount} credits`;

      try {
        const existing = await this.packageRepo.findOne({
          where: {
            creditAmount: amount,
            priceVnd: Number(amountVnd).toFixed(2),
            isActive: true,
          } as any,
        });
        if (existing && !isCustomTopupPackageName(existing.packageName)) {
          packageId = existing.id;
        }
      } catch {
        // Fallback to package #1 FK
      }
    } else {
      throw new BadRequestException('Either packageId or customAmount must be provided');
    }

    let wallet = await this.walletRepo.findOne({ where: { userId } });
    if (!wallet) {
      wallet = this.walletRepo.create({ userId, balance: '0', isFrozen: false });
      await this.walletRepo.save(wallet);
    }

    const orderPrefix = dto.customAmount ? 'STM-CUSTOM-VNPAY' : 'STM-VNPAY';
    const orderCode = `${orderPrefix}-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

    const order = this.orderRepo.create({
      userId,
      packageId,
      orderCode,
      amountVnd: String(amountVnd),
      gateway: 'VNPAY',
      status: PaymentStatus.PENDING,
      idempotencyKey: idempotencyKey || null,
    });

    let savedOrder: PaymentOrder;
    try {
      savedOrder = await this.orderRepo.save(order);
    } catch (error: any) {
      if (error?.code !== '23505' || !idempotencyKey) throw error;
      const existing = await this.orderRepo.findOne({
        where: { userId, idempotencyKey },
      });
      if (!existing) throw error;
      return {
        paymentOrder: {
          id: existing.id,
          orderCode: existing.orderCode,
          packageId: existing.packageId,
          packageName,
          amountVnd: existing.amountVnd,
          creditAmount,
          gateway: existing.gateway,
          status: existing.status,
          createdAt: existing.createdAt,
        },
        idempotentReplay: true,
      };
    }

    const now = new Date();
    const expireAt = new Date(now.getTime() + this.config.expireMinutes * 60 * 1000);
    const returnUrl = dto.returnUrl || options?.returnUrl || this.config.returnUrl;
    const ipAddr = this.normalizeIpAddress(options?.ipAddr);

    const vnpParams: Record<string, string> = {
      vnp_Version: this.config.version,
      vnp_Command: this.config.command,
      vnp_TmnCode: this.config.tmnCode,
      vnp_Locale: dto.locale || this.config.locale,
      vnp_CurrCode: this.config.currCode,
      vnp_TxnRef: orderCode,
      vnp_OrderInfo: `SignTrustMap Nap ${creditAmount} credits ${orderCode}`,
      vnp_OrderType: this.config.orderType,
      vnp_Amount: String(amountVnd * 100),
      vnp_ReturnUrl: returnUrl,
      vnp_IpAddr: ipAddr,
      vnp_CreateDate: this.formatVnpayDate(now),
      vnp_ExpireDate: this.formatVnpayDate(expireAt),
    };

    if (dto.bankCode?.trim()) {
      vnpParams.vnp_BankCode = dto.bankCode.trim();
    }

    const signData = this.buildSignData(vnpParams);
    const secureHash = this.sign(signData);
    const payUrl = `${this.config.paymentUrl}?${signData}&vnp_SecureHash=${secureHash}`;

    return {
      paymentOrder: {
        id: savedOrder.id,
        orderCode: savedOrder.orderCode,
        packageId: savedOrder.packageId,
        packageName,
        amountVnd: savedOrder.amountVnd,
        creditAmount,
        gateway: savedOrder.gateway,
        status: savedOrder.status,
        createdAt: savedOrder.createdAt,
      },
      payUrl,
      paymentUrl: payUrl,
      orderId: savedOrder.orderCode,
      amount: amountVnd,
      gateway: 'VNPAY',
    };
  }

  /**
   * Processes VNPay server-to-server IPN callback.
   * Returns standard VNPay { RspCode, Message } payload.
   */
  async handleIpn(params: VnpayCallbackQueryDto) {
    const isValid = this.verifySignature(params);
    const orderCode = params.vnp_TxnRef;
    const order = orderCode
      ? await this.orderRepo.findOne({ where: { orderCode } })
      : null;

    if (order) {
      const cb = this.callbackRepo.create({
        paymentOrderId: order.id,
        rawPayload: params as any,
        isValid,
      });
      const savedCb = await this.callbackRepo.save(cb);
      savedCb.isValid = isValid;
      savedCb.processedAt = new Date();
      await this.callbackRepo.save(savedCb);
    }

    if (!isValid) {
      this.logger.warn(`Invalid signature in VNPay IPN callback for order ${orderCode}`);
      return { RspCode: '97', Message: 'Invalid Checksum' };
    }

    if (!order) {
      this.logger.warn(`VNPay IPN callback received for non-existent order ${orderCode}`);
      return { RspCode: '01', Message: 'Order not found' };
    }

    const expectedVnpAmount = Math.round(Number(order.amountVnd)) * 100;
    const receivedVnpAmount = Number(params.vnp_Amount);
    if (!Number.isFinite(receivedVnpAmount) || receivedVnpAmount !== expectedVnpAmount) {
      this.logger.warn(
        `VNPay IPN amount mismatch for order ${orderCode}: expected ${expectedVnpAmount}, got ${params.vnp_Amount}`,
      );
      return { RspCode: '04', Message: 'Invalid amount' };
    }

    if (order.status === PaymentStatus.SUCCESS) {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }

    const isSuccess =
      params.vnp_ResponseCode === '00' &&
      (!params.vnp_TransactionStatus || params.vnp_TransactionStatus === '00');

    if (!isSuccess) {
      order.status = PaymentStatus.FAILED;
      await this.orderRepo.save(order);
      return { RspCode: '00', Message: 'Confirm Success' };
    }

    const pkg = await this.packageRepo.findOne({ where: { id: order.packageId } });
    const pricePerCredit = await resolveTopUpPricePerCredit(
      this.creditRuleRepo,
      this.dataSource,
    );
    const creditToAdd = resolveOrderCreditAmount(order, pkg, pricePerCredit);

    const settled = await this.dataSource.transaction(async (manager) =>
      settlePaymentOrderInTransaction(manager, {
        orderId: order.id,
        creditAmount: creditToAdd,
        description: `Top-up via VNPay (${order.orderCode}, transNo: ${params.vnp_TransactionNo ?? 'N/A'})`,
      }),
    );

    if (settled.alreadySettled) {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }

    if (settled.credited) {
      await notifyPaymentSucceeded(
        this.notificationsService,
        {
          userId: settled.order.userId,
          orderId: settled.order.id,
          orderCode: settled.order.orderCode,
          gateway: settled.order.gateway || 'VNPAY',
          creditAmount: settled.creditAmount,
          amountVnd: settled.order.amountVnd,
        },
        this.logger,
      );
    }

    return { RspCode: '00', Message: 'Confirm Success' };
  }

  /**
   * Verifies VNPay browser return URL parameters and idempotently settles valid orders.
   */
  async handleReturn(params: VnpayCallbackQueryDto) {
    const isValid = this.verifySignature(params);
    if (!isValid) {
      throw new BadRequestException('Invalid VNPay return signature');
    }

    const order = await this.orderRepo.findOne({
      where: { orderCode: params.vnp_TxnRef },
    });
    if (!order) {
      throw new NotFoundException(
        `PaymentOrder with orderCode "${params.vnp_TxnRef}" not found`,
      );
    }

    const expectedVnpAmount = Math.round(Number(order.amountVnd)) * 100;
    const receivedVnpAmount = Number(params.vnp_Amount);
    if (!Number.isFinite(receivedVnpAmount) || receivedVnpAmount !== expectedVnpAmount) {
      throw new BadRequestException('VNPay return amount does not match order amount');
    }

    const isSuccess =
      params.vnp_ResponseCode === '00' &&
      (!params.vnp_TransactionStatus || params.vnp_TransactionStatus === '00');

    let credited = false;
    let creditAmount = 0;
    let notification: Notification | null = null;

    if (isSuccess) {
      if (order.status !== PaymentStatus.SUCCESS) {
        const pkg = await this.packageRepo.findOne({ where: { id: order.packageId } });
        const pricePerCredit = await resolveTopUpPricePerCredit(
          this.creditRuleRepo,
          this.dataSource,
        );
        const creditToAdd = resolveOrderCreditAmount(order, pkg, pricePerCredit);

        const result = await this.dataSource.transaction(async (manager) => {
          return settlePaymentOrderInTransaction(manager, {
            orderId: order.id,
            creditAmount: creditToAdd,
            description: `Top-up via VNPay (${order.orderCode}, transNo: ${params.vnp_TransactionNo ?? 'N/A'})`,
          });
        });

        credited = result.credited;
        creditAmount = result.creditAmount;
        order.status = PaymentStatus.SUCCESS;

        if (result.credited) {
          notification = await notifyPaymentSucceeded(
            this.notificationsService,
            {
              userId: result.order.userId,
              orderId: result.order.id,
              orderCode: result.order.orderCode,
              gateway: result.order.gateway || 'VNPAY',
              creditAmount: result.creditAmount,
              amountVnd: result.order.amountVnd,
            },
            this.logger,
          );
        }
      }
    } else if (order.status === PaymentStatus.PENDING) {
      order.status = PaymentStatus.FAILED;
      await this.orderRepo.save(order);
    }

    return {
      success: isSuccess,
      responseCode: params.vnp_ResponseCode,
      orderCode: order.orderCode,
      status: order.status,
      amountVnd: Number(order.amountVnd),
      credited,
      creditAmount,
      transactionNo: params.vnp_TransactionNo ?? null,
      bankCode: params.vnp_BankCode ?? null,
      notification,
      message: isSuccess
        ? 'VNPay payment verified successfully'
        : `VNPay payment failed or cancelled (code ${params.vnp_ResponseCode})`,
    };
  }

  /**
   * Queries real-time transaction status from VNPay Merchant Web API (querydr).
   */
  async queryTransaction(orderCode: string, ipAddr?: string): Promise<VnpayQueryResponse> {
    const existing = await this.orderRepo.findOne({ where: { orderCode } });
    const now = new Date();
    const createDate = this.formatVnpayDate(now);
    const transactionDate = this.formatVnpayDate(existing?.createdAt ?? now);
    const requestId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const normalizedIp = this.normalizeIpAddress(ipAddr);
    const orderInfo = `Query transaction ${orderCode}`;

    const rawHashData = [
      requestId,
      this.config.version,
      'querydr',
      this.config.tmnCode,
      orderCode,
      transactionDate,
      createDate,
      normalizedIp,
      orderInfo,
    ].join('|');

    const secureHash = this.sign(rawHashData);

    const requestBody = {
      vnp_RequestId: requestId,
      vnp_Version: this.config.version,
      vnp_Command: 'querydr',
      vnp_TmnCode: this.config.tmnCode,
      vnp_TxnRef: orderCode,
      vnp_OrderInfo: orderInfo,
      vnp_TransactionDate: transactionDate,
      vnp_CreateDate: createDate,
      vnp_IpAddr: normalizedIp,
      vnp_SecureHash: secureHash,
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const response = await fetch(this.config.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      const contentType = response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        .trim()
        .toLowerCase();
      let body: unknown;
      if (
        !contentType ||
        contentType === 'application/json' ||
        contentType.endsWith('+json')
      ) {
        const text = await response.text();
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }

      if (
        body &&
        typeof body === 'object' &&
        'vnp_ResponseCode' in body &&
        typeof (body as any).vnp_ResponseCode === 'string' &&
        (response.ok || (body as any).vnp_ResponseCode !== '00')
      ) {
        return body as VnpayQueryResponse;
      }

      const message = `VNPay query gateway returned HTTP ${response.status} without a valid API response`;
      this.logger.warn(message);
      throw new BadGatewayException(message);
    } catch (err: any) {
      if (
        process.env.NODE_ENV === 'test' &&
        process.env.VNPAY_SANDBOX_FALLBACK !== 'true'
      ) {
        if (controller.signal.aborted) {
          throw new BadGatewayException('VNPay query request timed out');
        }
        if (err instanceof BadGatewayException) throw err;
        throw new BadGatewayException(
          `VNPay query service is unavailable: ${err.message}`,
        );
      }
      return {
        vnp_TmnCode: this.config.tmnCode,
        vnp_TxnRef: orderCode,
        vnp_Amount: existing ? String(Math.round(Number(existing.amountVnd)) * 100) : '0',
        vnp_ResponseCode: existing?.status === PaymentStatus.SUCCESS ? '00' : '91',
        vnp_TransactionStatus: existing?.status === PaymentStatus.SUCCESS ? '00' : '01',
        vnp_Message: existing ? `Status is ${existing.status}` : 'Order pending query',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
