import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  AddressLookupTableProgram, ComputeBudgetProgram as Budget, Connection, Ed25519Program,
  Keypair, NONCE_ACCOUNT_LENGTH, SystemProgram, TransactionInstruction, TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'

const { values } = parseArgs({ options: {
  solana: { type: 'string', default: 'http://127.0.0.1:4990' },
  acrux: { type: 'string', default: 'http://127.0.0.1:4930' },
  'acrux-faucet': { type: 'string' },
  'acrux-payer': { type: 'string' },
} })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const base = 5_000
const limit = units => Budget.setComputeUnitLimit({ units })
const price = microLamports => Budget.setComputeUnitPrice({ microLamports })
const transfer = (fromPubkey, toPubkey, lamports) => SystemProgram.transfer({ fromPubkey, toPubkey, lamports })

async function poll(description, read) {
  const deadline = Date.now() + 120_000
  do {
    const found = await read()
    if (found) return found
    await sleep(350)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

async function build(ctx, ixs, { payer = ctx.payer, signers = [], hash, tables } = {}) {
  const recentBlockhash = hash ?? (await ctx.rpc.getLatestBlockhash('confirmed')).blockhash
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash, instructions: ixs })
  const tx = new VersionedTransaction(tables ? message.compileToV0Message(tables) : message.compileToLegacyMessage())
  tx.sign([payer, ...signers])
  return tx
}

async function quote(ctx, tx) {
  const { value } = await ctx.rpc.getFeeForMessage(tx.message, 'confirmed')
  assert.ok(Number.isSafeInteger(value), 'No fee quote for a valid message')
  return value
}

async function finalized(ctx, signature) {
  await poll('finalized signature', async () => {
    const { value: [status] } = await ctx.rpc.getSignatureStatuses([signature], { searchTransactionHistory: true })
    if (status?.err) throw new Error(JSON.stringify(status.err))
    return status?.confirmationStatus === 'finalized'
  })
  const record = await poll('finalized transaction', () => ctx.rpc.getTransaction(signature, {
    commitment: 'finalized', maxSupportedTransactionVersion: 0,
  }))
  assert.ok(record.meta, 'Missing finalized transaction metadata')
  assert.equal(record.meta.err, null)
  return record
}

function send(ctx, tx) {
  return ctx.rpc.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0 })
}

async function land(ctx, tx, executionFee) {
  const estimated = await quote(ctx, tx)
  assert.equal(estimated, executionFee + 3 * ctx.inclusion, 'Fee quote')
  const signature = await send(ctx, tx)
  const record = await finalized(ctx, signature)
  const actual = record.meta.fee
  const allowed = ctx.inclusion ? [1, 2, 3].map(n => executionFee + n * ctx.inclusion) : [executionFee]
  assert.ok(allowed.includes(actual), `Actual fee ${actual}, expected one of ${allowed}`)
  return { record, signature, detail: `finalized, quote ${estimated}, paid ${actual}` }
}

async function rejected(ctx, tx, payer, expected) {
  const before = await ctx.rpc.getBalance(payer.publicKey, 'finalized')
  let signature
  try { signature = await send(ctx, tx) }
  catch (error) {
    assert.match(error.message, expected)
    assert.equal(await ctx.rpc.getBalance(payer.publicKey, 'finalized'), before, 'Preflight rejection charged a fee')
    return
  }
  const record = await poll('finalized rejection', () => ctx.rpc.getTransaction(signature, {
    commitment: 'finalized', maxSupportedTransactionVersion: 0,
  }))
  assert.match(JSON.stringify(record.meta?.err), expected)
  assert.equal(record.meta.fee, 0)
  assert.equal(await ctx.rpc.getBalance(payer.publicKey, 'finalized'), before, 'Bank rejection charged a fee')
}

