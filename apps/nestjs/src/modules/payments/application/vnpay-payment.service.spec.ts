import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { VnpayPaymentService } from './vnpay-payment.service';
import { PaymentStatus } from '../infrastructure/persistence/payment-order.entity';

describe('VnpayPaymentService (VNPay 2.1.0 Gateway Integration)', () => {
  let service: VnpayPaymentService;
  let orderRepo: any;
  let callbackRepo: any;
  let packageRepo: any;
  let walletRepo: any;
  let txRepo: any;
  let dataSource: any;
  let notificationsService: any;

  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.VNPAY_TMN_CODE = 'DEMOV210';
    process.env.VNPAY_HASH_SECRET = 'SECRETKEYVNPAYTEST1234567890ABCDEF';
    process.env.VNPAY_PAYMENT_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
    process.env.VNPAY_API_URL = 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction';
    process.env.VNPAY_RETURN_URL = 'http://localhost:3979/wallet';
    process.env.VNPAY_TIMEOUT_MS = '5000';
    delete process.env.VNPAY_SANDBOX_FALLBACK;

    orderRepo = {
      findOne: jest.fn(),
      create: jest.fn((dto: any) => ({ id: 'order-uuid-1', ...dto })),
      save: jest.fn(async (o: any) => ({
        id: o.id || 'order-uuid-1',
        createdAt: new Date('2026-12-05T03:00:00.000Z'),
        ...o,
      })),
    };

    callbackRepo = {
      create: jest.fn((dto: any) => ({ id: 'cb-1', ...dto })),
      save: jest.fn(async (cb: any) => cb),
    };

    packageRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
    };

    walletRepo = {
      findOne: jest.fn(),
      create: jest.fn((dto: any) => ({ id: 'wallet-uuid-1', ...dto })),
      save: jest.fn(async (w: any) => w),
      update: jest.fn(),
    };

    txRepo = {
      create: jest.fn((dto: any) => ({ id: 'tx-uuid-1', ...dto })),
      save: jest.fn(async (tx: any) => tx),
    };

    dataSource = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(async (callback: (manager: any) => Promise<any>) => {
        const mockManager = {
          findOne: jest.fn((entity: any) => {
            if (entity.name === 'PaymentOrder') {
              return Promise.resolve({
                id: 'order-uuid-1',
                orderCode: 'STM-VNPAY-100',
                userId: 'user-1',
                packageId: 1,
                amountVnd: '50000',
                gateway: 'VNPAY',
                status: PaymentStatus.PENDING,
              });
            }
            if (entity.name === 'Wallet') {
              return Promise.resolve({
                id: 'wallet-uuid-1',
                userId: 'user-1',
                balance: '100',
              });
            }
            return Promise.resolve(null);
          }),
          create: jest.fn((_entity: any, data: any) => ({ id: 'created-id', ...data })),
          save: jest.fn(async (data: any) => data),
          update: jest.fn().mockResolvedValue({ affected: 1 }),
        };
        return callback(mockManager);
      }),
    };

    notificationsService = {
      create: jest.fn(async (userId: string, type: string, title: string, message: string, relatedEntityType: string, relatedEntityId: string) => ({
        id: 'notif-uuid-1',
        userId,
        type,
        title,
        message,
        relatedEntityType,
        relatedEntityId,
        isRead: false,
      })),
    };

    service = new VnpayPaymentService(
      orderRepo,
      callbackRepo,
      packageRepo,
      walletRepo,
      txRepo,
      dataSource,
      undefined,
      notificationsService,
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  function signCallback(params: Record<string, string>) {
    const signData = service.buildSignData(params);
    return {
      ...params,
      vnp_SecureHash: service.sign(signData),
    } as any;
  }

  describe('helpers & signature verification', () => {
    it('formats dates as yyyyMMddHHmmss in UTC+7', () => {
      const date = new Date('2026-12-05T03:45:09.000Z');
      expect(service.formatVnpayDate(date)).toBe('20261205104509');
    });

    it('normalizes IPv6 loopback, mapped IPv4, and forwarded headers', () => {
      expect(service.normalizeIpAddress(undefined)).toBe('127.0.0.1');
      expect(service.normalizeIpAddress('::1')).toBe('127.0.0.1');
      expect(service.normalizeIpAddress('::ffff:192.168.1.5')).toBe('192.168.1.5');
      expect(service.normalizeIpAddress('203.0.113.10, 10.0.0.1')).toBe('203.0.113.10');
    });

    it('verifies valid HMAC-SHA512 signatures and rejects tampered payloads', () => {
      const signed = signCallback({
        vnp_TmnCode: 'DEMOV210',
        vnp_Amount: '5000000',
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_OrderInfo: 'SignTrustMap Nap 50 credits',
      });

      expect(service.verifySignature(signed)).toBe(true);
      expect(
        service.verifySignature({ ...signed, vnp_SecureHash: signed.vnp_SecureHash.toUpperCase() }),
      ).toBe(true);
      expect(service.verifySignature({ ...signed, vnp_Amount: '9999900' })).toBe(false);
      expect(service.verifySignature({ ...signed, vnp_SecureHash: 'bad' })).toBe(false);
    });
  });

  describe('createPayment', () => {
    it('creates a pending VNPAY order and returns a signed VNPay checkout URL', async () => {
      packageRepo.findOne.mockResolvedValue({
        id: 1,
        packageName: 'Starter Pack',
        priceVnd: '50000.00',
        creditAmount: 50,
        isActive: true,
      });
      walletRepo.findOne.mockResolvedValue({ id: 'wallet-1', userId: 'user-1', balance: '10' });

      const result = await service.createPayment(
        'user-1',
        { packageId: 1, bankCode: 'NCB', locale: 'vn' },
        { ipAddr: '::ffff:127.0.0.1' },
      );

      expect(result.gateway).toBe('VNPAY');
      expect(result.amount).toBe(50000);
      expect(result.paymentOrder.gateway).toBe('VNPAY');
      expect(result.paymentOrder.status).toBe(PaymentStatus.PENDING);
      expect(result.payUrl).toContain('https://sandbox.vnpayment.vn/paymentv2/vpcpay.html?');
      expect(result.payUrl).toContain('vnp_Amount=5000000');
      expect(result.payUrl).toContain('vnp_BankCode=NCB');
      expect(result.payUrl).toContain('vnp_TmnCode=DEMOV210');

      // Verify the URL's query params pass verifySignature
      const parsed = new URL(result.payUrl);
      const queryObj: Record<string, string> = {};
      parsed.searchParams.forEach((value, key) => {
        queryObj[key] = value;
      });
      expect(service.verifySignature(queryObj)).toBe(true);
    });

    it('supports customAmount top-ups with STM-CUSTOM-VNPAY prefix', async () => {
      walletRepo.findOne.mockResolvedValue(null);
      packageRepo.findOne.mockResolvedValue(null);

      const result = await service.createPayment('user-1', { customAmount: 120 });

      expect(walletRepo.save).toHaveBeenCalled();
      expect(result.orderId).toMatch(/^STM-CUSTOM-VNPAY-/);
      expect(result.amount).toBe(120000);
      expect((result.paymentOrder as any).creditAmount).toBe(120);
    });

    it('returns idempotentReplay when idempotencyKey matches existing order', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'existing-order-id',
        orderCode: 'STM-VNPAY-EXISTING',
        gateway: 'VNPAY',
        status: PaymentStatus.PENDING,
      });

      const result = await service.createPayment('user-1', {
        packageId: 1,
        idempotencyKey: 'idem-vnpay-1',
      });

      expect(result.idempotentReplay).toBe(true);
      expect(result.paymentOrder.orderCode).toBe('STM-VNPAY-EXISTING');
      expect(orderRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when neither packageId nor customAmount is provided', async () => {
      await expect(service.createPayment('user-1', {})).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when package does not exist', async () => {
      packageRepo.findOne.mockResolvedValue(null);
      await expect(service.createPayment('user-1', { packageId: 999 })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ServiceUnavailableException in non-test env when VNPAY credentials are missing', async () => {
      process.env.NODE_ENV = 'production';
      process.env.VNPAY_TMN_CODE = '';
      process.env.VNPAY_HASH_SECRET = '';
      const unconfigured = new VnpayPaymentService(
        orderRepo,
        callbackRepo,
        packageRepo,
        walletRepo,
        txRepo,
        dataSource,
      );

      await expect(unconfigured.createPayment('user-1', { packageId: 1 })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('handleIpn', () => {
    it('returns RspCode 97 on invalid checksum and records audit callback', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        amountVnd: '50000',
        status: PaymentStatus.PENDING,
      });

      const res = await service.handleIpn({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_SecureHash: 'invalid-hash',
      });

      expect(res).toEqual({ RspCode: '97', Message: 'Invalid Checksum' });
      expect(callbackRepo.save).toHaveBeenCalled();
    });

    it('returns RspCode 01 when order does not exist', async () => {
      orderRepo.findOne.mockResolvedValue(null);
      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-MISSING',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
      });

      const res = await service.handleIpn(dto);
      expect(res).toEqual({ RspCode: '01', Message: 'Order not found' });
    });

    it('returns RspCode 04 when vnp_Amount does not match order amount', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        amountVnd: '50000',
        status: PaymentStatus.PENDING,
      });
      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '9900000',
        vnp_ResponseCode: '00',
      });

      const res = await service.handleIpn(dto);
      expect(res).toEqual({ RspCode: '04', Message: 'Invalid amount' });
    });

    it('returns RspCode 02 when order is already confirmed (idempotent)', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        amountVnd: '50000',
        status: PaymentStatus.SUCCESS,
      });
      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
      });

      const res = await service.handleIpn(dto);
      expect(res).toEqual({ RspCode: '02', Message: 'Order already confirmed' });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('marks order FAILED on non-00 response code and returns RspCode 00', async () => {
      const order = {
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        amountVnd: '50000',
        status: PaymentStatus.PENDING,
      };
      orderRepo.findOne.mockResolvedValue(order);
      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '24',
        vnp_TransactionStatus: '02',
      });

      const res = await service.handleIpn(dto);
      expect(res).toEqual({ RspCode: '00', Message: 'Confirm Success' });
      expect(order.status).toBe(PaymentStatus.FAILED);
      expect(orderRepo.save).toHaveBeenCalledWith(order);
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('settles order, credits wallet, and creates PAYMENT_SUCCESS notification on valid 00 IPN', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        userId: 'user-1',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'VNPAY',
        status: PaymentStatus.PENDING,
      });
      packageRepo.findOne.mockResolvedValue({
        id: 1,
        packageName: 'Starter Pack',
        creditAmount: 50,
      });

      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TransactionNo: '14422674',
      });

      const res = await service.handleIpn(dto);
      expect(res).toEqual({ RspCode: '00', Message: 'Confirm Success' });
      expect(dataSource.transaction).toHaveBeenCalled();
      expect(notificationsService.create).toHaveBeenCalledWith(
        'user-1',
        'PAYMENT_SUCCESS',
        'Nạp credits thành công',
        expect.stringContaining('+50 credits'),
        'payment_order',
        'order-uuid-1',
      );
    });
  });

  describe('handleReturn', () => {
    it('throws BadRequestException on invalid signature', async () => {
      await expect(
        service.handleReturn({
          vnp_TxnRef: 'STM-VNPAY-100',
          vnp_Amount: '5000000',
          vnp_ResponseCode: '00',
          vnp_SecureHash: 'wrong',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('verifies and settles a successful return callback', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        packageId: 1,
        amountVnd: '50000',
        status: PaymentStatus.PENDING,
      });
      packageRepo.findOne.mockResolvedValue({
        id: 1,
        packageName: 'Starter Pack',
        creditAmount: 50,
      });

      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TransactionNo: '14422674',
        vnp_BankCode: 'NCB',
      });

      const res = await service.handleReturn(dto);
      expect(res).toMatchObject({
        success: true,
        responseCode: '00',
        orderCode: 'STM-VNPAY-100',
        status: PaymentStatus.SUCCESS,
        amountVnd: 50000,
        credited: true,
        creditAmount: 50,
        transactionNo: '14422674',
        bankCode: 'NCB',
        notification: expect.objectContaining({
          id: 'notif-uuid-1',
          userId: 'user-1',
          type: 'PAYMENT_SUCCESS',
          relatedEntityType: 'payment_order',
          relatedEntityId: 'order-uuid-1',
        }),
      });
      expect(notificationsService.create).toHaveBeenCalledTimes(1);
    });

    it('still succeeds on handleReturn if notification creation throws', async () => {
      notificationsService.create.mockRejectedValueOnce(new Error('DB error'));
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        userId: 'user-1',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'VNPAY',
        status: PaymentStatus.PENDING,
      });
      packageRepo.findOne.mockResolvedValue({
        id: 1,
        packageName: 'Starter Pack',
        creditAmount: 50,
      });

      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
      });

      const res = await service.handleReturn(dto);
      expect(res.success).toBe(true);
      expect(res.credited).toBe(true);
      expect(res.notification).toBeNull();
    });

    it('does not create duplicate notification when handleReturn is called for already settled order', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        userId: 'user-1',
        packageId: 1,
        amountVnd: '50000',
        gateway: 'VNPAY',
        status: PaymentStatus.SUCCESS,
      });

      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
      });

      const res = await service.handleReturn(dto);
      expect(res.success).toBe(true);
      expect(res.credited).toBe(false);
      expect(res.notification).toBeNull();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('marks order FAILED on cancelled return callback without creating notification', async () => {
      const order = {
        id: 'order-uuid-1',
        orderCode: 'STM-VNPAY-100',
        packageId: 1,
        amountVnd: '50000',
        status: PaymentStatus.PENDING,
      };
      orderRepo.findOne.mockResolvedValue(order);

      const dto = signCallback({
        vnp_TxnRef: 'STM-VNPAY-100',
        vnp_Amount: '5000000',
        vnp_ResponseCode: '24',
        vnp_TransactionStatus: '02',
      });

      const res = await service.handleReturn(dto);
      expect(res.success).toBe(false);
      expect(res.status).toBe(PaymentStatus.FAILED);
      expect(res.notification).toBeNull();
      expect(orderRepo.save).toHaveBeenCalledWith(order);
      expect(notificationsService.create).not.toHaveBeenCalled();
    });
  });

  describe('queryTransaction', () => {
    it('returns parsed VNPay querydr response', async () => {
      orderRepo.findOne.mockResolvedValue({
        orderCode: 'STM-VNPAY-100',
        amountVnd: '50000',
        createdAt: new Date('2026-12-05T03:00:00.000Z'),
      });
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            vnp_ResponseCode: '00',
            vnp_TransactionStatus: '00',
            vnp_TxnRef: 'STM-VNPAY-100',
            vnp_Amount: '5000000',
            vnp_Message: 'Query success',
          }),
      } as any);

      const res = await service.queryTransaction('STM-VNPAY-100', '127.0.0.1');
      expect(res.vnp_ResponseCode).toBe('00');
      expect(res.vnp_TxnRef).toBe('STM-VNPAY-100');
    });

    it('throws BadGatewayException when VNPay querydr returns non-JSON response', async () => {
      orderRepo.findOne.mockResolvedValue(null);
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: new Headers({ 'content-type': 'text/html' }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      } as any);

      await expect(service.queryTransaction('STM-VNPAY-100')).rejects.toThrow(
        BadGatewayException,
      );
    });
  });
});
