// From backend/chain: node scripts/native-refund-check.mjs
// Requires the upgraded bridge on a fresh local validator (4990), its funded local authority,
// built API and node, and local Postgres from api/.env with permission to create a test database.
// Owns loopback ports 5041..5044 and 5062..5073. Allow about five minutes.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { parseEnv } from 'node:util'
import dgram from 'node:dgram'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join, resolve, sep } from 'node:path'
import anchor from '@coral-xyz/anchor'
import {
  MINT_SIZE, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintInstruction, createMintToInstruction, getAssociatedTokenAddressSync,
  unpackAccount,
} from '@solana/spl-token'
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { chainDir, DEV_SEED, devKeypair } from './dev-keys.mjs'
import { bridgeProgram, pdas, seed } from './bridge-relay.mjs'
import { connectDatabase } from '../../api/dist/db.js'
import { readBridgeRelayerConfig } from '../../api/dist/bridge-relayer/config.js'
import { createBridgeRelayer } from '../../api/dist/bridge-relayer/service.js'
import { BridgeReader, readBridgeTransfers } from '../../api/dist/bridge.js'

const apiDir = resolve(chainDir, '../api')
const requireApi = createRequire(join(apiDir, 'package.json'))
const { Pool } = requireApi('pg')
const dbUrl = new URL(process.env.DATABASE_URL ?? parseEnv(readFileSync(join(apiDir, '.env'), 'utf8')).DATABASE_URL)
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(dbUrl.hostname), 'This check owns a temporary database on local Postgres.')
const admin = new Pool({ connectionString: dbUrl.href, connectionTimeoutMillis: 5000 })
const database = 'acrux_refund_' + randomBytes(8).toString('hex')
let dbCreated = false, databaseConnection
const nativeFromSlot = 16, epochSlots = 4096, creditRefundFromSlot = epochSlots
const scale = 1000n, good = 2000000n, early = 3100000n, late = 4700000n
const nodeDir = resolve(chainDir, '../node'), target = join(nodeDir, 'target')
const binary = join(target, 'release', process.platform === 'win32' ? 'acrux.exe' : 'acrux')
const solanaPort = Number(process.env.REFUND_CHECK_SOLANA_PORT ?? 4990)
assert.ok(Number.isInteger(solanaPort) && solanaPort > 0 && solanaPort < 65535)
const solanaUrl = `http://127.0.0.1:${solanaPort}`, gateway = 'http://127.0.0.1:5041', internal = 'http://127.0.0.1:5043'
const fetchBounded = (input, init = {}) => fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) })
const connection = url => new Connection(url, { commitment: 'confirmed', disableRetryOnRateLimit: true, fetch: fetchBounded })
const solana = connection(solanaUrl), acrux = connection(gateway)
const authority = devKeypair('local-authority'), holder = Keypair.generate(), mintKeypair = Keypair.generate()
const mint = mintKeypair.publicKey
const onSolana = bridgeProgram(solana, authority)
const program = onSolana.programId, addresses = pdas(program)
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program)[0]
const u64 = value => { const data = Buffer.alloc(8); data.writeBigUInt64LE(BigInt(value.toString())); return data }

