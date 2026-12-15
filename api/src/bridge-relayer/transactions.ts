import type { KeeperTxStore } from '../engines/keeper/journal.js'
import { createHash } from 'node:crypto'
import type { Program } from '@coral-xyz/anchor'
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, SystemProgram, type AccountInfo, type Connection } from '@solana/web3.js'
import { outboxProof, type Entry, type Proof } from './proof.js'

/** The bridge can use confirmed writes, but their original bytes stay resumable until finality. */
export function pendingFinalityStore(store: KeeperTxStore): KeeperTxStore {
  return {
    ...store,
    async update(key, patch, signedSignature) {
      if (patch.state === 'confirmed') return
      await store.update(key, patch, signedSignature)
    },
  }
}

export type VoteBits = { finalize: number[]; notar: number[] }
export const voted = (bits: number[], index: number) => (bits[index >>> 3] & (1 << (index & 7))) !== 0

export const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
export const upgradeAuthority = (bridge: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from('upgrade_authority')], bridge)[0]
type UpgradeEntry = Extract<Entry, { kind: 'upgrade' }>
export const upgradeRecord = (bridge: PublicKey, entry: UpgradeEntry) =>
  PublicKey.findProgramAddressSync([Buffer.from('upgrade'), entry.nonce.toArrayLike(Buffer, 'le', 8)], bridge)[0]

export function matchesUpgradeBuffer(info: AccountInfo<Buffer>, authority: PublicKey, hash: Buffer) {
  const data = info.data
  return info.owner.equals(loader) && !info.executable && data.length >= 37 && data.readUInt32LE(0) === 1
    && data[4] === 1 && authority.toBuffer().equals(data.subarray(5, 37))
    && createHash('sha256').update(data.subarray(37)).digest().equals(hash)
}

export async function findUpgradeBuffer(connection: Connection, authority: PublicKey, digest: Buffer, configured?: PublicKey) {
  if (configured) {
    const account = await connection.getAccountInfo(configured, 'confirmed')
    if (account && matchesUpgradeBuffer(account, authority, digest)) return configured
  }
  const header = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), authority.toBuffer()])
  const candidates = await connection.getProgramAccounts(loader, { commitment: 'confirmed', filters: [
    { memcmp: { offset: 0, bytes: header.toString('base64'), encoding: 'base64' } },
  ] })
  return candidates.find(({ account }) => matchesUpgradeBuffer(account, authority, digest))?.pubkey
}

export function upgradeInstruction(program: Program, payer: PublicKey, cblock: PublicKey, proof: Proof, index: number, buffer: PublicKey, spill: PublicKey) {
  const entry = proof.entries[index]
  if (entry?.kind !== 'upgrade') throw new Error('Expected a certified upgrade leaf.')
  return program.methods.upgrade(entry.program, [...entry.bufferHash], entry.nonce, outboxProof(proof.outbox, index)).accountsStrict({
    payer, cblock, usedNonce: upgradeRecord(program.programId, entry), upgradeAuthority: upgradeAuthority(program.programId),
    targetProgram: entry.program, programData: PublicKey.findProgramAddressSync([entry.program.toBuffer()], loader)[0],
    buffer, bridge: PublicKey.findProgramAddressSync([Buffer.from('bridge')], program.programId)[0], spill,
    rent: SYSVAR_RENT_PUBKEY, clock: SYSVAR_CLOCK_PUBKEY, bpfLoaderUpgradeable: loader, systemProgram: SystemProgram.programId,
  }).instruction()
}

/** Send just enough additional votes of one kind, in independent batches of at most four. */
export function attestationBatches(proof: Proof, bits: VoteBits) {
  const total = proof.stakes.reduce((sum, stake) => sum + BigInt(stake), 0n)
  for (const kind of ['finalize', 'notar'] as const) {
    const percent = kind === 'finalize' ? 60n : 80n
    let stake = proof.stakes.reduce((sum, weight, index) => sum + ((voted(bits[kind], index)) ? BigInt(weight) : 0n), 0n)
    const available = proof.votes.filter((vote, index, all) => vote.kind === kind && !(voted(bits[kind], vote.validator)) && all.findIndex(v => v.kind === kind && v.validator === vote.validator) === index)
    const selected: Proof['votes'] = []
    for (const vote of available) {
      if (stake * 100n >= total * percent) break
      selected.push(vote)
      stake += BigInt(proof.stakes[vote.validator])
    }
    if (stake * 100n < total * percent) continue
    const batches: Proof['votes'][] = []
    for (let index = 0; index < selected.length; index += 4) batches.push(selected.slice(index, index + 4))
    return { kind, batches }
  }
  throw new Error('Gateway proof does not carry enough stake to certify its cblock.')
}
