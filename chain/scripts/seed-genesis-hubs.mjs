// Registers Acrux Net's genesis hubs (FRA, NYC, TYO) on the local registry and joins each hub's
// four validators, the same identities the node derives (sha256 of "acrux-local-identity-<seed>-<i>").
// Run after localnet.ps1 has initialized the registry. Idempotent: existing hubs and members are kept.
import { createHash } from 'node:crypto'
import { Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js'
import { devKeypair } from './dev-keys.mjs'
import { eventAuthority, feeVaultAddress, hubAddress, membershipAddress, programId, registryAddress, registryProgram } from './registry.mjs'

const NODE_SEED = 20261116
const HUBS = [
  { code: 'FRA', latitude: 50.1109, longitude: 8.6821, nodes: [0, 1, 2, 3] },
  { code: 'NYC', latitude: 40.7128, longitude: -74.006, nodes: [4, 5, 6, 7] },
  { code: 'TYO', latitude: 35.6762, longitude: 139.6503, nodes: [8, 9, 10, 11] },
]

/** WGS84 geodetic to ECEF, whole metres, at sea level. */
function ecef(latitude, longitude) {
  const a = 6_378_137, e2 = 6.69437999014e-3
  const phi = latitude * Math.PI / 180, lambda = longitude * Math.PI / 180
  const n = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2)
  return { x: Math.round(n * Math.cos(phi) * Math.cos(lambda)), y: Math.round(n * Math.cos(phi) * Math.sin(lambda)), z: Math.round(n * (1 - e2) * Math.sin(phi)) }
}
const identity = (i) => Keypair.fromSeed(createHash('sha256').update(`acrux-local-identity-${NODE_SEED}-${i}`).digest())

const authority = devKeypair('local-authority')
const program = registryProgram()
const connection = program.provider.connection
const event = { eventAuthority, program: programId }

for (const hub of HUBS) {
  if (!(await program.account.hub.fetchNullable(hubAddress(hub.code)))) {
    await program.methods.registerHub(hub.code, ecef(hub.latitude, hub.longitude)).accountsStrict({
      registrant: authority.publicKey, registry: registryAddress, hub: hubAddress(hub.code), feeVault: feeVaultAddress,
      systemProgram: SystemProgram.programId, ...event,
    }).rpc()
    console.log(`registered ${hub.code}`)
  }
  for (const i of hub.nodes) {
    const member = identity(i)
    if (await program.account.membership.fetchNullable(membershipAddress(member.publicKey))) continue
    // The identity signs; the local authority pays the membership's rent and the fee.
    if ((await connection.getBalance(member.publicKey)) < 0.01 * LAMPORTS_PER_SOL) {
      await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: member.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [authority])
    }
    await program.methods.joinHub().accountsStrict({
      payer: authority.publicKey, identity: member.publicKey, registry: registryAddress, hub: hubAddress(hub.code),
      membership: membershipAddress(member.publicKey), systemProgram: SystemProgram.programId, ...event,
    }).signers([member]).rpc()
    console.log(`  ${hub.code} member ${member.publicKey.toBase58()}`)
  }
}
