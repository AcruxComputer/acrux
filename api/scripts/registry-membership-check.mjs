import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mock } from 'node:test'
import { Keypair, PublicKey } from '@solana/web3.js'
import { BorshAccountsCoder } from '@coral-xyz/anchor'
import BN from 'bn.js'
import { connectDatabase } from '../dist/db.js'

const databaseUrl = new URL(process.env.DATABASE_URL)
assert.equal(databaseUrl.hostname, '127.0.0.1')
assert.equal(databaseUrl.pathname, '/acrux_registry_check')
const database = connectDatabase(databaseUrl.href)
const schedule = mock.module('../dist/schedule.js', { namedExports: {
  hubStakes: async hubs => hubs.map(hub => ({
    ...hub, stake: hub.members.reduce((sum, member) => sum + member.stake, 0),
    members: hub.members.map(member => ({ ...member, proposerStake: member.stake, capped: false })),
  })),
} })
const { RegistryIndexer } = await import('../dist/registry.js')
const idl = JSON.parse(await readFile(new URL('../../chain/target/idl/hub_registry.json', import.meta.url), 'utf8'))
const accounts = new BorshAccountsCoder(idl)
const key = () => Keypair.generate().publicKey
const identity = key(), oldHub = key(), newHub = key(), member = key()
const u = value => new BN(value)
let epoch = 8, oldGeneration = 1
let pending = { Move: {} }
const rpc = 'http://127.0.0.1:24620'
const account = async (name, address, data) => ({
  pubkey: address.toBase58(), account: { data: [(await accounts.encode(name, data)).toString('base64'), 'base64'] },
})
const hub = (name, address, id) => account('Hub', address, {
  id: u(id), code: [...Buffer.from(name.padEnd(8, '\0'))], location: { x: 6378137, y: 0, z: 0 }, registrant: identity,
  deposit_lamports: u(0), members: 0, joining: 0, leaving: 0, counted_epoch: u(8), created_epoch: u(1), last_active_epoch: u(1), bump: 1,
})
const previousFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  assert.equal(url, rpc)
  const { method, params } = JSON.parse(init.body)
  let result
  if (method === 'getEpochInfo') result = { epoch, absoluteSlot: epoch * 100 }
  else if (method === 'getSignaturesForAddress') {
    assert.equal(params[1].minContextSlot, epoch * 100)
    result = [{ signature: String(epoch), slot: epoch * 100 + 1 }]
  } else if (method === 'getVoteAccounts') result = { current: [{ nodePubkey: identity.toBase58(), activatedStake: 12000 }], delinquent: [] }
  else if (method === 'getProgramAccounts') {
    assert.equal(params[1].minContextSlot, epoch * 100 + 1)
    result = await Promise.all([hub('OLD', oldHub, oldGeneration), hub('NEW', newHub, 2), account('Membership', member, {
      identity, hub: oldHub, hub_id: u(1), joined_epoch: u(3), effective_epoch: u(4), pending,
      pending_hub: pending.Move ? newHub : PublicKey.default, pending_hub_id: u(2), pending_epoch: u(9), cooldown_until_epoch: u(11), bump: 1,
    })])
  } else assert.fail(method)
  return Response.json({ result })
}
try {
  const index = new RegistryIndexer(database.db, 'solana', rpc, idl.address, 1000, 'localnet')
  const read = () => database.db.member.findFirst({ where: { identity: identity.toBase58(), chain: 'solana' } })
  await index.refresh()
  const before = await read()
  assert.equal(before.hubCode, 'OLD')
  assert.equal(before.pendingHubCode, 'NEW')
  epoch++
  await index.refresh()
  const after = await read()
  assert.equal(after.hubCode, 'NEW')
  assert.equal(after.proposerStakeLamports.toFixed(0), '12000', 'The destination counts the moving member at its effective epoch')
  assert.equal(after.pendingHubCode, null)
  assert.equal(after.joinedEpoch, 8n)
  assert.equal(after.effectiveEpoch, 9n)
  assert.ok(index.effectiveHubMembers().get('NEW').has(identity.toBase58()))
  epoch++
  pending = { Leave: {} }
  await index.refresh()
  assert.equal(await read(), null)
  pending = { None: {} }
  oldGeneration++
  epoch++
  await index.refresh()
  assert.equal(await read(), null, 'Re-registering a code cannot adopt an old membership at the same address')
  console.log('PASS PostgreSQL registry projections before/after effective moves and leaves')
} finally {
  globalThis.fetch = previousFetch
  schedule.restore()
  await database.close()
}
