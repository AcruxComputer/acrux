// Runs against a local Acrux node started with this project's development genesis.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token'
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js'
import { devKeypair } from './dev-keys.mjs'

const endpoint = new URL(process.argv[2] ?? 'http://127.0.0.1:4930')
assert.equal(endpoint.hostname, '127.0.0.1')
const tokenProgram = TOKEN_PROGRAM_ID.toBase58()
const payer = devKeypair('faucet').publicKey
const mint = devKeypair('mint-a').publicKey
const holding = getAssociatedTokenAddressSync(mint, payer).toBase58()
const genesis = JSON.parse(readFileSync(new URL('../genesis/acrux-net.json', import.meta.url)))

async function rpc(method, params) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, 200)
  const reply = await response.json()
  if (reply.error) throw new Error(reply.error.message)
  return reply.result
}

test('a wallet holding and its mint have distinct RPC types', async () => {
  const balance = await rpc('getTokenAccountBalance', [holding])
  const supply = await rpc('getTokenSupply', [mint.toBase58()])
  assert.equal(balance.value.decimals, supply.value.decimals)
  await assert.rejects(rpc('getTokenSupply', [holding]), /not a mint/i)
  await assert.rejects(rpc('getTokenSupply', [genesis.registry.address]), /not a mint/i)
  await assert.rejects(rpc('getTokenAccountBalance', [genesis.registry.address]), /not a token account/i)
})

test('program scans combine size and memory filters before slicing account data', async () => {
  const filter = { dataSize: 165 }
  const memcmp = { offset: 0, bytes: mint.toBase58() }
  const owner = { offset: 32, bytes: payer.toBuffer().toString('base64'), encoding: 'base64' }
  const config = { filters: [filter, { memcmp }, { memcmp: owner }], dataSlice: { offset: 64, length: 8 } }
  const accounts = await rpc('getProgramAccounts', [tokenProgram, config])
  assert.deepEqual(accounts.map(row => row.pubkey), [holding])
  assert.equal(Buffer.from(accounts[0].account.data[0], 'base64').length, 8)
  await assert.rejects(rpc('getProgramAccounts', [tokenProgram, { filters: [{ unsupported: true }] }]), /filter/i)
})

test('address history waits for the requested minimum context', async () => {
  const slot = await rpc('getSlot', [{ commitment: 'finalized' }])
  await assert.rejects(rpc('getSignaturesForAddress', [payer.toBase58(), {
    commitment: 'finalized', minContextSlot: slot + 1_000_000,
  }]), /minimum context slot/i)
})

test('vote accounts respect the requested minimum context', async () => {
  const slot = await rpc('getSlot', [{ commitment: 'finalized' }])
  await assert.rejects(rpc('getVoteAccounts', [{ commitment: 'finalized', minContextSlot: slot + 1_000_000 }]), /minimum context slot/i)
})

test('a confirmed receipt and address history wait for the payment to become final', async () => {
  const recipient = Keypair.generate().publicKey
  const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const tx = new Transaction({ feePayer: payer, recentBlockhash: latest.value.blockhash }).add(
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: recipient, lamports: 2_000_000 }),
  )
  tx.sign(devKeypair('faucet'))
  const signature = await rpc('sendTransaction', [tx.serialize().toString('base64'), { encoding: 'base64' }])
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const receipt = await rpc('getTransaction', [signature, { commitment: 'confirmed' }])
    const history = await rpc('getSignaturesForAddress', [recipient.toBase58(), { commitment: 'confirmed', limit: 1 }])
    const status = (await rpc('getSignatureStatuses', [[signature]])).value[0]
    if (receipt || history.length) assert.equal(status?.confirmationStatus, 'finalized')
    if (history.length) {
      assert.equal(history[0].signature, signature)
      assert.equal(history[0].confirmationStatus, 'finalized')
    }
    if (receipt && history.length) {
      assert.equal(receipt.meta.err, null)
      assert.equal(receipt.slot, history[0].slot)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.fail('The payment did not reach finalized history before the deadline')
})
