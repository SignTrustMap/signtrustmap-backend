import { AdminPaymentsController } from './admin-payments.controller';
import { AdminPaymentsService } from '../application/admin-payments.service';
import { PaymentStatus } from '../infrastructure/persistence/payment-order.entity';

describe('AdminPaymentsController', () => {
  let controller: AdminPaymentsController;
  let service: jest.Mocked<AdminPaymentsService>;

  const adminUser = {
    id: '11111111-1111-4111-8111-111111111111',
    role: 'ADMIN',
  };
  const mockReq = { ip: '127.0.0.1', headers: {} };

  beforeEach(() => {
    service = {
      listPackages: jest.fn(),
      getPackage: jest.fn(),
      createPackage: jest.fn(),
      updatePackage: jest.fn(),
      togglePackage: jest.fn(),
      deletePackage: jest.fn(),
      cleanupCustomPackages: jest.fn(),
      getPaymentOrdersSummary: jest.fn(),
      listPaymentOrders: jest.fn(),
      getPaymentOrderDetail: jest.fn(),
      updatePaymentOrderStatus: jest.fn(),
      expireStaleOrders: jest.fn(),
    } as unknown as jest.Mocked<AdminPaymentsService>;

    controller = new AdminPaymentsController(service);
  });

  it('delegates top-up package CRUD endpoints to AdminPaymentsService', async () => {
    await controller.listTopupPackages({ page: 1, pageSize: 20 });
    expect(service.listPackages).toHaveBeenCalledWith({ page: 1, pageSize: 20 });

    await controller.getTopupPackage(3);
    expect(service.getPackage).toHaveBeenCalledWith(3);

    await controller.createTopupPackage(
      adminUser,
      { packageName: 'VIP', priceVnd: 500000, creditAmount: 650 },
      mockReq,
    );
    expect(service.createPackage).toHaveBeenCalledWith(
      adminUser.id,
      { packageName: 'VIP', priceVnd: 500000, creditAmount: 650 },
      '127.0.0.1',
    );

    await controller.updateTopupPackage(
      adminUser,
      3,
      { isActive: false },
      mockReq,
    );
    expect(service.updatePackage).toHaveBeenCalledWith(
      adminUser.id,
      3,
      { isActive: false },
      '127.0.0.1',
    );

    await controller.replaceTopupPackage(
      adminUser,
      3,
      { packageName: 'Replaced' },
      mockReq,
    );
    expect(service.updatePackage).toHaveBeenCalledWith(
      adminUser.id,
      3,
      { packageName: 'Replaced' },
      '127.0.0.1',
    );

    await controller.toggleTopupPackage(adminUser, 3, mockReq);
    expect(service.togglePackage).toHaveBeenCalledWith(
      adminUser.id,
      3,
      '127.0.0.1',
    );

    await controller.deleteTopupPackage(adminUser, 3, { hard: 'true' }, mockReq);
    expect(service.deletePackage).toHaveBeenCalledWith(
      adminUser.id,
      3,
      true,
      '127.0.0.1',
    );

    await controller.cleanupCustomTopupPackages(adminUser, mockReq);
    expect(service.cleanupCustomPackages).toHaveBeenCalledWith(
      adminUser.id,
      '127.0.0.1',
    );
  });

  it('delegates payment order management endpoints to AdminPaymentsService', async () => {
    await controller.getPaymentOrdersSummary({ from: '2026-04-01' });
    expect(service.getPaymentOrdersSummary).toHaveBeenCalledWith({ from: '2026-04-01' });

    await controller.listPaymentOrders({ status: PaymentStatus.PENDING });
    expect(service.listPaymentOrders).toHaveBeenCalledWith({ status: PaymentStatus.PENDING });

    const orderId = '22222222-2222-4222-8222-222222222222';
    await controller.getPaymentOrderDetail(orderId);
    expect(service.getPaymentOrderDetail).toHaveBeenCalledWith(orderId);

    await controller.updatePaymentOrderStatus(
      adminUser,
      orderId,
      { status: PaymentStatus.SUCCESS, reason: 'Manual verification' },
      mockReq,
    );
    expect(service.updatePaymentOrderStatus).toHaveBeenCalledWith(
      adminUser.id,
      orderId,
      { status: PaymentStatus.SUCCESS, reason: 'Manual verification' },
      '127.0.0.1',
    );

    await controller.expireStalePaymentOrders(adminUser, { olderThanMinutes: 120 }, mockReq);
    expect(service.expireStaleOrders).toHaveBeenCalledWith(
      adminUser.id,
      120,
      '127.0.0.1',
    );
  });
});
