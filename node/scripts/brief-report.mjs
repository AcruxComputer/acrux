// Prints the acceptance figures of a run's last-run.json and profile.json.
import { readFileSync } from 'node:fs';
const dir = process.argv[2];
const r = JSON.parse(readFileSync(`${dir}/last-run.json`, 'utf8'));
for (const k of ['finalizedCblocks','skippedCblocks','proposerWithinWindowPacingUs','proposerHandoverGapUs','withinWindowPacingUs','windowHandoverGapUs','commitSpreadUs','finalizationUs','maximumExecutionSkewSlots','maximumExecutionLagSlots','mismatchingStateHashHeights','comparedStateHashHeights','generatedTransactions','validatorLastExecuted'])
  if (k in r) console.log(k, JSON.stringify(r[k]));
const om = r.omittedCommitments ?? [];
const windows = [...new Set(om.map(o => Math.floor(o.slot / 16)))];
console.log('omitted', om.length, 'windows', windows.length, windows.slice(0, 20).join(','));
const p = JSON.parse(readFileSync(`${dir}/profile.json`, 'utf8'));
const worst = {};
for (const x of p.phases) { const m = x.measurement; if (!worst[x.phase] || m.maximumUs > worst[x.phase].max) worst[x.phase] = { max: m.maximumUs, node: x.node, mean: m.meanUs }; }
for (const [k, v] of Object.entries(worst).sort((a, b) => b[1].max - a[1].max).slice(0, 12)) console.log('  ', k.padEnd(36), JSON.stringify(v));
