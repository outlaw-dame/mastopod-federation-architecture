import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateAudit, requireZeroCritical } from './dependencyAuditEvidence.mjs';
const empty = () => ({ metadata: { vulnerabilities: { info:0, low:0, moderate:0, high:0, critical:0, total:0 } }, vulnerabilities:{} });
test('validates empty and consistent noncritical evidence', () => {
  assert.equal(validateAudit(empty()).counts.total, 0);
  const report=empty();
  report.metadata.vulnerabilities.high=1;report.metadata.vulnerabilities.total=1;
  report.vulnerabilities['synthetic-fixture']={severity:'high',isDirect:false,fixAvailable:false};
  const checked=validateAudit(report);
  assert.equal(checked.findings[0].severity,'high');
  assert.doesNotThrow(()=>requireZeroCritical([checked]));
});
test('does not accept malformed or contradictory audit evidence', () => {
  for(const report of [null, [], {error:{}}, {...empty(),vulnerabilities:[]},
      {...empty(),metadata:{vulnerabilities:{...empty().metadata.vulnerabilities,total:1}}},
      {...empty(),metadata:{vulnerabilities:{...empty().metadata.vulnerabilities,critical:-1}}},
      {...empty(),vulnerabilities:{fixture:{severity:'unknown',isDirect:false}}},
      {...empty(),vulnerabilities:{fixture:{severity:'high',isDirect:false}}}])
    assert.throws(()=>validateAudit(report));
});
test('critical evidence remains valid inventory but fails the explicit qualification gate', () => {
  const report=empty();report.metadata.vulnerabilities.critical=1;report.metadata.vulnerabilities.total=1;
  report.vulnerabilities.fixture={severity:'critical',isDirect:true,fixAvailable:true};
  const critical=validateAudit(report), clean=validateAudit(empty());
  assert.throws(()=>requireZeroCritical([critical,clean]),/Critical dependency findings/);
  assert.throws(()=>requireZeroCritical([clean,critical]),/Critical dependency findings/);
  assert.doesNotThrow(()=>requireZeroCritical([clean,clean]));
});
