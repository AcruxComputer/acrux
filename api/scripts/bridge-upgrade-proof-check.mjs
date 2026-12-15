import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import anchor from '@coral-xyz/anchor'
import { ACRUX_BRIDGE_IDL } from '@acrux/contract'
import { Connection, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js'
import { decodeCblock, decodeEntry, outboxProof } from '../dist/bridge-relayer/proof.js'
import { attestationBatches, findUpgradeBuffer, loader, matchesUpgradeBuffer, upgradeAuthority, upgradeInstruction, upgradeRecord } from '../dist/bridge-relayer/transactions.js'

const sha = data => createHash('sha256').update(data).digest()
const key = tag => new PublicKey(sha(tag))
const program = new anchor.Program(ACRUX_BRIDGE_IDL, { connection: new Connection('http://127.0.0.1:4990') })
const target = key('target'), bytes = Buffer.from('local ELF payload'), digest = sha(bytes)
const nonce = Buffer.from('1032547698badcfe', 'hex')
const leaf = Buffer.concat([Buffer.from([4, 0, 0, 0]), target.toBuffer(), digest, nonce])
const entry = decodeEntry(leaf)
assert.equal(entry.kind, 'upgrade')
assert.ok(entry.program.equals(target))
assert.deepEqual(entry.bufferHash, digest)
assert.equal(entry.nonce.toString(), nonce.readBigUInt64LE().toString())
assert.throws(() => decodeEntry(leaf.subarray(0, 75)))
const authority = upgradeAuthority(program.programId)
const header = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), authority.toBuffer()])
const info = { owner: loader, executable: false, data: Buffer.concat([header, bytes]) }
assert.equal(matchesUpgradeBuffer(info, authority, digest), true)
assert.equal(matchesUpgradeBuffer(info, authority, sha(info.data)), false)
assert.equal(matchesUpgradeBuffer(info, key('other authority'), digest), false)
assert.equal(matchesUpgradeBuffer({ ...info, owner: SystemProgram.programId }, authority, digest), false)
assert.equal(matchesUpgradeBuffer({ ...info, data: header.subarray(0, 36) }, authority, digest), false)
const wrongState = Buffer.from(info.data); wrongState[0] = 3
assert.equal(matchesUpgradeBuffer({ ...info, data: wrongState }, authority, digest), false)

const outbox = [Buffer.alloc(12), leaf], payer = key('payer'), cblock = key('cblock'), buffer = key('buffer'), spill = key('spill')
const ix = await upgradeInstruction(program, payer, cblock, { entries: [null, entry], outbox }, 1, buffer, spill)
assert.ok(ix.programId.equals(program.programId))
const data = program.coder.instruction.decode(ix.data)
assert.equal(data.name, 'upgrade')
assert.ok(data.data.program.equals(target))
assert.deepEqual(Buffer.from(data.data.bufferHash), digest)
assert.ok(data.data.nonce.eq(entry.nonce))
assert.deepEqual(data.data.proof, outboxProof(outbox, 1))
const rpc = {
  getAccountInfo: async () => info,
  getProgramAccounts: async (programId, options) => {
    assert.ok(programId.equals(loader))
    assert.deepEqual(options.filters, [{ memcmp: { offset: 0, bytes: header.toString('base64'), encoding: 'base64' } }])
    return [{ pubkey: key('wrong'), account: { ...info, data: header } }, { pubkey: buffer, account: info }]
  },
}
assert.ok((await findUpgradeBuffer(rpc, authority, digest)).equals(buffer))
assert.ok((await findUpgradeBuffer({ getAccountInfo: rpc.getAccountInfo }, authority, digest, buffer)).equals(buffer))
assert.equal(await findUpgradeBuffer(rpc, authority, sha('absent')), undefined)
const old = Buffer.alloc(129)
sha('account:Cblock').copy(old, 0, 0, 8)
old.writeUInt32LE(0x80000001, 88); old[92] = 2; old[96] = 1; payer.toBuffer().copy(old, 97)
const decoded = decodeCblock(new anchor.BorshAccountsCoder(ACRUX_BRIDGE_IDL), old)
assert.ok(decoded.legacy && decoded.certified && decoded.payer.equals(payer))
assert.deepEqual(decoded.notar, [1, 0, 0, 128, ...Array(28).fill(0)])
assert.deepEqual(decoded.finalize, [2, ...Array(31).fill(0)])
const expected = [payer, cblock, upgradeRecord(program.programId, entry), authority, target,
  PublicKey.findProgramAddressSync([target.toBuffer()], loader)[0], buffer,
  PublicKey.findProgramAddressSync([Buffer.from('bridge')], program.programId)[0], spill,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, loader, SystemProgram.programId]
assert.deepEqual(ix.keys.map(k => k.pubkey.toBase58()), expected.map(k => k.toBase58()))
assert.deepEqual(ix.keys.map((k, i) => k.isSigner ? i : -1).filter(i => i >= 0), [0])
assert.deepEqual(ix.keys.map((k, i) => k.isWritable ? i : -1).filter(i => i >= 0), [0, 2, 4, 5, 6, 8])
const bits = Array(32).fill(0); bits[4] = 128
const stakes = Array(40).fill('1'); stakes[39] = '40'
const votes = Array.from({ length: 40 }, (_, validator) => ({ validator, kind: 'finalize' }))
assert.deepEqual(attestationBatches({ stakes, votes }, { notar: Array(32).fill(0), finalize: bits }).batches.flat().map(v => v.validator), [0, 1, 2, 3, 4, 5, 6, 7])
console.log('PASS upgrade wire encoding, buffer verification, loader accounts and wide vote planning')
