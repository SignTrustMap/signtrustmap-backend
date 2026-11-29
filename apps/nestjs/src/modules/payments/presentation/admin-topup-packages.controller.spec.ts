import { Test, TestingModule } from '@nestjs/testing';
import { AdminTopupPackagesController } from './admin-topup-packages.controller';
import { PaymentsService } from '../application/payments.service';

describe('AdminTopupPackagesController', () => {
  let controller: AdminTopupPackagesController;
  let paymentsService: jest.Mocked<
    Pick<
      PaymentsService,
      | 'listAllPackagesAdmin'
      | 'createPackage'
      | 'updatePackage'
      | 'togglePackage'
      | 'deletePackage'
    >
  >;

  beforeEach(async () => {
    paymentsService = {
      listAllPackagesAdmin: jest.fn(),
      createPackage: jest.fn(),
      updatePackage: jest.fn(),
      togglePackage: jest.fn(),
      deletePackage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminTopupPackagesController],
      providers: [{ provide: PaymentsService, useValue: paymentsService }],
    }).compile();

    controller = module.get(AdminTopupPackagesController);
  });

  it('delegates listPackages to PaymentsService.listAllPackagesAdmin', async () => {
    const packages = [{ id: 1, packageName: 'Starter', priceVnd: '20000.00', creditAmount: 40, isActive: true }];
    paymentsService.listAllPackagesAdmin.mockResolvedValue(packages as any);

    await expect(controller.listPackages()).resolves.toEqual(packages);
    expect(paymentsService.listAllPackagesAdmin).toHaveBeenCalledTimes(1);
  });

  it('delegates createPackage to PaymentsService.createPackage', async () => {
    const dto = { packageName: 'Standard', priceVnd: 50000, creditAmount: 120, isActive: true };
    const created = { id: 2, ...dto, priceVnd: '50000.00' };
    paymentsService.createPackage.mockResolvedValue(created as any);

    await expect(controller.createPackage(dto)).resolves.toEqual(created);
    expect(paymentsService.createPackage).toHaveBeenCalledWith(dto);
  });

  it('delegates updatePackage, togglePackage, and deletePackage cleanly', async () => {
    paymentsService.updatePackage.mockResolvedValue({ id: 2, packageName: 'Updated' } as any);
    paymentsService.togglePackage.mockResolvedValue({ id: 2, isActive: false } as any);
    paymentsService.deletePackage.mockResolvedValue({ deleted: true, id: 2 });

    await expect(controller.updatePackage(2, { packageName: 'Updated' })).resolves.toEqual({
      id: 2,
      packageName: 'Updated',
    });
    await expect(controller.togglePackage(2)).resolves.toEqual({ id: 2, isActive: false });
    await expect(controller.deletePackage(2)).resolves.toEqual({ deleted: true, id: 2 });
  });
});