async function network(name, url) {
  const rpc = new Connection(url, 'finalized')
  const local = name === 'Acrux'
  const file = local && values['acrux-payer']
  const payer = file ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')))) : Keypair.generate()
  if (!file) {
    if (local && values['acrux-faucet']) {
      const faucet = values['acrux-faucet']
      const body = { address: payer.publicKey.toBase58() }
      if (faucet.includes('internal')) body.amountLamports = '100000000'
      const response = await fetch(faucet, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`Faucet returned HTTP ${response.status}`)
    } else {
      await rpc.requestAirdrop(payer.publicKey, 100_000_000)
    }
    await poll('finalized funding', async () => (await rpc.getBalance(payer.publicKey)) > 0)
  }
  const ctx = { rpc, payer, reserve: local ? 1_000_000 : 0, inclusion: 0 }
  const plain = await build(ctx, [limit(20_000)])
  const extra = (await quote(ctx, plain)) - base
  assert.ok(extra >= 0 && extra % 3 === 0 && (local || extra === 0), 'Unexpected baseline fee quote')
  ctx.inclusion = extra / 3
  return ctx
}

const cases = [
  ['ComputeBudget only', async ctx => (await land(ctx, await build(ctx, [price(1_000_000)]), base + 3_000)).detail],
  ['2,000,000 CU limit', async ctx => (await land(ctx, await build(ctx, [limit(2_000_000), price(1_000_000)]), base + 1_400_000)).detail],
  ['Duplicate heap frame', async ctx => {
    const heap = Budget.requestHeapFrame({ bytes: 32_768 })
    await rejected(ctx, await build(ctx, [heap, heap]), ctx.payer, /duplicat/i)
    return 'duplicate instruction, paid 0'
  }],
  ['Zero loaded-data limit', async ctx => {
    const ix = new TransactionInstruction({ keys: [], programId: Budget.programId, data: Buffer.from([4, 0, 0, 0, 0]) })
    await rejected(ctx, await build(ctx, [ix]), ctx.payer, /loaded.?accounts.?data.?size|loaded accounts data size/i)
    return 'invalid data limit, paid 0'
  }],
  ['Trailing budget bytes', async ctx => {
    const ix = limit(12_345)
    ix.data = Buffer.concat([ix.data, Buffer.from([0xaa, 0xbb])])
    return (await land(ctx, await build(ctx, [ix, price(1_000_000)]), base + 12_345)).detail
  }],
  ['One lamport short', async ctx => {
    const payer = Keypair.generate()
    // Use a large priority fee so the new payer starts above Solana's rent minimum.
    const fee = base + 1_000_000
    const short = ctx.reserve + fee - 1
    const fund = async amount => land(ctx, await build(ctx, [transfer(ctx.payer.publicKey, payer.publicKey, amount)]), base)
    await fund(short)
    assert.equal(await ctx.rpc.getBalance(payer.publicKey), short)
    const tx = await build(ctx, [limit(1_000_000), price(1_000_000)], { payer })
    await rejected(ctx, tx, payer, /insufficient.?funds.*fee|insufficient lamports.*fee/i)
    await fund(1 + 3 * ctx.inclusion)
    const paid = await land(ctx, tx, fee)
    assert.equal(await ctx.rpc.getBalance(payer.publicKey), short + 1 + 3 * ctx.inclusion - paid.record.meta.fee)
    return `fee rejection 0, retry ${paid.detail}`
  }],
  ['Ed25519 signatures', async ctx => {
    const ix = Ed25519Program.createInstructionWithPrivateKey({ privateKey: ctx.payer.secretKey, message: Buffer.from('acrux conformance') })
    return (await land(ctx, await build(ctx, [ix]), 2 * base)).detail
  }],
  ['v0 lookup-table transfer', async ctx => {
    const payer = ctx.payer.publicKey
    const recipient = Keypair.generate().publicKey
    const recentSlot = await ctx.rpc.getSlot('finalized')
    const [create, address] = AddressLookupTableProgram.createLookupTable({ payer, authority: payer, recentSlot })
    await land(ctx, await build(ctx, [create]), base)
    const extend = AddressLookupTableProgram.extendLookupTable({ payer, authority: payer, lookupTable: address, addresses: [recipient] })
    const extended = await land(ctx, await build(ctx, [extend]), base)
    await poll('lookup-table warmup', async () => (await ctx.rpc.getSlot('finalized')) > extended.record.slot)
    const table = (await ctx.rpc.getAddressLookupTable(address, { commitment: 'finalized' })).value
    assert.ok(table?.state.addresses.some(key => key.equals(recipient)), 'RPC did not return the extended table')
    const amount = Math.max(1_000_000, await ctx.rpc.getMinimumBalanceForRentExemption(0))
    const tx = await build(ctx, [transfer(payer, recipient, amount)], { tables: [table] })
    assert.equal(tx.message.addressTableLookups.length, 1)
    assert.deepEqual(Array.from(tx.message.addressTableLookups[0].writableIndexes), [0])
    const paid = await land(ctx, tx, base)
    assert.equal(await ctx.rpc.getBalance(recipient), amount)
    assert.ok(paid.record.meta.loadedAddresses?.writable.some(key => key.equals(recipient)), 'Finalized metadata omitted loaded recipient')
    return paid.detail
  }],
  ['Durable nonce transfer', async ctx => {
    const payer = ctx.payer.publicKey
    const nonce = Keypair.generate()
    const recipient = Keypair.generate().publicKey
    const rent = await ctx.rpc.getMinimumBalanceForRentExemption(NONCE_ACCOUNT_LENGTH)
    const setup = [
      SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: nonce.publicKey, lamports: rent, space: NONCE_ACCOUNT_LENGTH, programId: SystemProgram.programId }),
      SystemProgram.nonceInitialize({ noncePubkey: nonce.publicKey, authorizedPubkey: payer }),
    ]
    await land(ctx, await build(ctx, setup, { signers: [nonce] }), 2 * base)
    const readNonce = async () => (await ctx.rpc.getNonce(nonce.publicKey, 'finalized'))?.nonce
    const old = await readNonce()
    assert.ok(old, 'Missing initialized nonce')
    assert.equal((await ctx.rpc.isBlockhashValid(old, { commitment: 'confirmed' })).value, false)
    const advance = SystemProgram.nonceAdvance({ noncePubkey: nonce.publicKey, authorizedPubkey: payer })
    const amount = Math.max(1_000_000, await ctx.rpc.getMinimumBalanceForRentExemption(0))
    const tx = await build(ctx, [advance, transfer(payer, recipient, amount)], { hash: old })
    const signedAt = await ctx.rpc.getSlot('confirmed')
    await poll('a later bank', async () => (await ctx.rpc.getSlot('confirmed')) > signedAt)
    const paid = await land(ctx, tx, base)
    const next = await readNonce()
    assert.ok(next && next !== old, 'Nonce did not advance')
    const stale = await ctx.rpc.simulateTransaction(tx, { sigVerify: true, replaceRecentBlockhash: false, commitment: 'confirmed' })
    assert.match(JSON.stringify(stale.value.err), /BlockhashNotFound|AlreadyProcessed/i)
    // sendTransaction can answer an exact duplicate with the original signature.
    // It must never produce a second landing or move any funds again.
    let duplicate
    try { duplicate = await send(ctx, tx) }
    catch (error) { assert.match(error.message, /blockhash not found|already (?:been )?processed|BlockhashNotFound/i) }
    if (duplicate) {
      assert.equal(duplicate, paid.signature)
      assert.equal((await finalized(ctx, duplicate)).slot, paid.record.slot)
    }
    assert.equal(await readNonce(), next)
    assert.equal(await ctx.rpc.getBalance(recipient), amount)
    return `${paid.detail}, stale replay rejected`
  }],
]

const names = ['Solana', 'Acrux']
const networks = await Promise.allSettled(names.map(name => network(name, values[name.toLowerCase()])))
const rows = []
let failures = 0
for (const [label, check] of cases) {
  const row = { Case: label }
  await Promise.all(names.map(async (name, i) => {
    try {
      if (networks[i].status === 'rejected') throw networks[i].reason
      row[name] = await check(networks[i].value)
    } catch (error) {
      failures++
      row[name] = `FAIL: ${error.message.split('\n')[0]}`
    }
  }))
  rows.push(row)
}
console.table(rows, ['Case', ...names])
process.exitCode = failures ? 1 : 0
