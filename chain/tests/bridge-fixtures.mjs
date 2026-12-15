import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Keypair, PublicKey } from '@solana/web3.js'
import { chainDir, devKeypair } from '../scripts/dev-keys.mjs'

const hash = text => createHash('sha256').update(text).digest()
const u64 = value => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out }
export const bridgeId = new PublicKey(JSON.parse(readFileSync(join(chainDir, 'target/idl/acrux_bridge.json'))).address)
export const hubId = new PublicKey(JSON.parse(readFileSync(join(chainDir, 'target/idl/hub_registry.json'))).address)
export const loaderId = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
export const wideEpoch = 20
export const wideKeys = Array.from({ length: 40 }, (_, i) => Keypair.fromSeed(hash(`bridge-test-validator-${i}`)))
export const bufferAddress = Keypair.fromSeed(hash('bridge-test-upgrade-buffer')).publicKey
export const legacyHash = hash('bridge-test-legacy-cblock')

export function upgradeBytes() {
  const elf = readFileSync(join(chainDir, 'target/deploy/hub_registry.so'))
  const message = Buffer.from('Instruction: SweepFees')
  const offset = elf.indexOf(message)
  if (offset < 0) throw new Error('Local Hub Registry ELF is missing its SweepFees log.')
  Buffer.from('Instruction: SweepTest').copy(elf, offset)
  return elf
}

export function bridgeFixtures() {
  const payer = devKeypair('local-authority').publicKey
  const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, bridgeId)[0]
  const count = Buffer.alloc(4); count.writeUInt32LE(wideKeys.length)
  const set = Buffer.concat([hash('account:ValidatorSet').subarray(0, 8), u64(wideEpoch), u64(wideKeys.length), count,
    ...wideKeys.flatMap(key => [key.publicKey.toBuffer(), u64(1)]), payer.toBuffer()])
  const buffer = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), pda(Buffer.from('upgrade_authority')).toBuffer(), upgradeBytes()])
  const legacy = Buffer.concat([hash('account:Cblock').subarray(0, 8), u64(9), u64(0), legacyHash, hash('legacy-root'),
    Buffer.from([0x80, 0, 0, 1, 5, 0, 0, 2, 1]), payer.toBuffer()])
  // The local genesis fixture funds these accounts above their rent-exempt balances.
  return [[pda(Buffer.from('set'), u64(wideEpoch)), bridgeId, set], [bufferAddress, loaderId, buffer],
    [pda(Buffer.from('cblock'), legacyHash), bridgeId, legacy]].map(([address, owner, data]) => ({
      address: address.toBase58(), owner: owner.toBase58(), executable: false, lamports: 5_000_000_000, data: data.toString('base64'),
    }))
}
