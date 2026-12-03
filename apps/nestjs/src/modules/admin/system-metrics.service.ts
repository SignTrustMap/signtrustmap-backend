import { Injectable } from '@nestjs/common';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem, uptime } from 'node:os';
import { performance } from 'node:perf_hooks';
import { exhaustMap, shareReplay, timer } from 'rxjs';
import { SystemMetricsDto } from './dto/system-metrics.dto';

const SAMPLE_INTERVAL_MS = 1000;
const KIB = 1024;
const MIB = KIB ** 2;
const GIB = KIB ** 3;

interface Counters {
  cpu: ReturnType<typeof readCpuCounters>;
  network: { received: number; sent: number } | null;
  time: number;
}

function readCpuCounters() {
  return cpus().map(({ times }) => ({
    idle: times.idle,
    total: times.user + times.nice + times.sys + times.idle + times.irq,
  }));
}

@Injectable()
export class SystemMetricsService {
  private previous?: Counters;
  private pending?: Promise<SystemMetricsDto>;
  private latest?: { metrics: SystemMetricsDto; time: number };

  readonly stream = timer(0, SAMPLE_INTERVAL_MS).pipe(
    exhaustMap(() => this.getSnapshot()),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  getSnapshot(): Promise<SystemMetricsDto> {
    if (this.latest && performance.now() - this.latest.time < SAMPLE_INTERVAL_MS / 2) {
      return Promise.resolve(this.latest.metrics);
    }

    this.pending ??= this.collect().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async collect(): Promise<SystemMetricsDto> {
    const [meminfo, fs, netdev] = await Promise.all([
      readFile('/proc/meminfo', 'utf8').catch(() => null),
      statfs(process.cwd()).catch(() => null),
      readFile('/proc/net/dev', 'utf8').catch(() => null),
    ]);
    const time = performance.now();
    const cpu = readCpuCounters();
    const network = this.readNetworkCounters(netdev);
    const previous = this.previous;
    this.previous = { cpu, network, time };

    const cpuDeltas = previous?.cpu.length === cpu.length
      ? cpu.map((current, index) => ({
        idle: current.idle - previous.cpu[index].idle,
        total: current.total - previous.cpu[index].total,
      }))
      : [];
    const totalTicks = cpuDeltas.reduce((sum, core) => sum + core.total, 0);
    const idleTicks = cpuDeltas.reduce((sum, core) => sum + core.idle, 0);
    const totalMemory = totalmem();
    const availableKiB = meminfo?.match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1];
    const availableMemory = availableKiB === undefined ? freemem() : Number(availableKiB) * KIB;
    const deltaSeconds = previous ? (time - previous.time) / 1000 : 0;

    const metrics: SystemMetricsDto = {
      timestamp: new Date().toISOString(),
      uptime_seconds: uptime(),
      process_uptime_seconds: process.uptime(),
      cpu: {
        total_percent: totalTicks > 0 ? this.cpuPercent(idleTicks, totalTicks) : null,
        per_core_percent: cpuDeltas.map(({ idle, total }) => this.cpuPercent(idle, total)),
        core_count: cpu.length,
      },
      memory: {
        total_mb: totalMemory / MIB,
        available_mb: availableMemory / MIB,
        used_mb: (totalMemory - availableMemory) / MIB,
        percent: totalMemory > 0 ? (1 - availableMemory / totalMemory) * 100 : 0,
      },
      filesystem: fs ? {
        total_gb: fs.blocks * fs.bsize / GIB,
        available_gb: fs.bavail * fs.bsize / GIB,
        used_gb: (fs.blocks - fs.bfree) * fs.bsize / GIB,
      } : null,
      network: network ? {
        download_speed_kbps: this.networkRate(network.received, previous?.network?.received, deltaSeconds),
        upload_speed_kbps: this.networkRate(network.sent, previous?.network?.sent, deltaSeconds),
        total_recv_mb: network.received / MIB,
        total_sent_mb: network.sent / MIB,
      } : null,
    };

    this.latest = { metrics, time };
    return metrics;
  }

  private cpuPercent(idle: number, total: number): number {
    return total > 0 ? Math.min(100, Math.max(0, (1 - idle / total) * 100)) : 0;
  }

  private networkRate(current: number, previous: number | undefined, seconds: number): number | null {
    return previous !== undefined && current >= previous && seconds > 0
      ? (current - previous) / seconds / KIB
      : null;
  }

  private readNetworkCounters(netdev: string | null): Counters['network'] {
    if (!netdev) return null;
    let received = 0;
    let sent = 0;
    for (const line of netdev.split('\n')) {
      const [name, counters] = line.split(':');
      if (!counters || name.trim() === 'lo') continue;
      const values = counters.trim().split(/\s+/);
      const rx = Number(values[0]);
      const tx = Number(values[8]);
      if (Number.isFinite(rx) && Number.isFinite(tx)) {
        received += rx;
        sent += tx;
      }
    }
    return { received, sent };
  }
}
