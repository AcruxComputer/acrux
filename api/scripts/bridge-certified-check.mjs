// /v1/bridge's latestCertified once the relayer has closed the cblock account it certified:
// faked Solana and gateway RPC, the keeper journal in the local Postgres.
// Run after migrations and npm.cmd run build: node scripts/bridge-certified-check.mjs
// It sends no transaction and removes only the journal rows under its own program key.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { ACRUX_BRIDGE_IDL, toBase58 } from '@acrux/contract'
import { BorshAccountsCoder, BorshInstructionCoder } from '@coral-xyz/anchor'
import BN from 'bn.js'
import { createHash } from 'node:crypto'
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import { BridgeReader } from '../dist/bridge.js'
import { connectDatabase } from '../dist/db.js'

process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)))
const databaseUrl = new URL(process.env.DATABASE_URL)
assert.ok(['127.0.0.1', 'localhost'].includes(databaseUrl.hostname) && databaseUrl.port === '4921', 'This check requires the local Postgres on port 4921.')
const database = connectDatabase(databaseUrl.toString()), db = database.db

const program = Keypair.generate().publicKey, payer = Keypair.generate()
const programName = program.toBase58()
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program)[0]
const accounts = new BorshAccountsCoder(ACRUX_BRIDGE_IDL), instructions = new BorshInstructionCoder(ACRUX_BRIDGE_IDL)
const epochSlots = 432_000
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }

// A cblock as the relayer posts it: hash = sha256(preimage ‖ outbox root), slot first in the preimage.
function cblock(slot) {
  const preimage = Buffer.concat([u64(slot), Buffer.alloc(40, slot % 251)]), outboxRoot = Buffer.alloc(32, (slot + 7) % 251)
  const hash = createHash('sha256').update(preimage).update(outboxRoot).digest()
  return { slot, preimage, outboxRoot, hash, address: pda(Buffer.from('cblock'), hash) }
}
function postRow(c, state = 'confirmed') {
  const instruction = new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: pda(Buffer.from('bridge')), isSigner: false, isWritable: false },
      { pubkey: c.address, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: instructions.encode('post_cblock', { hash: [...c.hash], outbox_root: [...c.outboxRoot], preimage: c.preimage }),
  })
  const blockhash = Keypair.generate().publicKey.toBase58()
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [instruction] }).compileToV0Message())
  tx.sign([payer])
  return { key: `bridge:${programName}:post:${c.hash.toString('hex')}`, state, signature: toBase58(tx.signatures[0]), signedBase64: Buffer.from(tx.serialize()).toString('base64'), blockhash, lastValidBlockHeight: 100_000n, contextSlot: 10n }
}

// Solana holds the bridge account and whatever Cblock accounts `live` names; the gateway holds nothing.
let live = []
const bridgeData = await accounts.encode('Bridge', { deposits: new BN(0), bump: 255, authority: payer.publicKey, epoch_slots: new BN(epochSlots), first_epoch: new BN(0), seeded: true, chain_id: Array(32).fill(1) })
const cblockAccount = async c => ({ pubkey: c.address.toBase58(), account: { data: [(await accounts.encode('Cblock', { slot: new BN(c.slot), epoch: new BN(Math.floor(c.slot * 4 / epochSlots)), hash: [...c.hash], outbox_root: [...c.outboxRoot], notar: Array(32).fill(0), finalize: Array(32).fill(0), certified: true, payer: payer.publicKey })).toString('base64'), 'base64'] } })
const bridgeAddress = pda(Buffer.from('bridge')).toBase58()
function rpc(port, answer) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', d => body += d).on('end', async () => {
      const { id, method, params } = JSON.parse(body)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: await answer(method, params) }))
    })
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}
const solana = await rpc(5041, async (method, params) => {
  if (method === 'getMultipleAccounts') return { value: params[0].map(key => key === bridgeAddress ? { data: [bridgeData.toString('base64'), 'base64'], owner: programName } : null) }
  if (method === 'getProgramAccounts') {
    const name = Buffer.from(params[1].filters[0].memcmp.bytes, 'base64')
    return name.equals(accounts.accountDiscriminator('Cblock')) ? Promise.all(live.map(cblockAccount)) : []
  }
  throw new Error(`solana ${method}`)
})
const gateway = await rpc(5042, async method => method === 'getNativeSupply' ? null : method === 'getMultipleAccounts' ? { value: [null] } : null)

const older = cblock(1_673_901), newest = cblock(1_674_013), newer = cblock(1_674_120)
try {
  await db.keeperTransaction.createMany({ data: [postRow(older), postRow(newest), postRow(newer, 'signed')] })
  const reader = new BridgeReader(programName, null, 'http://127.0.0.1:5041', 'http://127.0.0.1:5042', 60_000)
  const expect = c => ({ consensusSlot: c.slot, epoch: Math.floor(c.slot * 4 / epochSlots), hash: c.hash.toString('hex'), outboxRoot: c.outboxRoot.toString('hex'), account: c.address.toBase58() })

  // The relayer certified `newest` and closed its account: nothing is left on Solana.
  await reader.read()
  assert.equal(reader.overview().lightClient.latestCertified, null)
  assert.deepEqual(await reader.latestCertified(db, newest.slot), expect(newest), 'closed cblock: read back from the journal')
  // No relayer state yet, or a slot no confirmed post carries: the live view as it is.
  assert.equal(await reader.latestCertified(db, null), null)
  assert.equal(await reader.latestCertified(db, newer.slot), null, 'a post still only signed is not read')

  await db.keeperTransaction.update({ where: { key: postRow(newer).key }, data: { state: 'confirmed' } })
  assert.deepEqual(await reader.latestCertified(db, newer.slot), expect(newer), 'Late journal confirmation is visible at the same slot')

  // While the account is open, the live account wins; an older live one gives way to the journal.
  live = [newest]
  await reader.read()
  assert.deepEqual(await reader.latestCertified(db, newest.slot), expect(newest))
  live = [older]
  await reader.read()
  assert.deepEqual(await reader.latestCertified(db, newest.slot), expect(newest))
  console.log('bridge-certified-check: pass')
} finally {
  await db.keeperTransaction.deleteMany({ where: { key: { startsWith: `bridge:${programName}:` } } })
  solana.close(); gateway.close()
  await database.close()
}
