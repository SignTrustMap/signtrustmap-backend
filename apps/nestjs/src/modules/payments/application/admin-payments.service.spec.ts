import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AdminPaymentsService } from './admin-payments.service';
import { PaymentStatus } from '../infrastructure/persistence/payment-order.entity';

describe('AdminPaymentsService (Top-up Packages CRUD & Payment Orders Management)', () => {
  let service: AdminPaymentsService;
  let packageRepo: any;
  let orderRepo: any;
  let callbackRepo: any;
  let txRepo: any;
  let dataSource: any;
  let userRepo: any;
  let auditLogRepo: any;

  const adminId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    packageRepo = {
      findOne: jest.fn(),
      create: jest.fn((data: any) => ({ id: 10, ...data })),
      save: jest.fn(async (entity: any) => ({ id: entity.id ?? 10, ...entity })),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(),
    };

    orderRepo = {
      findOne: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(),
    };

    callbackRepo = {
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(),
    };

    txRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    userRepo = {
      createQueryBuilder: jest.fn(),
    };

    auditLogRepo = {
      create: jest.fn((data: any) => ({ id: 'audit-1', ...data })),
      save: jest.fn(async (entry: any) => entry),
    };

    dataSource = {
      transaction: jest.fn(),
    };

    service = new AdminPaymentsService(
      packageRepo,
      orderRepo,
      callbackRepo,
      txRepo,
      dataSource,
      userRepo,
      auditLogRepo,
    );
  });

  describe('Top-up Packages CRUD', () => {
    it('listPackages returns paginated packages with numeric priceVnd and order counts', async () => {
      const pkgQb: any = {
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([
          [
            {
              id: 1,
              packageName: 'Starter Pack',
              priceVnd: '50000.00',
              creditAmount: 50,
              isActive: true,
            },
          ],
          1,
        ]),
      };
      const orderUsageQb: any = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          { packageId: 1, total: 5, settled: 3 },
        ]),
      };

      packageRepo.createQueryBuilder.mockReturnValue(pkgQb);
      orderRepo.createQueryBuilder.mockReturnValue(orderUsageQb);

      const res = await service.listPackages({
        page: 1,
        pageSize: 20,
        isActive: 'true',
        excludeCustom: 'true',
        search: 'Starter',
      });

      expect(pkgQb.andWhere).toHaveBeenCalledTimes(3);
      expect(res.total).toBe(1);
      expect(res.items[0].priceVnd).toBe(50000);
      expect(res.items[0].orderCount).toBe(5);
      expect(res.items[0].settledOrderCount).toBe(3);
    });

    it('createPackage creates package and records audit log', async () => {
      const res = await service.createPackage(
        adminId,
        {
          packageName: '  Mega Pack  ',
          priceVnd: 250000,
          creditAmount: 300,
        },
        '127.0.0.1',
      );

      expect(packageRepo.create).toHaveBeenCalledWith({
        packageName: 'Mega Pack',
        priceVnd: '250000.00',
        creditAmount: 300,
        isActive: true,
      });
      expect(res.priceVnd).toBe(250000);
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CREATE_TOPUP_PACKAGE',
          resourceName: 'topup_packages',
          userId: adminId,
          ipAddress: '127.0.0.1',
        }),
      );
    });

    it('updatePackage updates fields and writes oldValues/newValues to audit log', async () => {
      packageRepo.findOne.mockResolvedValue({
        id: 2,
        packageName: 'Old Name',
        priceVnd: '100000.00',
        creditAmount: 100,
        isActive: true,
      });

      const res = await service.updatePackage(adminId, 2, {
        packageName: 'New Name',
        priceVnd: 120000,
        isActive: false,
      });

      expect(res.packageName).toBe('New Name');
      expect(res.priceVnd).toBe(120000);
      expect(res.isActive).toBe(false);
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'UPDATE_TOPUP_PACKAGE',
          oldValues: expect.objectContaining({ packageName: 'Old Name', isActive: true }),
          newValues: expect.objectContaining({ packageName: 'New Name', isActive: false }),
        }),
      );
    });

    it('togglePackage flips isActive and logs audit entry', async () => {
      packageRepo.findOne.mockResolvedValue({
        id: 2,
        packageName: 'Pro Pack',
        priceVnd: '100000.00',
        creditAmount: 120,
        isActive: true,
      });

      const res = await service.togglePackage(adminId, 2, '127.0.0.1');

      expect(res.isActive).toBe(false);
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TOGGLE_TOPUP_PACKAGE',
          oldValues: { isActive: true },
          newValues: { isActive: false },
          ipAddress: '127.0.0.1',
        }),
      );
    });

    it('deletePackage soft-deletes by default', async () => {
      packageRepo.findOne.mockResolvedValue({
        id: 2,
        packageName: 'Pro Pack',
        priceVnd: '100000.00',
        creditAmount: 120,
        isActive: true,
      });

      const res = await service.deletePackage(adminId, 2, false);

      expect(res).toEqual({
        deleted: true,
        hardDeleted: false,
        id: 2,
        isActive: false,
        note: 'Soft-deleted: isActive=false',
      });
      expect(packageRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 2, isActive: false }),
      );
    });

    it('deletePackage with hard=true blocks fallback package #1 and referenced packages', async () => {
      packageRepo.findOne.mockResolvedValueOnce({
        id: 1,
        packageName: 'Starter',
        priceVnd: '50000.00',
        creditAmount: 50,
        isActive: true,
      });
      await expect(service.deletePackage(adminId, 1, true)).rejects.toThrow(
        BadRequestException,
      );

      packageRepo.findOne.mockResolvedValueOnce({
        id: 5,
        packageName: 'Used Pack',
        priceVnd: '80000.00',
        creditAmount: 80,
        isActive: true,
      });
      orderRepo.count.mockResolvedValueOnce(2);
      await expect(service.deletePackage(adminId, 5, true)).rejects.toThrow(
        ConflictException,
      );

      packageRepo.findOne.mockResolvedValueOnce({
        id: 6,
        packageName: 'Unused Pack',
        priceVnd: '90000.00',
        creditAmount: 90,
        isActive: true,
      });
      orderRepo.count.mockResolvedValueOnce(0);
      const deleted = await service.deletePackage(adminId, 6, true);
      expect(packageRepo.delete).toHaveBeenCalledWith(6);
      expect(deleted).toEqual({ deleted: true, hardDeleted: true, id: 6 });
    });

    it('getPackage throws NotFoundException for non-existent or invalid id', async () => {
      await expect(service.getPackage(0)).rejects.toThrow(NotFoundException);
      packageRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getPackage(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('Payment Orders Management', () => {
    it('getPaymentOrdersSummary aggregates status and gateway metrics', async () => {
      const qb: any = {
        leftJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        addGroupBy: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          {
            status: PaymentStatus.SUCCESS,
            gateway: 'MOMO',
            count: 3,
            totalAmountVnd: '150000.00',
            totalCredits: 150,
          },
          {
            status: PaymentStatus.PENDING,
            gateway: 'MOMO',
            count: 2,
            totalAmountVnd: '100000.00',
            totalCredits: 100,
          },
        ]),
      };
      orderRepo.createQueryBuilder.mockReturnValue(qb);

      const summary = await service.getPaymentOrdersSummary({});

      expect(summary.totalOrders).toBe(5);
      expect(summary.totalSettledAmountVnd).toBe(150000);
      expect(summary.totalSettledCredits).toBe(150);
      expect(summary.byStatus[PaymentStatus.SUCCESS]).toEqual({
        count: 3,
        amountVnd: 150000,
      });
      expect(summary.byGateway.MOMO).toEqual({
        total: 5,
        settled: 3,
        settledAmountVnd: 150000,
      });
    });

    it('updatePaymentOrderStatus manually settles PENDING order idempotently and logs audit', async () => {
      const orderId = '22222222-2222-4222-8222-222222222222';
      const pendingOrder = {
        id: orderId,
        userId: 'user-1',
        packageId: 1,
        orderCode: 'STM-MOMO-999',
        amountVnd: '50000.00',
        gateway: 'MOMO',
        status: PaymentStatus.PENDING,
      };
      const settledOrder = { ...pendingOrder, status: PaymentStatus.SUCCESS };

      orderRepo.findOne
        .mockResolvedValueOnce(pendingOrder) // initial check in updatePaymentOrderStatus
        .mockResolvedValueOnce(settledOrder); // getPaymentOrderDetail reload
      packageRepo.findOne.mockResolvedValueOnce({
        id: 1,
        packageName: 'Starter Pack',
        creditAmount: 50,
        priceVnd: '50000.00',
      });

      const walletRecord = { id: 'wallet-1', userId: 'user-1', balance: '20' };
      dataSource.transaction.mockImplementation(async (cb: (m: any) => Promise<any>) => {
        const manager = {
          findOne: jest.fn(async (entity: any) => {
            if (entity.name === 'PaymentOrder') return { ...pendingOrder };
            if (entity.name === 'CreditTransaction') return null;
            if (entity.name === 'Wallet') return { ...walletRecord };
            return null;
          }),
          create: jest.fn((_entity: any, data: any) => ({ id: 'tx-new-1', ...data })),
          save: jest.fn(async (data: any) => data),
          update: jest.fn(async (_entity: any, _criteria: any, partial: any) => {
            if (partial?.balance !== undefined) {
              walletRecord.balance = partial.balance;
            }
            return { affected: 1 };
          }),
        };
        return cb(manager);
      });

      const res: any = await service.updatePaymentOrderStatus(
        adminId,
        orderId,
        { status: PaymentStatus.SUCCESS, reason: 'Confirmed on MoMo Merchant Portal' },
        '10.0.0.1',
      );

      expect(res.credited).toBe(true);
      expect(res.creditAmount).toBe(50);
      expect(res.walletBalance).toBe(70);
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ADMIN_PAYMENT_ORDER_SETTLE',
          resourceId: orderId,
          newValues: expect.objectContaining({
            status: PaymentStatus.SUCCESS,
            creditAmount: 50,
            reason: 'Confirmed on MoMo Merchant Portal',
          }),
        }),
      );
    });

    it('updatePaymentOrderStatus rejects transitioning out of SUCCESS', async () => {
      const orderId = '33333333-3333-4333-8333-333333333333';
      orderRepo.findOne.mockResolvedValueOnce({
        id: orderId,
        status: PaymentStatus.SUCCESS,
      });

      await expect(
        service.updatePaymentOrderStatus(adminId, orderId, {
          status: PaymentStatus.FAILED,
          reason: 'Try revert settled order',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('updatePaymentOrderStatus settles STM-CUSTOM order using amountVnd rather than fallback package credits', async () => {
      const orderId = '44444444-4444-4444-8444-444444444444';
      const customOrder = {
        id: orderId,
        userId: 'user-1',
        packageId: 1,
        orderCode: 'STM-CUSTOM-VQR-400',
        amountVnd: '400000.00',
        gateway: 'VIETQR',
        status: PaymentStatus.PENDING,
      };
      orderRepo.findOne
        .mockResolvedValueOnce(customOrder)
        .mockResolvedValueOnce({ ...customOrder, status: PaymentStatus.SUCCESS });
      packageRepo.findOne.mockResolvedValueOnce({
        id: 1,
        packageName: 'Starter Pack',
        creditAmount: 100,
        priceVnd: '50000.00',
      });

      const walletRecord = { id: 'wallet-1', userId: 'user-1', balance: '0' };
      dataSource.transaction.mockImplementation(async (cb: (m: any) => Promise<any>) => {
        const manager = {
          findOne: jest.fn(async (entity: any) => {
            if (entity.name === 'PaymentOrder') return { ...customOrder };
            if (entity.name === 'CreditTransaction') return null;
            if (entity.name === 'Wallet') return { ...walletRecord };
            return null;
          }),
          create: jest.fn((_entity: any, data: any) => ({ id: 'tx-custom-1', ...data })),
          save: jest.fn(async (data: any) => data),
          update: jest.fn(async (_entity: any, _criteria: any, partial: any) => {
            if (partial?.balance !== undefined) walletRecord.balance = partial.balance;
            return { affected: 1 };
          }),
        };
        return cb(manager);
      });

      const res: any = await service.updatePaymentOrderStatus(adminId, orderId, {
        status: PaymentStatus.SUCCESS,
        reason: 'Bank transfer matched',
      });

      expect(res.credited).toBe(true);
      expect(res.creditAmount).toBe(400);
      expect(res.walletBalance).toBe(400);
    });

    it('cleanupCustomPackages deactivates referenced custom rows and deletes unreferenced ones', async () => {
      const listCustomQb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          { id: 5, packageName: 'Custom 9999 credits', isActive: true },
          { id: 6, packageName: 'Custom 10 credits', isActive: true },
        ]),
      };
      const updateQb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const deleteQb: any = {
        delete: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      packageRepo.createQueryBuilder
        .mockReturnValueOnce(listCustomQb)
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(deleteQb);

      const refOrdersQb: any = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ packageId: 6 }]),
      };
      orderRepo.createQueryBuilder.mockReturnValueOnce(refOrdersQb);

      const res = await service.cleanupCustomPackages(adminId, '127.0.0.1');

      expect(res).toEqual({
        totalCustomRows: 2,
        deactivatedCount: 1,
        deletedCount: 1,
      });
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CLEANUP_CUSTOM_TOPUP_PACKAGES',
          newValues: { totalCustomRows: 2, deactivatedCount: 1, deletedCount: 1 },
        }),
      );
    });

    it('expireStaleOrders bulk-updates stale PENDING orders and writes audit log', async () => {
      const updateQb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 4 }),
      };
      orderRepo.createQueryBuilder.mockReturnValue(updateQb);

      const res = await service.expireStaleOrders(adminId, 90, '127.0.0.1');

      expect(res.expiredCount).toBe(4);
      expect(res.olderThanMinutes).toBe(90);
      expect(auditLogRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ADMIN_EXPIRE_STALE_PAYMENT_ORDERS',
          newValues: expect.objectContaining({ expiredCount: 4, olderThanMinutes: 90 }),
        }),
      );
    });
  });
});
