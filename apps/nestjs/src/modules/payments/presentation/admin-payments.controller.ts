import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { AdminPaymentsService } from '../application/admin-payments.service';
import {
  CreateTopupPackageDto,
  DeleteTopupPackageQueryDto,
  ExpireStalePaymentOrdersDto,
  QueryAdminPaymentOrdersDto,
  QueryPaymentOrderSummaryDto,
  QueryTopupPackagesDto,
  UpdatePaymentOrderStatusDto,
  UpdateTopupPackageDto,
} from './dto/admin-payments.dto';

@ApiTags('Admin')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin')
export class AdminPaymentsController {
  constructor(private readonly adminPaymentsService: AdminPaymentsService) {}

  // ---------------------------------------------------------------------------
  // TOP-UP PACKAGES CRUD
  // ---------------------------------------------------------------------------

  @ApiOperation({
    summary: 'List all top-up packages (Admin)',
    description:
      'Retrieve paginated credit top-up packages including inactive and custom packages, with order usage counts',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of top-up packages' })
  @Get('topup-packages')
  listTopupPackages(@Query() query: QueryTopupPackagesDto) {
    return this.adminPaymentsService.listPackages(query);
  }

  @ApiOperation({
    summary: 'Clean up ad-hoc custom top-up packages (Admin)',
    description:
      'Deactivates referenced auto-generated Custom packages and deletes unreferenced ones (never deletes fallback package #1)',
  })
  @ApiResponse({ status: 200, description: 'Cleanup counts for legacy custom packages' })
  @HttpCode(HttpStatus.OK)
  @Post('topup-packages/cleanup-custom')
  cleanupCustomTopupPackages(@CurrentUser() user: any, @Req() req?: any) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.cleanupCustomPackages(user.id, ip);
  }

  @ApiOperation({
    summary: 'Get top-up package detail (Admin)',
    description: 'Retrieve a single credit top-up package by ID along with order counts',
  })
  @ApiParam({ name: 'id', description: 'Top-up package integer ID', type: Number })
  @ApiResponse({ status: 200, description: 'Top-up package detail' })
  @Get('topup-packages/:id')
  getTopupPackage(@Param('id', ParseIntPipe) id: number) {
    return this.adminPaymentsService.getPackage(id);
  }

  @ApiOperation({
    summary: 'Create top-up package (Admin)',
    description: 'Create a new purchasable credit top-up package with price in VND and credit amount',
  })
  @ApiResponse({ status: 201, description: 'Top-up package created' })
  @Post('topup-packages')
  createTopupPackage(
    @CurrentUser() user: any,
    @Body() dto: CreateTopupPackageDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.createPackage(user.id, dto, ip);
  }

  @ApiOperation({
    summary: 'Update top-up package (Admin)',
    description: 'Update name, VND price, credit amount, or active status of an existing top-up package',
  })
  @ApiParam({ name: 'id', description: 'Top-up package integer ID', type: Number })
  @ApiResponse({ status: 200, description: 'Top-up package updated' })
  @Patch('topup-packages/:id')
  updateTopupPackage(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTopupPackageDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.updatePackage(user.id, id, dto, ip);
  }

  @ApiOperation({
    summary: 'Replace/update top-up package (Admin)',
    description: 'PUT compatibility alias for updating an existing credit top-up package',
  })
  @ApiParam({ name: 'id', description: 'Top-up package integer ID', type: Number })
  @ApiResponse({ status: 200, description: 'Top-up package updated' })
  @Put('topup-packages/:id')
  replaceTopupPackage(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTopupPackageDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.updatePackage(user.id, id, dto, ip);
  }

  @ApiOperation({
    summary: 'Toggle top-up package active status (Admin)',
    description: 'Flip isActive on an existing credit top-up package with audit logging',
  })
  @ApiParam({ name: 'id', description: 'Top-up package integer ID', type: Number })
  @ApiResponse({ status: 200, description: 'Top-up package active status toggled' })
  @Patch('topup-packages/:id/toggle')
  toggleTopupPackage(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.togglePackage(user.id, id, ip);
  }

  @ApiOperation({
    summary: 'Delete or deactivate top-up package (Admin)',
    description:
      'Soft-deletes a top-up package (isActive=false) by default, or permanently deletes when hard=true and unreferenced',
  })
  @ApiParam({ name: 'id', description: 'Top-up package integer ID', type: Number })
  @ApiResponse({ status: 200, description: 'Top-up package deleted or deactivated' })
  @Delete('topup-packages/:id')
  deleteTopupPackage(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: DeleteTopupPackageQueryDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.deletePackage(
      user.id,
      id,
      query?.hard === 'true',
      ip,
    );
  }

  // ---------------------------------------------------------------------------
  // PAYMENT ORDERS MANAGEMENT
  // ---------------------------------------------------------------------------

  @ApiOperation({
    summary: 'Get payment orders summary (Admin)',
    description:
      'Retrieve aggregate top-up payment order counts, settled revenue in VND, and breakdown by status and gateway',
  })
  @ApiResponse({ status: 200, description: 'Payment order summary metrics' })
  @Get('payment-orders/summary')
  getPaymentOrdersSummary(@Query() query: QueryPaymentOrderSummaryDto) {
    return this.adminPaymentsService.getPaymentOrdersSummary(query);
  }

  @ApiOperation({
    summary: 'List all payment orders (Admin)',
    description:
      'Retrieve paginated payment orders across all users with status, gateway, date range, and search filters',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of payment orders' })
  @Get('payment-orders')
  listPaymentOrders(@Query() query: QueryAdminPaymentOrdersDto) {
    return this.adminPaymentsService.listPaymentOrders(query);
  }

  @ApiOperation({
    summary: 'Get payment order detail (Admin)',
    description:
      'Retrieve full details for a payment order including user, package, gateway callbacks, and ledger transactions',
  })
  @ApiParam({ name: 'id', description: 'Payment order UUID', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Payment order detail with audit trail' })
  @Get('payment-orders/:id')
  getPaymentOrderDetail(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminPaymentsService.getPaymentOrderDetail(id);
  }

  @ApiOperation({
    summary: 'Update or manually settle payment order status (Admin)',
    description:
      'Transition a non-settled payment order to SUCCESS (idempotently crediting user wallet), FAILED, or EXPIRED with audit logging',
  })
  @ApiParam({ name: 'id', description: 'Payment order UUID', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Payment order status updated' })
  @Patch('payment-orders/:id/status')
  updatePaymentOrderStatus(
    @CurrentUser() user: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePaymentOrderStatusDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.updatePaymentOrderStatus(user.id, id, dto, ip);
  }

  @ApiOperation({
    summary: 'Expire stale pending payment orders (Admin)',
    description:
      'Bulk-mark PENDING payment orders older than olderThanMinutes as EXPIRED',
  })
  @ApiResponse({ status: 200, description: 'Count of expired pending orders' })
  @HttpCode(HttpStatus.OK)
  @Post('payment-orders/expire-stale')
  expireStalePaymentOrders(
    @CurrentUser() user: any,
    @Body() dto: ExpireStalePaymentOrdersDto,
    @Req() req?: any,
  ) {
    const ip = req?.ip || req?.headers?.['x-forwarded-for'] || null;
    return this.adminPaymentsService.expireStaleOrders(
      user.id,
      dto?.olderThanMinutes ?? 60,
      ip,
    );
  }
}
