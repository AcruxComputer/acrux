import assert from 'node:assert/strict'
import { Keypair } from '@solana/web3.js'
import { RegistryIndexer, readVoteStake } from '../dist/registry.js'

const identity = Keypair.generate().publicKey.toBase58()
const other = Keypair.generate().publicKey.toBase58()
const unknown = Keypair.generate().publicKey.toBase58()
const endpoint = 'http://127.0.0.1:24620'
let body = JSON.stringify({ result: {
  current: [{ nodePubkey: identity, activatedStake: 40 }],
  delinquent: [{ nodePubkey: identity, activatedStake: 9 }, { nodePubkey: other, activatedStake: '9007199254740993' }],
} }).replace('"9007199254740993"', '9007199254740993')
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  assert.equal(url, endpoint)
  assert.equal(JSON.parse(init.body).method, 'getVoteAccounts')
  return new Response(body)
}
try {
  const stake = await readVoteStake(endpoint)
  assert.equal(stake.of(unknown), 0n, 'An identity without an activated vote account has no stake')
  assert.equal(stake.of(identity), 49n)
  assert.equal(stake.of(other), 9007199254740993n)
  assert.equal(stake.total, 9007199254741042n)
  body = JSON.stringify({ error: { code: -32005, message: 'Node is behind.' } })
  await assert.rejects(readVoteStake(endpoint))
  assert.equal(stake.of(identity), 49n)
  body = JSON.stringify({ result: { current: [], delinquent: [] } })
  assert.equal((await readVoteStake(endpoint)).total, 0n)

  const indexer = new RegistryIndexer(null, 'solana', endpoint, unknown, 10, 'localnet')
  let polls = 0, release
  indexer.refresh = async () => { polls++; await new Promise(resolve => { release = resolve }) }
  indexer.start()
  const stopped = indexer.stop()
  release()
  await stopped
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(polls, 1, 'An in-flight refresh must not reschedule after shutdown')
  console.log('PASS measured validator stake, repeated identities, exact integers, RPC recovery and shutdown')
} finally { globalThis.fetch = realFetch }
