import { Logger, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
  PaymentOrder,
  PaymentStatus,
} from '../infrastructure/persistence/payment-order.entity';
import { TopupPackage } from '../infrastructure/persistence/topup-package.entity';
import { Wallet } from '../../wallet/infrastructure/persistence/wallet.entity';
import {
  CreditTransaction,
  TransactionType,
} from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';
import { Notification } from '../../notifications/notification.entity';
import { NotificationsService } from '../../notifications/notifications.service';

export const CUSTOM_PACKAGE_NAME_REGEX = /^Custom\s+\d+\s+credits$/i;
export const DEFAULT_TOPUP_PRICE_PER_CREDIT = 1000;

export function isCustomTopupPackageName(name?: string | null): boolean {
  return Boolean(name && CUSTOM_PACKAGE_NAME_REGEX.test(name.trim()));
}

export function isCustomOrderCode(orderCode?: string | null): boolean {
  return Boolean(orderCode && orderCode.toUpperCase().startsWith('STM-CUSTOM'));
}

export async function resolveTopUpPricePerCredit(
  creditRuleRepo?: Repository<CreditRule> | null,
  dataSource?: DataSource | null,
): Promise<number> {
  try {
    const repo =
      creditRuleRepo ??
      (typeof dataSource?.getRepository === 'function'
        ? dataSource.getRepository(CreditRule)
        : null);
    if (repo && typeof repo.findOne === 'function') {
      const rule = await repo.findOne({
        where: { transactionType: TransactionType.TOP_UP as any, isActive: true },
      });
      if (rule && Number(rule.rewardAmount) > 0) {
        return Number(rule.rewardAmount);
      }
    }
  } catch {
    // Fallback to default VND-per-credit conversion rate
  }
  return DEFAULT_TOPUP_PRICE_PER_CREDIT;
}

export function resolveOrderCreditAmount(
  order: Pick<PaymentOrder, 'orderCode' | 'amountVnd'>,
  pkg: Pick<TopupPackage, 'creditAmount' | 'packageName'> | null | undefined,
  pricePerCredit = DEFAULT_TOPUP_PRICE_PER_CREDIT,
): number {
  const safeRate = pricePerCredit > 0 ? pricePerCredit : DEFAULT_TOPUP_PRICE_PER_CREDIT;
  if (isCustomOrderCode(order.orderCode)) {
    if (pkg && isCustomTopupPackageName(pkg.packageName) && pkg.creditAmount > 0) {
      return pkg.creditAmount;
    }
    return Math.floor(Number(order.amountVnd) / safeRate);
  }
  return pkg?.creditAmount || Math.floor(Number(order.amountVnd) / safeRate);
}

export interface SettlePaymentOrderInput {
  orderId: string;
  creditAmount: number;
  description: string;
}

export interface SettlePaymentOrderResult {
  alreadySettled: boolean;
  credited: boolean;
  order: PaymentOrder;
  walletBalance: number | null;
  creditAmount: number;
  transaction: CreditTransaction | null;
}

/**
 * Atomically marks a PaymentOrder as SUCCESS, credits the user's wallet, and records
 * an idempotent TOP_UP ledger entry inside an active TypeORM transaction.
 */
export async function settlePaymentOrderInTransaction(
  manager: EntityManager,
  input: SettlePaymentOrderInput,
): Promise<SettlePaymentOrderResult> {
  const freshOrder = await manager.findOne(PaymentOrder, {
    where: { id: input.orderId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!freshOrder) {
    throw new NotFoundException('PaymentOrder disappeared');
  }
  if (freshOrder.status === PaymentStatus.SUCCESS) {
    return {
      alreadySettled: true,
      credited: false,
      order: freshOrder,
      walletBalance: null,
      creditAmount: 0,
      transaction: null,
    };
  }

  const idempotencyKey = `payment:${freshOrder.id}`;
  const existingTx = await manager.findOne(CreditTransaction, {
    where: { idempotencyKey },
  });
  if (existingTx) {
    freshOrder.status = PaymentStatus.SUCCESS;
    await manager.save(freshOrder);
    return {
      alreadySettled: true,
      credited: false,
      order: freshOrder,
      walletBalance: null,
      creditAmount: 0,
      transaction: existingTx,
    };
  }

  freshOrder.status = PaymentStatus.SUCCESS;
  await manager.save(freshOrder);

  let wallet = await manager.findOne(Wallet, {
    where: { userId: freshOrder.userId },
  });
  if (!wallet) {
    wallet = manager.create(Wallet, {
      userId: freshOrder.userId,
      balance: '0',
    });
    wallet = await manager.save(wallet);
  }

  const newBalance = BigInt(wallet.balance) + BigInt(input.creditAmount);
  await manager.update(
    Wallet,
    { id: wallet.id },
    { balance: newBalance.toString() },
  );

  const tx = manager.create(CreditTransaction, {
    walletId: wallet.id,
    amount: input.creditAmount,
    transactionType: TransactionType.TOP_UP,
    idempotencyKey,
    referenceType: 'payment_order',
    referenceId: freshOrder.id,
    description: input.description,
  });
  const savedTx = await manager.save(tx);
  const updatedWallet = await manager.findOne(Wallet, {
    where: { id: wallet.id },
  });

  return {
    alreadySettled: false,
    credited: true,
    order: freshOrder,
    walletBalance: Number(updatedWallet?.balance ?? newBalance),
    creditAmount: input.creditAmount,
    transaction: savedTx,
  };
}

export const PAYMENT_SUCCESS_NOTIFICATION_TYPE = 'PAYMENT_SUCCESS';

export interface PaymentSuccessNotificationInput {
  userId: string;
  orderId: string;
  orderCode: string;
  gateway: string;
  creditAmount: number;
  amountVnd: number | string;
}

/**
 * Dispatches an in-app notification after a payment order is newly settled.
 * Never throws so notification errors cannot fail or roll back a settled payment.
 */
export async function notifyPaymentSucceeded(
  notificationsService: Pick<NotificationsService, 'create'> | undefined | null,
  input: PaymentSuccessNotificationInput,
  logger?: Logger,
): Promise<Notification | null> {
  if (!notificationsService || typeof notificationsService.create !== 'function') {
    return null;
  }

  const amountNum = Number(input.amountVnd);
  const amountText = Number.isFinite(amountNum)
    ? `${amountNum.toLocaleString('vi-VN')} VND`
    : `${input.amountVnd} VND`;
  const gatewayLabel = (input.gateway || 'PAYMENT').toUpperCase();

  try {
    return await notificationsService.create(
      input.userId,
      PAYMENT_SUCCESS_NOTIFICATION_TYPE,
      'Nạp credits thành công',
      `Đơn hàng ${input.orderCode} (${gatewayLabel}) đã thanh toán thành công ${amountText}. Bạn đã nhận được +${input.creditAmount} credits vào ví.`,
      'payment_order',
      input.orderId,
    );
  } catch (err: any) {
    logger?.warn(
      `Failed to create payment success notification for order ${input.orderCode}: ${err?.message ?? err}`,
    );
    return null;
  }
}
