import { SystemParametersService } from '../../system-parameters/system-parameters.service';

export const GPS_VERIFICATION_REQUIRED_COUNT_PARAM = 'reviewer.gps_verification_required_count';
export const CONSENSUS_MIN_VOTES_REQUIRED_PARAM = 'consensus.min_votes_required';
export const DEFAULT_REQUIRED_VERIFICATIONS = 3;

/**
 * Resolves a positive integer verification quorum from SystemParametersService,
 * falling back to DEFAULT_REQUIRED_VERIFICATIONS (3) when unavailable or invalid.
 */
export async function resolvePositiveIntegerParam(
  paramService: Pick<SystemParametersService, 'getNumber'> | undefined,
  key: string,
  fallback = DEFAULT_REQUIRED_VERIFICATIONS,
): Promise<number> {
  if (!paramService || typeof paramService.getNumber !== 'function') {
    return fallback;
  }
  const raw = await paramService.getNumber(key, fallback);
  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}
