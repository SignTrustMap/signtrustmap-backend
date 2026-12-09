import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { TopupPackage } from '../infrastructure/persistence/topup-package.entity';
import {
  PaymentOrder,
  PaymentStatus,
} from '../infrastructure/persistence/payment-order.entity';
import { PaymentCallback } from '../infrastructure/persistence/payment-callback.entity';
import { CreditTransaction } from '../../wallet/infrastructure/persistence/credit-transaction.entity';
import { CreditRule } from '../../rewards/infrastructure/persistence/credit-rule.entity';
import { User } from '../../auth/infrastructure/persistence/user.entity';
import { AuditLog } from '../../admin/audit-log.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  CreateTopupPackageDto,
  QueryAdminPaymentOrdersDto,
  QueryPaymentOrderSummaryDto,
  QueryTopupPackagesDto,
  UpdatePaymentOrderStatusDto,
  UpdateTopupPackageDto,
} from '../presentation/dto/admin-payments.dto';
import {
  notifyPaymentSucceeded,
  resolveOrderCreditAmount,
  resolveTopUpPricePerCredit,
  settlePaymentOrderInTransaction,
} from './payment-settlement.helper';

@Injectable()
export class AdminPaymentsService implements OnModuleInit {
  private readonly logger = new Logger(AdminPaymentsService.name);

