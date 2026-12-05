import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminPaymentsService } from './application/admin-payments.service';
import { PaymentsService } from './application/payments.service';
import { MomoPaymentService } from './application/momo-payment.service';
import { VnpayPaymentService } from './application/vnpay-payment.service';
import { PaymentCallback } from './infrastructure/persistence/payment-callback.entity';
import { PaymentOrder } from './infrastructure/persistence/payment-order.entity';
import { TopupPackage } from './infrastructure/persistence/topup-package.entity';
import { AdminPaymentsController } from './presentation/admin-payments.controller';
import { PaymentsController } from './presentation/payments.controller';
import { AuditLog } from '../admin/audit-log.entity';
import { User } from '../auth/infrastructure/persistence/user.entity';
import { CreditTransaction } from '../wallet/infrastructure/persistence/credit-transaction.entity';
import { Wallet } from '../wallet/infrastructure/persistence/wallet.entity';
import { CreditRule } from '../rewards/infrastructure/persistence/credit-rule.entity';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    NotificationsModule,
    TypeOrmModule.forFeature([
      PaymentOrder,
      PaymentCallback,
      TopupPackage,
      Wallet,
      CreditTransaction,
      CreditRule,
      User,
      AuditLog,
    ]),
  ],
  controllers: [PaymentsController, AdminPaymentsController],
  providers: [PaymentsService, MomoPaymentService, VnpayPaymentService, AdminPaymentsService],
  exports: [PaymentsService, MomoPaymentService, VnpayPaymentService, AdminPaymentsService],
})
export class PaymentsModule {}
