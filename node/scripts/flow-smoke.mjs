// Run only against an idle local smoke cluster, never during a measured run.
// node node/scripts/flow-smoke.mjs --rpc http://127.0.0.1:5016 --api http://127.0.0.1:5030
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Transaction, FaucetGrant, Balance } from '../../contract/dist/index.js'

const options = new Map()
for (let i = 2; i < process.argv.length; i += 2) options.set(process.argv[i], process.argv[i + 1])
const rpcUrl = options.get('--rpc') ?? 'http://127.0.0.1:5016'
const apiUrl = options.get('--api') ?? 'http://127.0.0.1:5030'
const reportPath = options.get('--report') ?? fileURLToPath(new URL('../target/flow-smoke.json', import.meta.url))
const helper = options.get('--helper') ?? fileURLToPath(new URL('../target/debug/examples/prepare_transfer.exe', import.meta.url))
for (const url of [rpcUrl, apiUrl]) {
  assert(['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Smoke calls must stay on loopback')
}
let sequence = 0
async function rpcResult(method, params = {}) {
  const response = await fetch(rpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    signal: AbortSignal.timeout(15_000),
  })
  assert(response.ok, `${method}: HTTP ${response.status}`)
  return response.json()
}
async function rpc(method, params = {}) {
  const result = await rpcResult(method, params)
  assert(!result.error, `${method}: ${JSON.stringify(result.error)}`)
  return result.result
}
async function rejection(method, params, code) {
  const response = await rpcResult(method, params)
  assert(response.error, `${method} unexpectedly accepted malformed input`)
  assert.equal(response.error.data?.error?.code, code, JSON.stringify(response.error))
  return response.error.data.error.code
}
async function latestSlot() {
  const recent = await rpc('getRecentSlots', { limit: 1 })
  assert(Array.isArray(recent) && recent.length === 1, 'Expected a current slot')
  return recent[0].slot
}
async function follow(id) {
  const states = []
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const tx = Transaction.parse(await rpc('getTransaction', { id }))
    if (states.at(-1) !== tx.state) states.push(tx.state)
    if (tx.state === 'failed' || tx.state === 'expired') throw new Error(`${id}: ${tx.state}: ${tx.failure}`)
    if (tx.state === 'finalized') return { states, transaction: tx }
    await delay(50)
  }
  throw new Error(`${id}: finalization timed out; observed ${states.join(', ')}`)
}

const startedAt = new Date().toISOString()
const blockhash = await rpc('getLatestBlockhash')
const { stdout } = await promisify(execFile)(helper, [blockhash.blockhash, String(await latestSlot() + 16)], {
  timeout: 30_000, maxBuffer: 1_048_576, windowsHide: true,
})
const prepared = JSON.parse(stdout)
const beforeBalance = Balance.parse(await rpc('getBalance', { address: prepared.feePayer }))
const grantResponse = await fetch(new URL('/v1/faucet', apiUrl), {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ address: prepared.feePayer }), signal: AbortSignal.timeout(15_000),
})
assert(grantResponse.ok, `Faucet: ${grantResponse.status} ${await grantResponse.clone().text()}`)
const grant = FaucetGrant.parse(await grantResponse.json())
assert(grant.transactionId, 'Node faucet must return the real transaction ID')
const funding = await follow(grant.transactionId)
assert(funding.states.includes('sent'), `Faucet sent state missing: ${funding.states.join(', ')}`)
const fundedBalance = Balance.parse(await rpc('getBalance', { address: prepared.feePayer }))
assert.equal(BigInt(fundedBalance.lamports) - BigInt(beforeBalance.lamports), BigInt(grant.amountLamports))

const plain = structuredClone(prepared.plain)
let current = await latestSlot()
plain.header.targetSlot = current
const late = await rejection('submitTransaction', plain, 'TRANSACTION_EXPIRED')
plain.header.targetSlot = current + 128
const future = await rejection('submitTransaction', plain, 'INVALID_INPUT')
plain.header.targetSlot = await latestSlot() + 3
const accepted = await rpc('submitTransaction', plain)
const duplicate = await rpc('submitTransaction', plain)
assert.deepEqual(duplicate, accepted)
const changed = structuredClone(plain)
changed.receivers = [plain.receivers[0]]
const conflict = await rejection('submitTransaction', changed, 'IDEMPOTENCY_CONFLICT')
const transfer = await follow(accepted.id)
const recipient = Balance.parse(await rpc('getBalance', { address: prepared.recipient }))
assert.equal(recipient.lamports, '10000')
assert.deepEqual(await rpc('submitTransaction', plain), accepted, 'Identical retry stays accepted after finalization')

const malformed = structuredClone(prepared.fragments[0])
malformed.keyShare = Buffer.alloc(34).toString('base64')
const malformedResult = await rpcResult('submitFragment', malformed)
assert(malformedResult.error, 'Malformed key share was accepted')
const progressBefore = (await rpc('getCounters')).slots
await delay(500)
const progressAfter = (await rpc('getCounters')).slots
assert(progressAfter > progressBefore, 'Malformed fragment stopped slot production')

const report = {
  startedAt, completedAt: new Date().toISOString(), rpcUrl, apiUrl,
  faucet: { id: grant.transactionId, states: funding.states, amountLamports: grant.amountLamports },
  plain: { id: accepted.id, states: transfer.states, duplicate: true, finalizedDuplicate: true, recipientLamports: recipient.lamports },
  rejected: { late, future, conflict, malformedFragment: malformedResult.error.data?.error?.code },
  progress: { before: progressBefore, after: progressAfter },
}
await mkdir(dirname(reportPath), { recursive: true })
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