  constructor(
    @InjectRepository(TopupPackage)
    private readonly packageRepo: Repository<TopupPackage>,
    @InjectRepository(PaymentOrder)
    private readonly orderRepo: Repository<PaymentOrder>,
    @InjectRepository(PaymentCallback)
    private readonly callbackRepo: Repository<PaymentCallback>,
    @InjectRepository(CreditTransaction)
    private readonly txRepo: Repository<CreditTransaction>,
    private readonly dataSource: DataSource,
    @Optional()
    @InjectRepository(User)
    private readonly userRepo?: Repository<User>,
    @Optional()
    @InjectRepository(AuditLog)
    private readonly auditLogRepo?: Repository<AuditLog>,
    @Optional()
    @InjectRepository(CreditRule)
    private readonly creditRuleRepo?: Repository<CreditRule>,
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      const res = await this.cleanupCustomPackages('system', null, false);
      if (res.deactivatedCount > 0 || res.deletedCount > 0) {
        this.logger.log(
          `Cleaned up legacy custom top-up packages (deactivated=${res.deactivatedCount}, deleted=${res.deletedCount})`,
        );
      }
    } catch (err: any) {
      this.logger.warn(`Startup custom top-up package cleanup skipped: ${err?.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // TOP-UP PACKAGES CRUD
  // ---------------------------------------------------------------------------

  async listPackages(query: QueryTopupPackagesDto = {}) {
    const page = Math.min(Math.max(1, query.page ?? 1), 100000);
    const pageSize = Math.min(Math.max(1, query.pageSize ?? 20), 100);
    const sortOrder: 'ASC' | 'DESC' =
      String(query.sortOrder ?? 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

    const sortColumnMap: Record<string, string> = {
      id: 'pkg.id',
      packageName: 'pkg.packageName',
      priceVnd: 'pkg.priceVnd',
      creditAmount: 'pkg.creditAmount',
    };
    const sortColumn = sortColumnMap[query.sortBy ?? 'id'] ?? 'pkg.id';

    const qb = this.packageRepo
      .createQueryBuilder('pkg')
      .orderBy(sortColumn, sortOrder)
      .addOrderBy('pkg.id', 'ASC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    if (query.isActive === 'true') {
      qb.andWhere('pkg.isActive = true');
    } else if (query.isActive === 'false') {
      qb.andWhere('pkg.isActive = false');
    }

    if (query.excludeCustom === 'true') {
      qb.andWhere("pkg.packageName NOT ILIKE 'Custom % credits'");
    }

    const search = query.search?.trim();
    if (search) {
      qb.andWhere('pkg.packageName ILIKE :search', { search: `%${search}%` });
    }

    const [packages, total] = await qb.getManyAndCount();
    const usageMap = await this.loadPackageOrderCounts(packages.map((p) => p.id));

    return {
      items: packages.map((pkg) => ({
        ...pkg,
        priceVnd: Number(pkg.priceVnd),
        orderCount: usageMap.get(pkg.id)?.total ?? 0,
        settledOrderCount: usageMap.get(pkg.id)?.settled ?? 0,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getPackage(id: number) {
    const pkg = await this.requirePackage(id);
    const usageMap = await this.loadPackageOrderCounts([pkg.id]);
    const stats = usageMap.get(pkg.id) ?? { total: 0, settled: 0 };
    return {
      ...pkg,
      priceVnd: Number(pkg.priceVnd),
      orderCount: stats.total,
      settledOrderCount: stats.settled,
    };
  }

  async createPackage(
    adminId: string,
    dto: CreateTopupPackageDto,
    ipAddress?: string | null,
  ) {
    const packageName = dto.packageName.trim();
    if (!packageName) {
      throw new BadRequestException('packageName cannot be empty');
    }

    const priceVnd = Number(dto.priceVnd).toFixed(2);
    const entity = this.packageRepo.create({
      packageName,
      priceVnd,
      creditAmount: dto.creditAmount,
      isActive: dto.isActive ?? true,
    });
    const saved = await this.packageRepo.save(entity);

    await this.recordAudit(
      adminId,
      'CREATE_TOPUP_PACKAGE',
      'topup_packages',
      String(saved.id),
      null,
      {
        packageName: saved.packageName,
        priceVnd: Number(saved.priceVnd),
        creditAmount: saved.creditAmount,
        isActive: saved.isActive,
      },
      ipAddress,
    );

    return {
      ...saved,
      priceVnd: Number(saved.priceVnd),
    };
  }

  async updatePackage(
    adminId: string,
    id: number,
    dto: UpdateTopupPackageDto,
    ipAddress?: string | null,
  ) {
    const pkg = await this.requirePackage(id);
    const oldValues = {
      packageName: pkg.packageName,
      priceVnd: Number(pkg.priceVnd),
      creditAmount: pkg.creditAmount,
      isActive: pkg.isActive,
    };

    if (dto.packageName !== undefined) {
      const trimmed = dto.packageName.trim();
      if (!trimmed) {
        throw new BadRequestException('packageName cannot be empty');
      }
      pkg.packageName = trimmed;
    }
    if (dto.priceVnd !== undefined) {
      pkg.priceVnd = Number(dto.priceVnd).toFixed(2);
    }
    if (dto.creditAmount !== undefined) {
      pkg.creditAmount = dto.creditAmount;
    }
    if (dto.isActive !== undefined) {
      pkg.isActive = dto.isActive;
    }

    const saved = await this.packageRepo.save(pkg);

    await this.recordAudit(
      adminId,
      'UPDATE_TOPUP_PACKAGE',
      'topup_packages',
      String(saved.id),
      oldValues,
      {
        packageName: saved.packageName,
        priceVnd: Number(saved.priceVnd),
        creditAmount: saved.creditAmount,
        isActive: saved.isActive,
      },
      ipAddress,
    );

    return {
      ...saved,
      priceVnd: Number(saved.priceVnd),
    };
  }

  async togglePackage(
    adminId: string,
    id: number,
    ipAddress?: string | null,
  ) {
    const pkg = await this.requirePackage(id);
    const previousActive = pkg.isActive;
    pkg.isActive = !pkg.isActive;
    const saved = await this.packageRepo.save(pkg);

    await this.recordAudit(
      adminId,
      'TOGGLE_TOPUP_PACKAGE',
      'topup_packages',
      String(saved.id),
      { isActive: previousActive },
      { isActive: saved.isActive },
      ipAddress,
    );

    return {
      ...saved,
      priceVnd: Number(saved.priceVnd),
    };
  }

  async deletePackage(
    adminId: string,
    id: number,
    hard = false,
    ipAddress?: string | null,
  ) {
    const pkg = await this.requirePackage(id);
    const oldValues = {
      packageName: pkg.packageName,
      priceVnd: Number(pkg.priceVnd),
      creditAmount: pkg.creditAmount,
      isActive: pkg.isActive,
    };

    if (hard) {
      if (pkg.id === 1) {
        throw new BadRequestException(
          'Primary fallback package #1 cannot be hard-deleted; deactivate it instead',
        );
      }
      const orderCount = await this.orderRepo.count({
        where: { packageId: pkg.id },
      });
      if (orderCount > 0) {
        throw new ConflictException(
          `Cannot hard-delete package #${pkg.id}: ${orderCount} payment order(s) reference it. Use soft delete instead.`,
        );
      }

