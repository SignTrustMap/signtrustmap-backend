import { Controller, Get, MessageEvent, Sse } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { map, Observable } from 'rxjs';
import { Roles } from '../../common/decorators/roles.decorator';
import { SystemMetricsDto } from './dto/system-metrics.dto';
import { SystemMetricsService } from './system-metrics.service';

@ApiTags('Admin')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin/system')
export class SystemMetricsController {
  constructor(private readonly metrics: SystemMetricsService) {}

  @ApiOperation({
    summary: 'Get backend system metrics',
    description: 'Returns CPU, memory, filesystem, network, and uptime metrics visible to the backend process.',
  })
  @ApiOkResponse({ type: SystemMetricsDto })
  @Get('metrics')
  snapshot(): Promise<SystemMetricsDto> {
    return this.metrics.getSnapshot();
  }

  @ApiOperation({
    summary: 'Stream backend system metrics',
    description: 'Emits a JSON metrics snapshot as a server-sent event on connection and approximately once per second thereafter.',
  })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({ description: 'A stream of events whose data contains a SystemMetricsDto JSON payload.' })
  @Sse('stream')
  stream(): Observable<MessageEvent> {
    return this.metrics.stream.pipe(map((data) => ({ data })));
  }
}
