import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { connectDatabase } from '../dist/db.js'
import { NodeLab } from '../dist/node-lab.js'

const url = new URL(process.env.DATABASE_URL)
assert.equal(url.pathname, '/acrux_lab_check')
const database = connectDatabase(url.href)
const lab = new NodeLab(database.db)
try {
  const run = await lab.start('crash', 'acrux-crash-1')
  let row
  for (let i = 0; i < 360; i++) {
    row = await database.db.labRun.findUniqueOrThrow({ where: { id: run.id } })
    if (['done', 'failed_to_start'].includes(row.status)) break
    await pause(500)
  }
  assert.equal(row.status, 'done', String(row.failure))
  assert.equal(row.failure, null)
  const events = await lab.events(run.id)
  assert.equal(events.at(-1).data.status, 'done')
  assert.ok(events.length > 2)
  console.log(JSON.stringify({ check: 'real-lab', scenario: row.scenario, status: row.status, events: events.length, outcome:row.outcome.outcome }))
} finally { await lab.close(); await database.close() }
