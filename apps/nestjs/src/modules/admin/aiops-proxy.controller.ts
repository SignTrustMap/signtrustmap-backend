import {
  Controller,
  Get,
  Patch,
  Post,
  Param,
  Body,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiResponse, ApiParam } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Roles } from '../../common/decorators/roles.decorator';

const FAILOVER_STATUSES = new Set([502, 503, 504, 521, 522, 523, 524, 530]);

@ApiTags('Admin AIOps Governance')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin/aiops')
export class AdminAiopsProxyController {
  private readonly logger = new Logger(AdminAiopsProxyController.name);

  constructor(private readonly configService: ConfigService) {}

  private getAiConfigUrl(): { baseUrl: string; fallbackUrl: string; internalToken: string } {
    const baseUrl =
      this.configService.get<string>('aiInference.baseUrl') ||
      process.env.AI_INFERENCE_URL ||
      'http://localhost:8001';
    const fallbackUrl =
      this.configService.get<string>('aiInference.fallbackUrl') ||
      process.env.AI_INFERENCE_FALLBACK_URL ||
      '';
    const internalToken =
      this.configService.get<string>('aiInference.internalToken') ||
      process.env.INTERNAL_TOKEN ||
      process.env.INTERNAL_API_TOKEN ||
      'stm_internal_secret_dev';

    return {
      baseUrl: baseUrl.replace(/\/+$/, ''),
      fallbackUrl: fallbackUrl.replace(/\/+$/, ''),
      internalToken,
    };
  }

  private async proxyRequest(path: string, init: RequestInit, actionLabel: string) {
    const { baseUrl, fallbackUrl, internalToken } = this.getAiConfigUrl();
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string>),
      'X-Internal-Token': internalToken,
    };
    const reqInit: RequestInit = { ...init, headers };

    try {
      let res: Response;
      try {
        res = await fetch(`${baseUrl}${path}`, reqInit);
        if (fallbackUrl && FAILOVER_STATUSES.has(res.status)) {
          this.logger.warn(`Primary Edge AI returned HTTP ${res.status} for ${actionLabel}, failing over to ${fallbackUrl}`);
          res = await fetch(`${fallbackUrl}${path}`, reqInit);
        }
      } catch (err) {
        if (fallbackUrl) {
          this.logger.warn(`Primary Edge AI unreachable for ${actionLabel}, failing over to ${fallbackUrl}`);
          res = await fetch(`${fallbackUrl}${path}`, reqInit);
        } else {
          throw err;
        }
      }

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new HttpException(
          `Edge AI ${actionLabel} failed with status ${res.status}: ${body || res.statusText}`,
          res.status,
        );
      }
      return await res.json();
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.error(`Error ${actionLabel} on Edge AI node at ${baseUrl}: ${err?.message}`);
      throw new HttpException(
        `Edge AI node connection failed: ${err?.message}`,
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  @ApiOperation({
    summary: 'Get Edge AI configuration',
    description: 'Proxies authenticated request to Jetson Orin Edge Node with internal token.',
  })
  @ApiResponse({ status: 200, description: 'AI runtime configuration groups' })
  @Get('config')
  async getAiConfig() {
    return this.proxyRequest('/api/v1/config', { method: 'GET' }, 'config fetch');
  }

  @ApiOperation({
    summary: 'Update Edge AI configuration group',
    description: 'Proxies authenticated configuration PATCH request to Jetson Orin Edge Node with internal token.',
  })
  @ApiParam({ name: 'group', description: 'Configuration group name (detector, classifier, etc.)', example: 'detector' })
  @ApiResponse({ status: 200, description: 'Updated configuration group' })
  @Patch('config/:group')
  async updateAiConfigGroup(
    @Param('group') group: string,
    @Body() payload: Record<string, any>,
  ) {
    return this.proxyRequest(
      `/api/v1/config/${encodeURIComponent(group)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'config update',
    );
  }

  @ApiOperation({
    summary: 'Reset Edge AI configuration to defaults',
    description: 'Proxies authenticated configuration reset request to Jetson Orin Edge Node with internal token.',
  })
  @ApiResponse({ status: 200, description: 'Edge AI configuration reset result' })
  @Post('config/reset')
  async resetAiConfig() {
    return this.proxyRequest(
      '/api/v1/config/reset',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      'config reset',
    );
  }
}
