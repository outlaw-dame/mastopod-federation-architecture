import { readFileSync } from 'node:fs';
import { validateAudit, requireZeroCritical } from './dependencyAuditEvidence.mjs';
const [fullFile, productionFile, mode, ...extra] = process.argv.slice(2);
if (!fullFile || !productionFile || extra.length || !['inventory', 'require-zero-critical'].includes(mode))
  throw Error('Expected full and production audit files and an explicit qualification mode');
const audits = [['full', fullFile], ['production', productionFile]].map(([scope, file]) => ({
  scope, ...validateAudit(JSON.parse(readFileSync(file, 'utf8'))),
}));
for (const audit of audits) console.log('FEDIFY_AUDIT=' + JSON.stringify(audit));
if (mode === 'require-zero-critical') requireZeroCritical(audits);
console.log('FEDIFY_AUDIT_EVIDENCE_OK=' + mode);