      await this.packageRepo.delete(pkg.id);
      await this.recordAudit(
        adminId,
        'HARD_DELETE_TOPUP_PACKAGE',
        'topup_packages',
        String(pkg.id),
        oldValues,
        null,
        ipAddress,
      );

      return { deleted: true, hardDeleted: true, id: pkg.id };
    }

    pkg.isActive = false;
    await this.packageRepo.save(pkg);

    await this.recordAudit(
      adminId,
      'SOFT_DELETE_TOPUP_PACKAGE',
      'topup_packages',
      String(pkg.id),
      oldValues,
      { ...oldValues, isActive: false },
      ipAddress,
    );

    return {
      deleted: true,
      hardDeleted: false,
      id: pkg.id,
      isActive: false,
      note: 'Soft-deleted: isActive=false',
    };
  }

  // ---------------------------------------------------------------------------
  // PAYMENT ORDERS MANAGEMENT
  // ---------------------------------------------------------------------------

  async listPaymentOrders(query: QueryAdminPaymentOrdersDto = {}) {
    const page = Math.min(Math.max(1, query.page ?? 1), 100000);
    const pageSize = Math.min(Math.max(1, query.pageSize ?? 20), 100);
    const sortOrder: 'ASC' | 'DESC' =
      String(query.sortOrder ?? 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const sortColumnMap: Record<string, string> = {
      createdAt: 'po.createdAt',
      updatedAt: 'po.updatedAt',
      amountVnd: 'po.amountVnd',
      status: 'po.status',
    };
    const sortColumn = sortColumnMap[query.sortBy ?? 'createdAt'] ?? 'po.createdAt';

    const { fromDate, toDate } = this.parseDateRange(query.from, query.to);

    const qb = this.orderRepo
      .createQueryBuilder('po')
      .leftJoin(User, 'u', 'u.id = po.userId')
      .orderBy(sortColumn, sortOrder)
      .addOrderBy('po.id', 'ASC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    if (query.status) {
      qb.andWhere('po.status = :status', { status: query.status });
    }
    if (query.gateway?.trim()) {
      qb.andWhere('UPPER(po.gateway) = UPPER(:gateway)', {
        gateway: query.gateway.trim(),
      });
    }
    if (query.userId) {
      qb.andWhere('po.userId = :userId', { userId: query.userId });
    }
    if (query.packageId !== undefined) {
      qb.andWhere('po.packageId = :packageId', { packageId: query.packageId });
    }
    if (fromDate) {
      qb.andWhere('po.createdAt >= :fromDate', { fromDate });
    }
    if (toDate) {
      qb.andWhere('po.createdAt <= :toDate', { toDate });
    }
    const search = query.search?.trim();
    if (search) {
      qb.andWhere(
        '(po.orderCode ILIKE :search OR COALESCE(u.email, \'\') ILIKE :search OR COALESCE(u.fullName, \'\') ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    const [orders, total] = await qb.getManyAndCount();
    const enriched = await this.enrichPaymentOrders(orders);

    return {
      items: enriched,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getPaymentOrdersSummary(query: QueryPaymentOrderSummaryDto = {}) {
    const { fromDate, toDate } = this.parseDateRange(query.from, query.to);

    const qb = this.orderRepo
      .createQueryBuilder('po')
      .leftJoin(TopupPackage, 'pkg', 'pkg.id = po.packageId')
      .select('po.status', 'status')
      .addSelect('po.gateway', 'gateway')
      .addSelect('COUNT(*)::int', 'count')
      .addSelect('COALESCE(SUM(po.amountVnd), 0)::text', 'totalAmountVnd')
      .addSelect('COALESCE(SUM(COALESCE(pkg.creditAmount, 0)), 0)::int', 'totalCredits')
      .groupBy('po.status')
      .addGroupBy('po.gateway');

    if (fromDate) {
      qb.andWhere('po.createdAt >= :fromDate', { fromDate });
    }
    if (toDate) {
      qb.andWhere('po.createdAt <= :toDate', { toDate });
    }

    const rows: Array<{
      status: PaymentStatus;
      gateway: string;
      count: number;
      totalAmountVnd: string;
      totalCredits: number;
    }> = await qb.getRawMany();

    const byStatus: Record<PaymentStatus, { count: number; amountVnd: number }> = {
      [PaymentStatus.PENDING]: { count: 0, amountVnd: 0 },
      [PaymentStatus.SUCCESS]: { count: 0, amountVnd: 0 },
      [PaymentStatus.FAILED]: { count: 0, amountVnd: 0 },
      [PaymentStatus.EXPIRED]: { count: 0, amountVnd: 0 },
    };
    const byGateway: Record<string, { total: number; settled: number; settledAmountVnd: number }> = {};

    let totalOrders = 0;
    let totalSettledCredits = 0;

    for (const row of rows) {
      const count = Number(row.count || 0);
      const amount = Number(row.totalAmountVnd || 0);
      const credits = Number(row.totalCredits || 0);
      const gw = (row.gateway || 'UNKNOWN').toUpperCase();

      totalOrders += count;
      if (byStatus[row.status]) {
        byStatus[row.status].count += count;
        byStatus[row.status].amountVnd += amount;
      }

      if (!byGateway[gw]) {
        byGateway[gw] = { total: 0, settled: 0, settledAmountVnd: 0 };
      }
      byGateway[gw].total += count;
      if (row.status === PaymentStatus.SUCCESS) {
        byGateway[gw].settled += count;
        byGateway[gw].settledAmountVnd += amount;
        totalSettledCredits += credits;
      }
    }

    return {
      totalOrders,
      totalSettledAmountVnd: byStatus[PaymentStatus.SUCCESS].amountVnd,
      totalSettledCredits,
      byStatus,
      byGateway,
    };
  }

  async getPaymentOrderDetail(orderId: string) {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) {
      throw new NotFoundException(`PaymentOrder '${orderId}' not found`);
    }

    const [enriched] = await this.enrichPaymentOrders([order]);
    const [callbacks, transactions] = await Promise.all([
      this.callbackRepo.find({
        where: { paymentOrderId: order.id },
        order: { receivedAt: 'DESC' },
      }),
      this.txRepo.find({
        where: { referenceType: 'payment_order', referenceId: order.id },
        order: { createdAt: 'DESC' },
      }),
    ]);

    return {
      ...enriched,
      callbacks,
      transactions: transactions.map((tx) => ({
        id: tx.id,
        walletId: tx.walletId,
        amount: tx.amount,
        balanceAfter: tx.balanceAfter != null ? Number(tx.balanceAfter) : null,
        transactionType: tx.transactionType,
        idempotencyKey: tx.idempotencyKey,
        description: tx.description,
        createdAt: tx.createdAt,
      })),
    };
  }

  async updatePaymentOrderStatus(
    adminId: string,
    orderId: string,
    dto: UpdatePaymentOrderStatusDto,
    ipAddress?: string | null,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('reason is required');
    }

    const existing = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!existing) {
      throw new NotFoundException(`PaymentOrder '${orderId}' not found`);
    }

    if (existing.status === PaymentStatus.SUCCESS && dto.status !== PaymentStatus.SUCCESS) {
      throw new BadRequestException(
        'Cannot transition a settled SUCCESS order to another status; use manual wallet adjustment for refunds or reversals.',
      );
    }

    if (existing.status === dto.status) {
      return {
        order: await this.getPaymentOrderDetail(orderId),
        credited: false,
        idempotentNoop: true,
        message: `Order is already in status ${dto.status}`,
      };
    }

    const oldStatus = existing.status;

    if (dto.status === PaymentStatus.SUCCESS) {
      const pkg = await this.packageRepo.findOne({ where: { id: existing.packageId } });
      const pricePerCredit = await resolveTopUpPricePerCredit(
        this.creditRuleRepo,
        this.dataSource,
      );
      const creditToAdd = resolveOrderCreditAmount(existing, pkg, pricePerCredit);
      if (!Number.isFinite(creditToAdd) || creditToAdd <= 0) {
        throw new BadRequestException(
          `Unable to resolve positive credit amount for order '${existing.orderCode}'`,
        );
      }

      const settled = await this.dataSource.transaction(async (manager) =>
        settlePaymentOrderInTransaction(manager, {
          orderId: existing.id,
          creditAmount: creditToAdd,
          description: `Admin settled top-up (${existing.orderCode}): ${reason}`,
        }),
      );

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

      await this.recordAudit(
        adminId,
        'ADMIN_PAYMENT_ORDER_SETTLE',
        'payment_orders',
        existing.id,
        { status: oldStatus },
        {
          status: PaymentStatus.SUCCESS,
          credited: settled.credited,
          creditAmount: settled.creditAmount,
          reason,
        },
        ipAddress,
      );

      return {
        order: await this.getPaymentOrderDetail(orderId),
        credited: settled.credited,
        creditAmount: settled.creditAmount,
        walletBalance: settled.walletBalance,
        message: settled.alreadySettled
          ? 'Order was already settled (idempotency guard)'
          : 'Order settled and user wallet credited successfully',
      };
    }

    // PENDING -> FAILED | EXPIRED (or FAILED <-> EXPIRED)
    const updated = await this.dataSource.transaction(async (manager) => {
      const freshOrder = await manager.findOne(PaymentOrder, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!freshOrder) {
        throw new NotFoundException(`PaymentOrder '${orderId}' not found`);
      }
      if (freshOrder.status === PaymentStatus.SUCCESS) {
        throw new BadRequestException(
          'Cannot transition a settled SUCCESS order to another status.',
        );
      }
      freshOrder.status = dto.status;
      return manager.save(freshOrder);
    });

    await this.recordAudit(
      adminId,
      'ADMIN_PAYMENT_ORDER_STATUS_UPDATE',
      'payment_orders',
      updated.id,
      { status: oldStatus },
      { status: updated.status, reason },
      ipAddress,
    );

    return {
      order: await this.getPaymentOrderDetail(orderId),
      credited: false,
      message: `Order status updated to ${updated.status}`,
    };
  }

  async expireStaleOrders(
    adminId: string,
    olderThanMinutes = 60,
    ipAddress?: string | null,
  ) {
    const minutes = Math.min(Math.max(1, Math.trunc(olderThanMinutes)), 43200);
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);

    const res = await this.orderRepo
      .createQueryBuilder()
      .update(PaymentOrder)
      .set({ status: PaymentStatus.EXPIRED, updatedAt: new Date() })
      .where('status = :status', { status: PaymentStatus.PENDING })
      .andWhere('created_at < :cutoff', { cutoff })
      .execute();

    const expiredCount = res.affected ?? 0;

    await this.recordAudit(
      adminId,
      'ADMIN_EXPIRE_STALE_PAYMENT_ORDERS',
      'payment_orders',
      'batch',
      null,
      { olderThanMinutes: minutes, cutoff: cutoff.toISOString(), expiredCount },
      ipAddress,
    );

    return { expiredCount, olderThanMinutes: minutes, cutoff };
  }

  /**
   * Deactivates referenced ad-hoc "Custom <N> credits" packages (preserving order FKs)
   * and deletes unreferenced ones (excluding fallback package #1).
   */
  async cleanupCustomPackages(
    adminId: string,
    ipAddress?: string | null,
    writeAudit = true,
  ) {
    if (typeof this.packageRepo?.createQueryBuilder !== 'function') {
      return { totalCustomRows: 0, deactivatedCount: 0, deletedCount: 0 };
    }

    const customPackages = await this.packageRepo
      .createQueryBuilder('pkg')
      .where('pkg.id <> :fallbackId', { fallbackId: 1 })
      .andWhere("pkg.packageName ILIKE 'Custom % credits'")
      .getMany();

    if (customPackages.length === 0) {
      return { totalCustomRows: 0, deactivatedCount: 0, deletedCount: 0 };
    }

    const customIds = customPackages.map((p) => p.id);
    const referencedSet = new Set<number>();

    if (typeof this.orderRepo?.createQueryBuilder === 'function') {
      const refRows: Array<{ packageId: number }> = await this.orderRepo
        .createQueryBuilder('po')
        .select('DISTINCT po.packageId', 'packageId')
        .where('po.packageId IN (:...customIds)', { customIds })
        .getRawMany();
      for (const row of refRows) {
        referencedSet.add(Number(row.packageId));
      }
    } else {
      // Without order QueryBuilder visibility, deactivate instead of risking FK failure
      for (const id of customIds) referencedSet.add(id);
    }

    const referencedActiveIds = customPackages
      .filter((p) => referencedSet.has(p.id) && p.isActive)
      .map((p) => p.id);
    const unreferencedIds = customPackages
      .filter((p) => !referencedSet.has(p.id))
      .map((p) => p.id);

    let deactivatedCount = 0;
    let deletedCount = 0;

    if (referencedActiveIds.length > 0) {
      const updateRes = await this.packageRepo
        .createQueryBuilder()
        .update(TopupPackage)
        .set({ isActive: false })
        .where('id IN (:...ids)', { ids: referencedActiveIds })
        .execute();
      deactivatedCount = updateRes.affected ?? referencedActiveIds.length;
    }

    if (unreferencedIds.length > 0) {
      const deleteRes = await this.packageRepo
        .createQueryBuilder()
        .delete()
        .from(TopupPackage)
        .where('id IN (:...ids)', { ids: unreferencedIds })
        .execute();
      deletedCount = deleteRes.affected ?? unreferencedIds.length;
    }

    if (writeAudit) {
      await this.recordAudit(
        adminId,
        'CLEANUP_CUSTOM_TOPUP_PACKAGES',
        'topup_packages',
        'batch',
        null,
        {
          totalCustomRows: customPackages.length,
          deactivatedCount,
          deletedCount,
        },
        ipAddress,
      );
    }

    return {
      totalCustomRows: customPackages.length,
      deactivatedCount,
      deletedCount,
    };
  }

  // ---------------------------------------------------------------------------
  // HELPERS
  // ---------------------------------------------------------------------------

  private async requirePackage(id: number): Promise<TopupPackage> {
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
      throw new NotFoundException(`Top-up package #${id} not found`);
    }
    const pkg = await this.packageRepo.findOne({ where: { id } });
    if (!pkg) {
      throw new NotFoundException(`Top-up package #${id} not found`);
    }
    return pkg;
  }

  private parseDateRange(from?: string, to?: string) {
    let fromDate: Date | null = null;
    let toDate: Date | null = null;

    if (from?.trim()) {
      fromDate = new Date(from.trim());
      if (isNaN(fromDate.getTime())) {
        throw new BadRequestException('Invalid "from" date filter');
      }
    }
    if (to?.trim()) {
      toDate = new Date(to.trim());
      if (isNaN(toDate.getTime())) {
        throw new BadRequestException('Invalid "to" date filter');
      }
    }
    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('"from" date must be earlier than or equal to "to" date');
    }

    return { fromDate, toDate };
  }

  private async loadPackageOrderCounts(
    packageIds: number[],
  ): Promise<Map<number, { total: number; settled: number }>> {
    const map = new Map<number, { total: number; settled: number }>();
    if (packageIds.length === 0 || typeof this.orderRepo?.createQueryBuilder !== 'function') {
      return map;
    }

    try {
      const rows: Array<{ packageId: number; total: number; settled: number }> =
        await this.orderRepo
          .createQueryBuilder('po')
          .select('po.packageId', 'packageId')
          .addSelect('COUNT(*)::int', 'total')
          .addSelect(
            `COUNT(CASE WHEN po.status = '${PaymentStatus.SUCCESS}' THEN 1 END)::int`,
            'settled',
          )
          .where('po.packageId IN (:...packageIds)', { packageIds })
          .groupBy('po.packageId')
          .getRawMany();

      for (const row of rows) {
        map.set(Number(row.packageId), {
          total: Number(row.total || 0),
          settled: Number(row.settled || 0),
        });
      }
    } catch {
      // ignore enrichment failures
    }
    return map;
  }

  private async enrichPaymentOrders(orders: PaymentOrder[]) {
    if (orders.length === 0) return [];

    const userIds = Array.from(new Set(orders.map((o) => o.userId).filter(Boolean)));
    const pkgIds = Array.from(new Set(orders.map((o) => o.packageId).filter((id) => id != null)));
    const orderIds = orders.map((o) => o.id);

    const userMap = new Map<string, { id: string; email: string; fullName: string }>();
    const pkgMap = new Map<number, TopupPackage>();
    const cbCountMap = new Map<string, number>();

    if (userIds.length > 0 && this.userRepo && typeof this.userRepo.createQueryBuilder === 'function') {
      try {
        const users = await this.userRepo
          .createQueryBuilder('u')
          .select(['u.id', 'u.email', 'u.fullName'])
          .where('u.id IN (:...userIds)', { userIds })
          .getMany();
        for (const u of users) {
          userMap.set(u.id, { id: u.id, email: u.email, fullName: u.fullName });
        }
      } catch {
        // ignore
      }
    }

    if (pkgIds.length > 0 && typeof this.packageRepo?.createQueryBuilder === 'function') {
      try {
        const pkgs = await this.packageRepo
          .createQueryBuilder('pkg')
          .where('pkg.id IN (:...pkgIds)', { pkgIds })
          .getMany();
        for (const pkg of pkgs) {
          pkgMap.set(pkg.id, pkg);
        }
      } catch {
        // ignore
      }
    }

    if (orderIds.length > 0 && typeof this.callbackRepo?.createQueryBuilder === 'function') {
      try {
        const cbRows: Array<{ paymentOrderId: string; cnt: number }> = await this.callbackRepo
          .createQueryBuilder('cb')
          .select('cb.paymentOrderId', 'paymentOrderId')
          .addSelect('COUNT(*)::int', 'cnt')
          .where('cb.paymentOrderId IN (:...orderIds)', { orderIds })
          .groupBy('cb.paymentOrderId')
          .getRawMany();
        for (const r of cbRows) {
          cbCountMap.set(r.paymentOrderId, Number(r.cnt || 0));
        }
      } catch {
        // ignore
      }
    }

    return orders.map((order) => {
      const pkg = pkgMap.get(order.packageId);
      return {
        ...order,
        amountVnd: Number(order.amountVnd),
        user: userMap.get(order.userId) ?? null,
        package: pkg
          ? {
              id: pkg.id,
              packageName: pkg.packageName,
              creditAmount: pkg.creditAmount,
              priceVnd: Number(pkg.priceVnd),
              isActive: pkg.isActive,
            }
          : null,
        callbackCount: cbCountMap.get(order.id) ?? 0,
      };
    });
  }

  private async recordAudit(
    userId: string,
    action: string,
    resourceName: string,
    resourceId: string,
    oldValues: any,
    newValues: any,
    ipAddress?: string | null,
  ) {
    if (!this.auditLogRepo) return;
    try {
      await this.auditLogRepo.save(
        this.auditLogRepo.create({
          userId,
          action,
          resourceName,
          resourceId,
          oldValues,
          newValues,
          ipAddress: ipAddress ?? null,
        }),
      );
    } catch {
      // audit logging should not block business state
    }
  }
}
