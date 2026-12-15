// Starts the local validator in WSL (hub_registry, demo_pool and acrux_bridge loaded), runs the
// test files against it, and stops it again. The Hub Registry's own suite initializes the
// registry, so it runs on a validator of its own without the Acrux Net genesis accounts, the
// registry's among them; the other suites run with them.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Connection, Keypair } from '@solana/web3.js'
import { chainDir, devKeypair } from '../scripts/dev-keys.mjs'
import { bridgeFixtures } from './bridge-fixtures.mjs'
import { RPC_URL } from '../scripts/registry.mjs'

const wslPath = (p) => p.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replaceAll('\\', '/')
const genesis = JSON.parse(readFileSync(join(chainDir, 'genesis/acrux-net.json'), 'utf8'))

async function suite(files, withGenesis) {
  const state = mkdtempSync(join(chainDir, 'target', 'anchor-test-'))
  const accounts = join(state, 'accounts')
  const payer = join(state, 'local-authority.json')
  writeFileSync(payer, JSON.stringify(Array.from(devKeypair('local-authority').secretKey)))
  mkdirSync(accounts, { recursive: true })
  const fixtures = files.some(file => file.endsWith('acrux_bridge.test.mjs')) ? bridgeFixtures() : []
  for (const a of [...(withGenesis ? genesis.accounts : []), ...fixtures]) {
    writeFileSync(join(accounts, `${a.address}.json`), JSON.stringify({
      pubkey: a.address,
      account: { lamports: a.lamports, data: [a.data, 'base64'], owner: a.owner, executable: a.executable, rentEpoch: 0 },
    }))
  }
  const validator = spawn('wsl.exe', [
    '--exec', 'env', `ACRUX_TEST_RPC_PORT=${new URL(RPC_URL).port}`, `ACRUX_TEST_AUTHORITY=${wslPath(payer)}`,
    'bash', wslPath(join(chainDir, 'scripts/validator.sh')), wslPath(state), '32',
    '--bpf-program', genesis.programs[0].address, wslPath(join(chainDir, genesis.programs[0].path)),
    '--account-dir', wslPath(accounts),
    // The bridge, built beside the genesis programs.
    '--upgradeable-program', 'EDm6HxGArNEgGfWRZwvj42f4euc9oPQWVUwUbkK3PEe5', wslPath(join(chainDir, 'target/deploy/acrux_bridge.so')), wslPath(payer),
  ], { stdio: 'ignore' })
  const closed = new Promise((done) => validator.once('close', done))
  let status = 1
  try {
    const connection = new Connection(RPC_URL, 'confirmed')
    for (let i = 0; ; i++) {
      if (validator.exitCode !== null) throw new Error(`The validator exited. See ${join(state, 'validator.log')}`)
      if ((await connection.getSlot().catch(() => 0)) > 1) {
        const keyFile = join(state, 'ledger', 'validator-keypair.json')
        if (!existsSync(keyFile)) throw new Error(`The RPC port is already serving another validator: ${RPC_URL}`)
        const expected = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyFile, 'utf8'))))
        const identity = (await connection._rpcRequest('getIdentity', [])).result?.identity
        if (identity !== expected.publicKey.toBase58()) {
          throw new Error(`Unexpected validator identity at ${RPC_URL}`)
        }
        break
      }
      if (i > 120) throw new Error('The validator did not start')
      await new Promise((r) => setTimeout(r, 500))
    }
    status = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { cwd: chainDir, stdio: 'inherit' }).status ?? 1
  } finally {
    // Stop exactly the validator this run started: its Linux PID, then the wsl.exe that held it.
    if (validator.exitCode === null) {
      const pidFile = join(state, 'validator.pid')
      if (existsSync(pidFile)) {
        const pid = readFileSync(pidFile, 'utf8').trim()
        if (!/^[1-9]\d*$/.test(pid)) throw new Error('Invalid validator PID')
        const args = spawnSync('wsl.exe', ['--exec', 'cat', `/proc/${pid}/cmdline`], { encoding: 'utf8' }).stdout?.split('\0') ?? []
        if (args.includes(wslPath(join(state, 'ledger')))) spawnSync('wsl.exe', ['--exec', 'kill', pid])
      }
      await closed
    }
  }
  if (status === 0) rmSync(state, { recursive: true, force: true })
  else console.error(`Validator logs: ${state}`)
  return status
}

const files = process.argv.slice(2).length ? process.argv.slice(2) : ['tests/hub_registry.test.mjs', 'tests/demo_pool.test.mjs', 'tests/acrux_bridge.test.mjs']
const registry = files.filter(f => f.includes('hub_registry'))
const rest = files.filter(f => !f.includes('hub_registry'))
let status = 0
if (registry.length) status ||= await suite(registry, false)
if (rest.length) status ||= await suite(rest, true)
process.exit(status)
