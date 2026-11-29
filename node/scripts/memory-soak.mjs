// Memory soak: the twelve hosted validators with lanes and the default traffic, as the host runs
// them, sampled for private memory once a minute. A bounded node levels off; a leak climbs.
// Usage from backend, after the release build: node node/scripts/memory-soak.mjs [minutes=45]
// Owns TCP 4930, 4931, 4989 and 4944, QUIC 4950..4962, and one temporary node/target directory.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const minutes = Number(process.argv[2] ?? 45)
assert.ok(Number.isInteger(minutes) && minutes >= 2, 'Give whole minutes, at least 2.')
const backend = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const nodeDir = join(backend, 'node'), target = join(nodeDir, 'target'), chainDir = join(backend, 'chain')
const binary = join(target, 'release', process.platform === 'win32' ? 'acrux.exe' : 'acrux')
const reportPath = join(nodeDir, 'reports/memory-soak.json')
const require = createRequire(join(chainDir, 'package.json'))
const { PublicKey } = require('@solana/web3.js')
const gateway = 'http://127.0.0.1:4930', epochSlots = 432_000, chainId = 'acrux-memory-soak-local'
const pause = ms => new Promise(r => setTimeout(r, ms))
let runDir, child, mock, tail = ''

async function rpc(method, params = {}) {
  const response = await fetch(gateway, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000) })
  const body = await response.json()
  assert.equal(body.error, undefined, `${method}: ${JSON.stringify(body.error)}`)
  return body.result
}
function privateBytes(pid) {
  if (process.platform !== 'win32') {
    const status = spawnSync('cat', [`/proc/${pid}/status`], { encoding: 'utf8' }).stdout
    return Number(/VmRSS:\s+(\d+)/.exec(status)[1]) * 1024
  }
  const out = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).PrivateMemorySize64`], { encoding: 'utf8', windowsHide: true }).stdout
  return Number(out.trim())
}
async function emptySolana(program) {
  const [bridge, bump] = PublicKey.findProgramAddressSync([Buffer.from('bridge')], program)
  const data = Buffer.alloc(98)
  createHash('sha256').update('account:Bridge').digest().subarray(0, 8).copy(data)
  data[16] = bump
  program.toBuffer().copy(data, 17)
  data.writeBigUInt64LE(BigInt(epochSlots), 49)
  createHash('sha256').update(chainId).digest().copy(data, 66)
  const account = { owner: program.toBase58(), executable: false, lamports: 1_572_960, rentEpoch: 0,
    data: [data.toString('base64'), 'base64'], space: data.length }
  mock = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const value = body.method === 'getAccountInfo' && body.params[0] === bridge.toBase58() ? account : body.method === 'getMultipleAccounts' ? [] : null
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value } }))
  })
  await new Promise((r, j) => { mock.once('error', j); mock.listen({ host: '127.0.0.1', port: 4944, exclusive: true }, r) })
}

try {
  runDir = await mkdtemp(join(target, 'memory-soak-'))
  await mkdir(join(runDir, 'genesis'))
  const program = new PublicKey(JSON.parse(await readFile(join(chainDir, 'target/idl/acrux_bridge.json'), 'utf8')).address)
  const rulePath = join(runDir, 'bridge.json')
  await writeFile(rulePath, JSON.stringify({ program: program.toBase58(), fromSlot: 0, epochSlots, chainId, lanesFromSlot: 0 }))
  const env = { ...process.env, ACRUX_BIND: '127.0.0.1', ACRUX_IDENTITY_SEED: randomBytes(32).toString('hex'),
    ACRUX_GENESIS_SEED: 'acrux-dev-seed-v1', ACRUX_BRIDGE: rulePath, ACRUX_PLACEMENTS: join(runDir, 'absent-placements.json'),
    ACRUX_BRIDGE_RPC: 'http://127.0.0.1:4944/left,http://127.0.0.1:4944/right', ACRUX_BRIDGE_PROOF_MAX: '100000',
    ACRUX_BRIDGE_PROOF_GRACE_SLOTS: '1728000' }
  for (const name of ['ACRUX_TRAFFIC_RATE', 'ACRUX_STATE_WRITE_DELAY_MS', 'ACRUX_STATE_WRITE_FAIL_MS', 'ACRUX_LOG_RPC']) delete env[name]
  const genesisPath = join(runDir, 'genesis/acrux-net.json')
  const generated = spawnSync(process.execPath, ['scripts/genesis.mjs', genesisPath], { cwd: chainDir, env, windowsHide: true, encoding: 'utf8', timeout: 30_000 })
  assert.equal(generated.status, 0, generated.stderr)
  const genesis = JSON.parse(await readFile(genesisPath, 'utf8'))
  for (const entry of genesis.programs) entry.path = resolve(chainDir, entry.path)
  await writeFile(genesisPath, JSON.stringify(genesis))
  await emptySolana(program)
  child = spawn(binary, ['net', 'up', '--genesis', genesisPath, '--store', join(runDir, 'net'),
    '--gateway-port', '4930', '--ws-port', '4931', '--metrics-port', '4989', '--base-port', '4950',
    '--peer-port', '4962', '--peer-address', '127.0.0.1:4962'], { cwd: runDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { tail = (tail + d).slice(-20_000) })
  console.log(JSON.stringify({ event: 'soak_started', pid: child.pid, minutes }))
  const samples = []
  for (let minute = 0; minute <= minutes; minute++) {
    await pause(minute === 0 ? 30_000 : 60_000)
    assert.equal(child.exitCode, null, `The soak net exited: ${tail.slice(-4000)}`)
    const sample = { minute, slot: await rpc('getSlot', []), finalized: (await rpc('getFinalizedCblock')).consensusSlot, bytes: privateBytes(child.pid) }
    samples.push(sample)
    console.log(JSON.stringify({ event: 'soak_sample', ...sample, mb: Math.round(sample.bytes / 2 ** 20) }))
  }
  // Slope over the last third, after the warm-up and the 24,000-slot RPC index have filled: bytes
  // per slot and per hour at the host's pace. Run at least 40 minutes for a reading past the fill.
  const settled = samples.slice(Math.floor(samples.length * 2 / 3)), [a, b] = [settled[0], settled.at(-1)]
  const perSlot = (b.bytes - a.bytes) / (b.slot - a.slot)
  const report = { check: 'memory-soak', measuredAt: new Date().toISOString(), minutes, samples,
    bytesPerSlotLastThird: Math.round(perSlot), mbPerHourAt17SlotsPerSecond: Math.round(perSlot * 17.3 * 3600 / 2 ** 20) }
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ event: 'soak_done', bytesPerSlotLastThird: report.bytesPerSlotLastThird, mbPerHourAt17SlotsPerSecond: report.mbPerHourAt17SlotsPerSecond }))
} catch (error) {
  console.error(`The soak net's last output:\n${tail}`)
  throw error
} finally {
  if (child?.pid && child.exitCode === null) { child.kill('SIGKILL'); await pause(2000) }
  if (mock?.listening) { mock.closeAllConnections(); await new Promise(r => mock.close(r)) }
  if (runDir) { assert.ok(resolve(runDir).startsWith(resolve(target) + sep)); await rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}
