// Only public failure metadata crosses from a collector into the central panel.
export function cleanCause(cause) {
  if (!cause) return null;
  const value = { code: cause.code || 'COLLECTOR_ERROR',
    detail: String(cause.detail || '').replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@').slice(0, 2000) };
  if (Number.isSafeInteger(cause.retryAfterSeconds) && cause.retryAfterSeconds >= 0 &&
      cause.retryAfterSeconds <= 2 ** 31 - 1) value.retryAfterSeconds = cause.retryAfterSeconds;
  return value;
}

// The original IndiGo verifier uses validEvidence; panel consumers use ok.
export function indigoVerification(report, manifest) {
  const errors = [...(report.errors || [])];
  if (manifest.diagnosticInjection)
    errors.push('Injected diagnostic data cannot enter the observation database.');
  return { ...report, ok: report.validEvidence === true && !manifest.diagnosticInjection, errors };
}
