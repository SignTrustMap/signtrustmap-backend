import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminService } from './admin.service';
import { AdminController } from './admin.controller';
import { MlopsController } from './mlops.controller';
import { AdminAiopsProxyController } from './aiops-proxy.controller';
import { WalletModule } from '../wallet/wallet.module';
import { ModerationModule } from '../moderation/moderation.module';
import { User } from '../auth/infrastructure/persistence/user.entity';
import { UserRole } from '../auth/infrastructure/persistence/user-role.entity';
import { Role } from '../auth/infrastructure/persistence/role.entity';
import { AuditLog } from './audit-log.entity';
import { AiModelVersion } from './ai-model-version.entity';
import { ModelTrainingJob } from './model-training-job.entity';
import { UserStatusHistory } from './user-status-history.entity';
import { ConsensusConfig } from '../consensus/infrastructure/persistence/consensus-config.entity';
import { FreshnessRule } from '../revalidation/infrastructure/persistence/freshness-rule.entity';
import { RouteClassification } from '../revalidation/infrastructure/persistence/route-classification.entity';
import { TrafficSignType } from '../catalog/traffic-sign-type.entity';
import { SignCategory } from '../catalog/sign-category.entity';
import { RewardRule } from '../rewards/infrastructure/persistence/reward-rule.entity';
import { SystemFeatureFlag } from './system-feature-flag.entity';
import { SystemSwitchModule } from './system-switch.module';
import { SystemMetricsController } from './system-metrics.controller';
import { SystemMetricsService } from './system-metrics.service';
import { VerifiedSignOrmEntity } from '../sign-map/infrastructure/persistence/verified-sign.orm-entity';
import { SignLifecycleEvent } from '../sign-map/infrastructure/persistence/sign-lifecycle-event.entity';
import { GeocodingModule } from '../geocoding/geocoding.module';

@Module({
  imports: [
    WalletModule,
    SystemSwitchModule,
    GeocodingModule,
    forwardRef(() => ModerationModule),
    TypeOrmModule.forFeature([
      User,
      UserRole,
      Role,
      AuditLog,
      AiModelVersion,
      ModelTrainingJob,
      UserStatusHistory,
      ConsensusConfig,
      FreshnessRule,
      RouteClassification,
      TrafficSignType,
      SignCategory,
      RewardRule,
      SystemFeatureFlag,
      VerifiedSignOrmEntity,
      SignLifecycleEvent,
    ]),
  ],
  controllers: [AdminController, MlopsController, AdminAiopsProxyController, SystemMetricsController],
  providers: [AdminService, SystemMetricsService],
  exports: [AdminService, SystemSwitchModule],
})
export class AdminModule {}
