import assert from 'node:assert/strict'
import { BorshAccountsCoder } from '@coral-xyz/anchor'
import { ACRUX_BRIDGE_IDL } from '@acrux/contract'
import { Keypair } from '@solana/web3.js'
import BN from 'bn.js'
import { BridgeReader } from '../dist/bridge.js'

const coder = new BorshAccountsCoder(ACRUX_BRIDGE_IDL)
const program = ACRUX_BRIDGE_IDL.address, owner = Keypair.generate().publicKey
const count = 205
const record = async (name, fields) => ({ data: await coder.encode(name, fields), owner: program })
const bridge = await record('Bridge', { deposits: new BN(0), bump: 1, authority: owner, epoch_slots: new BN(1536), first_epoch: new BN(0), seeded: true, chain_id: Array(32).fill(1) })
const outbound = await record('Outbound', { withdrawals: new BN(count), bump: 1 })
const withdrawals = await Promise.all(Array.from({length: count}, (_, sequence) => record('Withdrawal', {
  sequence: new BN(sequence), owner, recipient: owner, solana_mint: owner, amount: new BN(100), slot: new BN(4), bump: 1,
})))
const bitmap = Buffer.alloc(1024, 255)
const released = { owner: program, data: Buffer.concat([coder.accountDiscriminator('Released'), Buffer.alloc(8), bitmap]) }
const solana = 'http://127.0.0.1:24601', acrux = 'http://127.0.0.1:24602'
const reader = new BridgeReader(program, 0, solana, acrux, 60000)
let batches = [], releaseReads = 0, proofReads = 0, missing = true
const sequenceKeys = new Map()
const num = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes }
for (let i=0; i<count; i++) sequenceKeys.set(reader.pda(Buffer.from('withdrawal'), num(i)).toBase58(), i)
const bucketKey = reader.pda(Buffer.from('released'), num(0)).toBase58()
reader.accounts = async (url, keys) => {
  if (!keys.length) return []
  const first = keys[0].toBase58()
  if (sequenceKeys.has(first)) {
    assert.ok(keys.length <= 100, 'Build no more than one RPC page of addresses at a time')
    batches.push(sequenceKeys.get(first))
    return keys.map(key => { const index = sequenceKeys.get(key.toBase58()); return missing && index === 101 ? null : withdrawals[index] })
  }
  if (first === bucketKey) { releaseReads += keys.length; return keys.map(() => released) }
  if (url === solana) return [bridge]
  if (first === reader.pda(Buffer.from('outbound')).toBase58()) return [outbound]
  return [null]
}
reader.programAccounts = async () => []
reader.rpc = async (_, method) => { if (method === 'getCblockProof') proofReads++; return null }
await assert.rejects(reader.read(), /unavailable/i)
assert.equal(reader.overview().status, 'waiting')
assert.equal(reader.transfers({limit:20}).items.length,0)
assert.deepEqual(batches,[0,100])
missing = false
await reader.read()
assert.deepEqual(batches,[0,100,101,201])
assert.equal(reader.overview().totals.released,count)
assert.equal(releaseReads, 1, 'Read each release bitmap only once')
assert.equal(proofReads, 0, 'Already released withdrawals need no proof lookups')
let derived = 0
const derive = reader.pda.bind(reader)
reader.pda = (...seeds) => { derived++; return derive(...seeds) }
assert.equal(reader.transfers({limit:20}).items[0].sequence,204)
assert.ok(derived <= 40, 'Derive addresses only for the returned page')
console.log('PASS paged bridge history, gap recovery, complete publication and shared release bitmap')
