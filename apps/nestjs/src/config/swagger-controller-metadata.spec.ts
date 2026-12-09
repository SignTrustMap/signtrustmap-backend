import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { AdminController } from '../modules/admin/admin.controller';
import { AdminAiopsProxyController } from '../modules/admin/aiops-proxy.controller';
import { MlopsController } from '../modules/admin/mlops.controller';
import { SystemMetricsController } from '../modules/admin/system-metrics.controller';
import { AuthController } from '../modules/auth/presentation/auth.controller';
import { CatalogController } from '../modules/catalog/catalog.controller';
import { DailyTasksController } from '../modules/daily-tasks/daily-tasks.controller';
import { GeocodingController } from '../modules/geocoding/presentation/geocoding.controller';
import { SpatialAdminController } from '../modules/spatial-admin/presentation/spatial-admin.controller';
import { SignGeolocationController } from '../modules/geolocation/presentation/sign-geolocation.controller';
import { HealthController } from '../modules/health/presentation/health.controller';
import { LeaderboardController } from '../modules/leaderboard/leaderboard.controller';
import { ModerationController } from '../modules/moderation/presentation/moderation.controller';
import { NavigationController } from '../modules/navigation/presentation/navigation.controller';
import { RoutingController } from '../modules/navigation/presentation/routing.controller';
import { SavedRoutesController } from '../modules/navigation/presentation/saved-routes.controller';
import { NotificationsController } from '../modules/notifications/notifications.controller';
import { AdminPaymentsController } from '../modules/payments/presentation/admin-payments.controller';
import { PaymentsController } from '../modules/payments/presentation/payments.controller';
import { PlacesController } from '../modules/places/places.controller';
import { RevalidationController } from '../modules/revalidation/presentation/revalidation.controller';
import { BountyBoardController } from '../modules/reviews/presentation/bounty-board.controller';
import { CandidatesController } from '../modules/reviews/presentation/candidates.controller';
import { ReviewsController } from '../modules/reviews/presentation/reviews.controller';
import { RewardsController } from '../modules/rewards/presentation/rewards.controller';
import { VerifiedSignController } from '../modules/sign-map/presentation/verified-sign.controller';
import { CameraProfileController } from '../modules/survey/presentation/camera-profile.controller';
import { SurveyController } from '../modules/survey/presentation/survey.controller';
import { SystemParametersController } from '../modules/system-parameters/system-parameters.controller';
import { WalletController } from '../modules/wallet/presentation/wallet.controller';
import { OPENAPI_TAGS } from './swagger.config';

const API_TAGS_METADATA = 'swagger/apiUseTags';
const API_OPERATION_METADATA = 'swagger/apiOperation';
const ROUTE_METHOD_METADATA = 'method';

const ALL_CONTROLLERS = [
  { controller: AuthController, tag: 'Auth' },
  { controller: WalletController, tag: 'Wallet' },
  { controller: PaymentsController, tag: 'Payments' },
  { controller: PlacesController, tag: 'Places' },
  { controller: GeocodingController, tag: 'Geocoding' },
  { controller: SpatialAdminController, tag: 'Spatial Admin' },
  { controller: RoutingController, tag: 'Routing' },
  { controller: NavigationController, tag: 'Navigation' },
  { controller: SavedRoutesController, tag: 'Saved Routes' },
  { controller: VerifiedSignController, tag: 'Sign Map' },
  { controller: SignGeolocationController, tag: 'Geolocation' },
  { controller: SurveyController, tag: 'Survey Submissions' },
  { controller: CameraProfileController, tag: 'Survey Submissions' },
  { controller: ReviewsController, tag: 'Reviews' },
  { controller: BountyBoardController, tag: 'Reviewer Bounty Board' },
  { controller: CandidatesController, tag: 'Candidates' },
  { controller: RevalidationController, tag: 'Revalidation' },
  { controller: CatalogController, tag: 'Catalog' },
  { controller: ModerationController, tag: 'Moderation' },
  { controller: DailyTasksController, tag: 'Daily Tasks' },
  { controller: LeaderboardController, tag: 'Leaderboard' },
  { controller: NotificationsController, tag: 'Notifications' },
  { controller: AdminController, tag: 'Admin' },
  { controller: SystemMetricsController, tag: 'Admin' },
  { controller: AdminPaymentsController, tag: 'Admin' },
  { controller: RewardsController, tag: 'Admin Rewards' },
  { controller: SystemParametersController, tag: 'Admin System Parameters' },
  { controller: AdminAiopsProxyController, tag: 'Admin AIOps Governance' },
  { controller: MlopsController, tag: 'MLOps Operations' },
  { controller: HealthController, tag: 'Health' },
];

describe('OpenAPI controller metadata', () => {
  it.each(ALL_CONTROLLERS)('$controller.name uses registered tag $tag', ({
    controller,
    tag,
  }) => {
    const configuredTags = OPENAPI_TAGS.map((item) => item.name);

    expect(Reflect.getMetadata(API_TAGS_METADATA, controller)).toEqual([tag]);
    expect(configuredTags).toContain(tag);
  });

  it('has no orphaned tags in OPENAPI_TAGS without a matching active controller', () => {
    const controllerTags = new Set(ALL_CONTROLLERS.map((c) => c.tag));
    const configuredTags = OPENAPI_TAGS.map((t) => t.name);

    for (const tag of configuredTags) {
      expect(controllerTags.has(tag)).toBe(true);
    }
  });

  it.each(ALL_CONTROLLERS)(
    '$controller.name explains each endpoint',
    ({ controller }) => {
      const prototype = controller.prototype as unknown as Record<
        string,
        unknown
      >;
      const routeHandlers = Object.getOwnPropertyNames(prototype)
        .map((name) => prototype[name])
        .filter(
          (handler) =>
            typeof handler === 'function' &&
            Reflect.hasMetadata(ROUTE_METHOD_METADATA, handler),
        );

      expect(routeHandlers.length).toBeGreaterThan(0);

      for (const handler of routeHandlers) {
        const operation = Reflect.getMetadata(
          API_OPERATION_METADATA,
          handler as object,
        ) as { summary?: string; description?: string } | undefined;

        expect(operation?.summary).toBeTruthy();
        expect(operation?.description).toBeTruthy();
      }
    },
  );

  it('keeps HealthController public for Docker/Coolify health probes', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, HealthController)).toBe(true);
  });

  it('enforces @Roles(ADMIN) on AdminAiopsProxyController and SystemParametersController', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminAiopsProxyController)).toEqual(['ADMIN']);
    expect(Reflect.getMetadata(ROLES_KEY, SystemParametersController)).toEqual(['ADMIN']);
  });
});
