import { ApiProperty } from '@nestjs/swagger';

class CpuMetricsDto {
  @ApiProperty({ nullable: true, type: Number })
  total_percent: number | null;

  @ApiProperty({ type: [Number], description: 'Per-core percentages, empty until a CPU baseline is available' })
  per_core_percent: number[];

  @ApiProperty()
  core_count: number;
}

class MemoryMetricsDto {
  @ApiProperty()
  total_mb: number;

  @ApiProperty()
  available_mb: number;

  @ApiProperty()
  used_mb: number;

  @ApiProperty()
  percent: number;
}

class FilesystemMetricsDto {
  @ApiProperty()
  total_gb: number;

  @ApiProperty()
  available_gb: number;

  @ApiProperty()
  used_gb: number;
}

class NetworkMetricsDto {
  @ApiProperty({ nullable: true, type: Number })
  download_speed_kbps: number | null;

  @ApiProperty({ nullable: true, type: Number })
  upload_speed_kbps: number | null;

  @ApiProperty()
  total_recv_mb: number;

  @ApiProperty()
  total_sent_mb: number;
}

export class SystemMetricsDto {
  @ApiProperty({ format: 'date-time' })
  timestamp: string;

  @ApiProperty({ description: 'System uptime reported by the operating system' })
  uptime_seconds: number;

  @ApiProperty({ description: 'Backend Node.js process uptime' })
  process_uptime_seconds: number;

  @ApiProperty({ type: CpuMetricsDto, description: 'CPU counters visible to the backend' })
  cpu: CpuMetricsDto;

  @ApiProperty({ type: MemoryMetricsDto, description: 'System RAM visible to the backend, in MiB' })
  memory: MemoryMetricsDto;

  @ApiProperty({ type: FilesystemMetricsDto, nullable: true, description: 'Filesystem backing the backend working directory, in GiB' })
  filesystem: FilesystemMetricsDto | null;

  @ApiProperty({ type: NetworkMetricsDto, nullable: true, description: 'Non-loopback traffic in the backend network namespace, in KiB/s and MiB' })
  network: NetworkMetricsDto | null;
}
