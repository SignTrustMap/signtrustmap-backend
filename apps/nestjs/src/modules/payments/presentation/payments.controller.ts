import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  Param,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PaymentsService } from '../application/payments.service';
import { MomoPaymentService } from '../application/momo-payment.service';
import { VnpayPaymentService } from '../application/vnpay-payment.service';
import { Public } from '../../../common/decorators/public.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import { CreateMomoPaymentDto } from './dto/create-momo-payment.dto';
import { MomoIpnDto } from './dto/momo-ipn.dto';
import { CreateVnpayPaymentDto } from './dto/create-vnpay-payment.dto';
import { VnpayCallbackQueryDto } from './dto/vnpay-callback.dto';
import { QueryMyPaymentOrdersDto } from './dto/admin-payments.dto';

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly svc: PaymentsService,
    @Optional() private readonly momoService?: MomoPaymentService,
    @Optional() private readonly vnpayService?: VnpayPaymentService,
  ) {}

  @Public()
  @ApiOperation({
    summary: 'List active top-up packages',
    description: 'Retrieve all available credit top-up packages for drivers and surveyors',
  })
  @ApiResponse({ status: 200, description: 'List of active credit top-up packages' })
  @Get('packages')
  listPackages() {
    return this.svc.listPackages();
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List my top-up payment orders',
    description: 'Retrieve paginated top-up payment orders created by the authenticated user',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of user payment orders' })
  @Get('orders/me')
  listMyOrders(
    @CurrentUser() user: any,
    @Query() query: QueryMyPaymentOrdersDto,
  ) {
    return this.svc.listMyOrders(user.id, query);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get my payment order detail',
    description:
      'Retrieve a specific top-up payment order belonging to the authenticated user by orderCode',
  })
  @ApiParam({ name: 'orderCode', description: 'Unique payment order code', example: 'STM-VNPAY-1728000000-ABCDE' })
  @ApiResponse({ status: 200, description: 'Payment order detail' })
  @ApiResponse({ status: 404, description: 'Payment order not found' })
  @Get('orders/me/:orderCode')
  getMyOrder(
    @CurrentUser() user: any,
    @Param('orderCode') orderCode: string,
  ) {
    return this.svc.getMyOrder(user.id, orderCode);
  }

  @Public()
  @ApiOperation({
    summary: 'Payment provider webhook',
    description:
      'Process asynchronous payment gateway callbacks and credit user wallet with HMAC verification',
  })
  @ApiHeader({
    name: 'x-webhook-signature',
    required: false,
    description: 'HMAC-SHA256 signature of the payload',
  })
  @ApiHeader({
    name: 'stripe-signature',
    required: false,
    description: 'Fallback HMAC-SHA256 signature header',
  })
  @ApiResponse({ status: 201, description: 'Webhook processed and wallet settled if applicable' })
  @Post('webhook')
  handleWebhook(
    @Body() dto: PaymentWebhookDto,
    @Headers('x-webhook-signature') signature?: string,
    @Headers('stripe-signature') stripeSignature?: string,
  ) {
    return this.svc.handleWebhook(dto, signature || stripeSignature);
  }

  // ---------------------------------------------------------------------------
  // MOMO GATEWAY
  // ---------------------------------------------------------------------------

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create MoMo payment session',
    description:
      'Initiate a top-up transaction with MoMo Sandbox gateway and generate payment URL / QR code',
  })
  @ApiResponse({ status: 201, description: 'MoMo payment session created with payUrl' })
  @Post('momo/create')
  createMomoPayment(
    @CurrentUser() user: any,
    @Body() dto: CreateMomoPaymentDto,
    @Req() req?: any,
  ) {
    if (!this.momoService) {
      throw new ServiceUnavailableException('MoMo payment service is unavailable');
    }
    if (!req) {
      return this.momoService.createPayment(user.id, dto);
    }
    const proto = req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http';
    const host = req?.headers?.['x-forwarded-host'] || req?.get?.('host') || 'localhost:3000';
    const reqBaseUrl = `${proto}://${host}/api/v1`;
    return this.momoService.createPayment(user.id, dto, {
      baseUrl: reqBaseUrl,
      redirectUrl: dto.redirectUrl,
    });
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'MoMo IPN callback',
    description:
      'Instant Payment Notification webhook from MoMo Sandbox to verify and settle payment',
  })
  @ApiResponse({ status: 200, description: 'MoMo IPN acknowledged' })
  @Post('momo/ipn')
  handleMomoIpn(@Body() dto: MomoIpnDto) {
    if (!this.momoService) {
      throw new ServiceUnavailableException('MoMo payment service is unavailable');
    }
    return this.momoService.handleIpn(dto);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Query MoMo transaction status',
    description: 'Query MoMo Sandbox gateway to verify real-time status of an order',
  })
  @ApiParam({ name: 'orderCode', description: 'MoMo payment order code', example: 'STM-MOMO-1728000000-ABCDE' })
  @ApiQuery({ name: 'requestId', required: false, description: 'Optional custom MoMo query request ID' })
  @ApiResponse({ status: 200, description: 'MoMo transaction status response' })
  @Get('momo/query/:orderCode')
  queryMomoTransaction(
    @Param('orderCode') orderCode: string,
    @Query('requestId') requestId?: string,
  ) {
    if (!this.momoService) {
      throw new ServiceUnavailableException('MoMo payment service is unavailable');
    }
    return this.momoService.queryTransaction(orderCode, requestId);
  }

  // ---------------------------------------------------------------------------
  // VNPAY GATEWAY
  // ---------------------------------------------------------------------------

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create VNPay payment session',
    description:
      'Initiate a top-up transaction with VNPay 2.1.0 gateway and return a signed HMAC-SHA512 checkout URL',
  })
  @ApiResponse({ status: 201, description: 'VNPay payment session created with signed payUrl' })
  @Post('vnpay/create')
  createVnpayPayment(
    @CurrentUser() user: any,
    @Body() dto: CreateVnpayPaymentDto,
    @Req() req?: any,
  ) {
    if (!this.vnpayService) {
      throw new ServiceUnavailableException('VNPay payment service is unavailable');
    }
    if (!req) {
      return this.vnpayService.createPayment(user.id, dto);
    }
    const ipAddr =
      req?.headers?.['x-forwarded-for'] ||
      req?.ip ||
      req?.socket?.remoteAddress;
    return this.vnpayService.createPayment(user.id, dto, {
      ipAddr,
      returnUrl: dto.returnUrl,
    });
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'VNPay IPN callback',
    description:
      'Server-to-server Instant Payment Notification from VNPay to verify HMAC-SHA512 checksum and settle the wallet top-up',
  })
  @ApiResponse({ status: 200, description: 'VNPay IPN acknowledgement ({ RspCode, Message })' })
  @Get('vnpay/ipn')
  handleVnpayIpn(@Query() query: VnpayCallbackQueryDto) {
    if (!this.vnpayService) {
      throw new ServiceUnavailableException('VNPay payment service is unavailable');
    }
    return this.vnpayService.handleIpn(query);
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'VNPay return URL verification',
    description:
      'Verifies VNPay redirect query parameters after customer checkout and returns settlement status',
  })
  @ApiResponse({ status: 200, description: 'Verified VNPay transaction result' })
  @ApiResponse({ status: 400, description: 'Invalid signature or mismatched amount' })
  @Get('vnpay/return')
  handleVnpayReturn(@Query() query: VnpayCallbackQueryDto) {
    if (!this.vnpayService) {
      throw new ServiceUnavailableException('VNPay payment service is unavailable');
    }
    return this.vnpayService.handleReturn(query);
  }

  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Query VNPay transaction status',
    description: 'Query VNPay Merchant Web API (querydr) to verify real-time status of an order',
  })
  @ApiParam({ name: 'orderCode', description: 'VNPay payment order code (vnp_TxnRef)', example: 'STM-VNPAY-1728000000-ABCDE' })
  @ApiResponse({ status: 200, description: 'VNPay transaction status response' })
  @Get('vnpay/query/:orderCode')
  queryVnpayTransaction(
    @Param('orderCode') orderCode: string,
    @Req() req?: any,
  ) {
    if (!this.vnpayService) {
      throw new ServiceUnavailableException('VNPay payment service is unavailable');
    }
    const ipAddr =
      req?.headers?.['x-forwarded-for'] ||
      req?.ip ||
      req?.socket?.remoteAddress;
    return this.vnpayService.queryTransaction(orderCode, ipAddr);
  }
}
