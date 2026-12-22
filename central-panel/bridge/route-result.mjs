import {isIP} from 'node:net';

// Only public, verified connection metadata may cross the collector protocol.
export function attachRouteEvidence(task, {routeId, proof, startedAt}) {
  if (!routeId) return task;
  const recognizedProxyFailure = ['failed', 'blocked'].includes(task.status) &&
    ['PROXY_CONNECTION_FAILED', 'PROXY_EGRESS_UNVERIFIED', 'PROXY_EXIT_CHANGED'].includes(task.cause?.code);
  const verifiedAt = Date.parse(proof?.verified_at);
  const verified = !recognizedProxyFailure && proof?.route_id === routeId && proof.mode === 'proxy' &&
    proof.egress_verified === true && typeof proof.verified_exit_ip === 'string' &&
    isIP(proof.verified_exit_ip) && Number.isFinite(verifiedAt) &&
    verifiedAt >= startedAt && verifiedAt <= Date.now() + 1000;
  const networkRoute = {route_id: routeId, mode: 'proxy', egress_verified: !!verified};
  if (verified) Object.assign(networkRoute, {
    verified_exit_ip: proof.verified_exit_ip, verified_at: proof.verified_at
  });
  const result = {...task, networkRoute};
  if (['ok', 'empty', 'failed', 'blocked'].includes(task.status) && !verified) {
    result.status = 'blocked';
    result.evidenceVerified = false;
    if (!recognizedProxyFailure) result.cause = {code: 'PROXY_EGRESS_UNVERIFIED',
      detail: 'The configured browser proxy exit was not verified for this collector turn; no direct fallback was used.'};
  }
  return result;
}