const source = getAssociatedTokenAddressSync(mint, authority.publicKey)
const vault = pda(Buffer.from('vault'), mint.toBuffer())
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
let runDir, child, tail = '', interrupted = false, childError
process.once('SIGINT', () => { interrupted = true })
process.once('SIGTERM', () => { interrupted = true })
function ownNet() {
  if (interrupted) throw new Error('Refund check interrupted.')
  if (childError) throw childError
  if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`The local net exited: ${tail.slice(-6000)}`)
}
async function until(label, seconds, read) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    ownNet()
    const value = await read()
    if (value) return value
    await pause(500)
  }
  throw new Error(`${label}: deadline exceeded after ${seconds}s.`)
}
async function rpc(method, params = {}) {
  const answer = await fetchBounded(gateway, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  assert.ok(answer.ok, `${method}: HTTP ${answer.status}`)
  const body = await answer.json()
  if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { rpcCode: body.error.data?.error?.code })
  return body.result
}
async function send(chain, instructions, payer, additional = []) {
  const latest = await chain.getLatestBlockhash('confirmed')
  const transaction = new Transaction({ feePayer: payer.publicKey, ...latest }).add(...instructions)
  const signers = [payer, ...additional].filter((key, i, all) => all.findIndex(other => other.publicKey.equals(key.publicKey)) === i)
  transaction.sign(...signers)
  const signature = await chain.sendRawTransaction(transaction.serialize(), { preflightCommitment: 'confirmed', maxRetries: 0 })
  await until(`Finalizing ${signature}`, 90, async () => {
    const status = (await chain.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0]
    if (status?.err) throw new Error(`${signature}: ${JSON.stringify(status.err)}`)
    return status?.confirmationStatus === 'finalized'
  })
  return signature
}
// Keep the reference relay's instruction encoding, while using bounded HTTP confirmation here.
onSolana.provider.sendAndConfirm = (transaction, signers = []) => send(solana, transaction.instructions, authority, signers)
const token = async (chain, address) => {
  const info = await chain.getAccountInfo(address, 'finalized')
  return info ? unpackAccount(address, info, TOKEN_PROGRAM_ID) : null
}
async function freePorts() {
  for (const port of [5041, 5042, 5043]) {
    const server = net.createServer()
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ port, host: '127.0.0.1', exclusive: true }, resolve) })
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
  for (const port of [5044, ...Array.from({ length: 12 }, (_, i) => 5062 + i)]) {
    const socket = dgram.createSocket('udp4')
    try { await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind({ port, address: '127.0.0.1', exclusive: true }, resolve) }) }
    finally { try { socket.close() } catch (error) { if (error.code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') throw error } }
  }
}
async function deposit(amount, recipient) {
  const sequence = (await onSolana.account.bridge.fetch(addresses.bridge)).deposits
  const instruction = await onSolana.methods.deposit(new anchor.BN(amount.toString()), recipient).accountsStrict({
    depositor: authority.publicKey, bridge: addresses.bridge, mint, ceiling: addresses.ceiling(mint), allowed: addresses.allowed(mint), source,
    vault: pda(Buffer.from('vault'), mint.toBuffer()), record: pda(Buffer.from('deposit'), u64(sequence)),
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    eventAuthority: pda(Buffer.from('__event_authority')), program,
  }).instruction()
  return send(solana, [instruction], authority)
}

try {
  await freePorts()
  assert.equal(await solana.getAccountInfo(addresses.bridge, 'finalized'), null, 'Start with an uninitialized local bridge.')
  await admin.query(`CREATE DATABASE "${database}"`)
  dbCreated = true
  dbUrl.pathname = '/' + database
  const migration = spawnSync(process.execPath, [requireApi.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: apiDir, env: { ...process.env, DATABASE_URL: dbUrl.href }, windowsHide: true, timeout: 120000, encoding: 'utf8',
  })
  assert.equal(migration.status, 0, 'Could not migrate the disposable stand database.')
  databaseConnection = connectDatabase(dbUrl.href)
  const { db } = databaseConnection
  const mintRent = await solana.getMinimumBalanceForRentExemption(MINT_SIZE)
  await send(solana, [
    SystemProgram.createAccount({ fromPubkey: authority.publicKey, newAccountPubkey: mint, lamports: mintRent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMintInstruction(mint, 6, authority.publicKey, null, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(authority.publicKey, source, authority.publicKey, mint, TOKEN_PROGRAM_ID),
    createMintToInstruction(mint, source, authority.publicKey, good + early + late, [], TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: holder.publicKey, lamports: 1_000_000_000 }),
  ], authority, [mintKeypair])
  runDir = mkdtempSync(join(target, 'native-refund-check-'))
  const rule = { program: program.toBase58(), fromSlot: 0, epochSlots, chainId: 'acrux-refund-check', creditRefundFromSlot, nativeFromSlot, nativeMint: mint.toBase58(), nativeScale: Number(scale) }
  writeFileSync(join(runDir, 'bridge.json'), JSON.stringify(rule))
  mkdirSync(join(runDir, 'placements'))
  const env = { ...process.env, ACRUX_GENESIS_SEED: DEV_SEED, ACRUX_IDENTITY_SEED: process.env.ACRUX_IDENTITY_SEED || String(randomBytes(4).readUInt32LE()), ACRUX_BIND: '127.0.0.1', ACRUX_BRIDGE: join(runDir, 'bridge.json'), ACRUX_BRIDGE_RPC: `${solanaUrl},${solanaUrl}`, ACRUX_BRIDGE_PROOF_MAX: '100000', ACRUX_PLACEMENTS: join(runDir, 'placements/placements.json') }
  for (const name of ['ACRUX_STATE_WRITE_DELAY_MS', 'ACRUX_STATE_WRITE_FAIL_MS', 'ACRUX_LOG_RPC']) delete env[name]

  writeFileSync(env.ACRUX_PLACEMENTS, JSON.stringify({ placements: [] }))
  mkdirSync(join(runDir, 'genesis'))
  const genesis = join(runDir, 'genesis/acrux-net.json')
  const generated = spawnSync(process.execPath, ['scripts/genesis.mjs', genesis], { cwd: chainDir, env, windowsHide: true, encoding: 'utf8', timeout: 30_000 })
  assert.equal(generated.status, 0, 'Prepare a local genesis matching the local identity seed.')
  const state = JSON.parse(readFileSync(genesis, 'utf8'))
  for (const entry of state.programs) entry.path = resolve(chainDir, entry.path)
  writeFileSync(genesis, JSON.stringify(state))
  child = spawn(binary, ['net', 'up', '--genesis', genesis, '--store', join(runDir, 'net'), '--gateway-port', '5041', '--ws-port', '5042', '--metrics-port', '5043', '--base-port', '5062', '--peer-port', '5044', '--peer-address', '127.0.0.1:5044', '--traffic-rate', '0'], { cwd: nodeDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.once('error', error => { childError = error })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { tail = (tail + data).slice(-64_000) })
  const first = await until('First durable cblock proof', 60, async () => {
    try { return await rpc('getCblockProof', { latest: true }) }
    catch (error) {
      if (error.cause?.code === 'ECONNREFUSED' || error.rpcCode === 'NOT_FOUND') return null
      throw error
    }
  })

  const badRecipient = new PublicKey(state.faucet.tokenAccounts[0])
  assert.ok((await acrux.getAccountInfo(badRecipient, 'finalized')).owner.equals(TOKEN_PROGRAM_ID))
  await seed(onSolana, first, epochSlots)
  await send(solana, [await onSolana.methods.allowMint().accountsStrict({
    authority: authority.publicKey, bridge: addresses.bridge, mint, allowed: addresses.allowed(mint), systemProgram: SystemProgram.programId,
  }).instruction()], authority)
  await until('Native gate', 45, () => rpc('getNativeSupply'))
  await deposit(good, authority.publicKey)
  await deposit(early, badRecipient)
  const skipped = n => acrux.getAccountInfo(pda(Buffer.from('skipped_credit'), u64(n)), 'finalized')
  await until('Historical skip', 90, () => skipped(1))
  assert.ok((await rpc('getFinalizedCblock')).consensusSlot * 4 < creditRefundFromSlot, 'Historical skip must precede activation.')
  assert.equal((await rpc('getNativeSupply')).refundedBaseUnits, '0')
  assert.equal(await solana.getAccountInfo(pda(Buffer.from('refunded'), u64(0)), 'finalized'), null)
  await until('Refund activation', 480, async () => (await rpc('getFinalizedCblock')).consensusSlot * 4 >= creditRefundFromSlot)
  await deposit(late, badRecipient)
  await until('New skip', 90, () => skipped(2))
  const config = readBridgeRelayerConfig({
    BRIDGE_PROGRAM_ID: program.toBase58(), SOLANA_RPC_URL: solanaUrl, GATEWAY_RPC_URL: gateway,
    GATEWAY_INTERNAL_URL: internal, BRIDGE_RELAYER_KEYPAIR_FILE: 'in-memory-stand-signer',
  })
  const relayer = createBridgeRelayer({ config, signer: holder, db, isLeader: () => true, log: entry => console.log(JSON.stringify(entry)) })
  const rows = await until('Both finalized keeper refunds', 240, async () => {
    await relayer.runCycle()
    const paid = await db.bridgeRefund.findMany({ where: { program: program.toBase58(), signature: { not: null } }, orderBy: { sequence: 'asc' } })
    return paid.length === 2 && paid
  })
  assert.deepEqual(rows.map(r => r.sequence), [1n, 2n])
  assert.ok(rows[0].cblock < rows[1].cblock)
  const reader = new BridgeReader(program.toBase58(), 0, solanaUrl, gateway, 15000)
  await reader.read()
  const transfers = await readBridgeTransfers(db, reader, { limit: 10, kind: 'deposit' })
  for (const row of rows) {
    const item = transfers.items.find(item => item.sequence === Number(row.sequence))
    assert.equal(item.status, 'refunded')
    assert.equal(item.refundSignature, row.signature)
    assert.equal(item.skipReason, 'recipientOwner')
    const receipt = await solana.getTransaction(row.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
    assert.ok(receipt?.meta && !receipt.meta.err)
    assert.ok(receipt.transaction.message.staticAccountKeys[0].equals(holder.publicKey))
  }
  const supply = await rpc('getNativeSupply')
  const locked = (await token(solana, vault)).amount
  assert.equal(locked, good)
  assert.equal((await token(solana, source)).amount, early + late)
  assert.equal(BigInt(supply.refundedBaseUnits), early + late)
  assert.equal(BigInt(supply.creditedLamports) - BigInt(supply.withdrawnLamports) - BigInt(supply.feeBurnedLamports), locked * scale)
  assert.equal(reader.overview().totals.credited, 1)
  console.log(JSON.stringify({ event: 'native_refund_check_passed', refunds: rows.map(r => r.signature), lockedBaseUnits: String(locked), supply }))
} catch (error) {
  console.error(`The local net's last output:
${tail}`)
  throw error
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGTERM'); await Promise.race([exited, pause(5000)])
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exited, pause(5000)]) }
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'The check-owned net did not stop.')
  }
  try {
    await databaseConnection?.close()
    if (dbCreated) await admin.query(`DROP DATABASE "${database}"`)
  } finally { await admin.end() }
  if (runDir) {
    assert.ok(resolve(runDir).startsWith(resolve(target) + sep), 'Cleanup must stay inside node/target.')
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
