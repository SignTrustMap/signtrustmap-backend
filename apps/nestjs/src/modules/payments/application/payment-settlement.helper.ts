import { NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import {
  PaymentOrder,
  PaymentStatus,
} from '../infrastructure/persistence/payment-order.entity';
import { Wallet } from '../../wallet/infrastructure/persistence/wallet.entity';
import {
  CreditTransaction,
  TransactionType,
} from '../../wallet/infrastructure/persistence/credit-transaction.entity';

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
