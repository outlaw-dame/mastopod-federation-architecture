/** Validate npm's locked audit evidence rather than trusting a success exit. */
const severities = ['info', 'low', 'moderate', 'high', 'critical'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
export function validateAudit(report) {
  if (!record(report) || report.error || !record(report.metadata) ||
      !record(report.metadata.vulnerabilities) || !record(report.vulnerabilities))
    throw Error('Invalid npm audit evidence');
  const counts = report.metadata.vulnerabilities;
  if (!natural(counts.total) || !severities.every(key => natural(counts[key])))
    throw Error('Invalid npm audit counts');
  const observed = Object.fromEntries(severities.map(key => [key, 0]));
  const findings = Object.entries(report.vulnerabilities).map(([name, finding]) => {
    if (!name || !record(finding) || !severities.includes(finding.severity) ||
        typeof finding.isDirect !== 'boolean')
      throw Error('Invalid npm audit finding');
    observed[finding.severity]++;
    return { name, severity: finding.severity, direct: finding.isDirect, fixAvailable: finding.fixAvailable };
  });
  if (findings.length !== counts.total || severities.some(key => observed[key] !== counts[key]))
    throw Error('Inconsistent npm audit evidence');
  return { counts: Object.fromEntries([...severities, 'total'].map(key => [key, counts[key]])), findings };
}
export function requireZeroCritical(audits) {
  if (audits.some(audit => audit.counts.critical !== 0))
    throw Error('Critical dependency findings require remediation before dependency update qualification');
}
