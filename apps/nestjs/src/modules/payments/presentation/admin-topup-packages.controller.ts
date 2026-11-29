import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../../common/decorators/roles.decorator';
import { PaymentsService } from '../application/payments.service';
import {
  CreateTopupPackageDto,
  UpdateTopupPackageDto,
} from './dto/topup-package.dto';

@ApiTags('Admin Topup Packages')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin/topup-packages')
export class AdminTopupPackagesController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get()
  @ApiOperation({ summary: 'List all top-up packages including inactive ones' })
  async listPackages() {
    return this.paymentsService.listAllPackagesAdmin();
  }

  @Post()
  @ApiOperation({ summary: 'Create a new top-up package' })
  async createPackage(@Body() dto: CreateTopupPackageDto) {
    return this.paymentsService.createPackage(dto);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update an existing top-up package' })
  async updatePackage(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTopupPackageDto,
  ) {
    return this.paymentsService.updatePackage(id, dto);
  }

  @Patch(':id/toggle')
  @ApiOperation({ summary: 'Toggle top-up package active status' })
  async togglePackage(@Param('id', ParseIntPipe) id: number) {
    return this.paymentsService.togglePackage(id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an unused top-up package' })
  async deletePackage(@Param('id', ParseIntPipe) id: number) {
    return this.paymentsService.deletePackage(id);
  }
}
