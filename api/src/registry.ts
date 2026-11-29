// Registry and activated vote stake from each chain. Solana refreshes on a registry signature
// or epoch change. Acrux also refreshes when the confirmed slot changes. The node computes
// proposer caps and the database publishes all hub and member rows in one transaction.
import { parseExact } from './engines/rpc/json.js'
import { Address, Count, U64, type Hub, type Member, type RegistryConfig } from '@acrux/contract'
import { z } from 'zod'
import { fromBase64, toBase58 } from './engines/core/encoding.js'
import type { PrismaClient } from '@prisma/client'
import { hubStakes } from './schedule.js'

const discriminators = {
  registry: [47, 174, 110, 246, 184, 182, 252, 218],
  hub: [143, 189, 4, 120, 169, 234, 14, 125],
  membership: [231, 141, 180, 98, 109, 168, 175, 166],
}

class Reader {
  private at = 8
  constructor(private bytes: Uint8Array) {}
  key() { const v = toBase58(this.bytes.subarray(this.at, this.at + 32)); this.at += 32; return v }
  u8() { return this.bytes[this.at++]! }
  u16() { const v = this.view().getUint16(this.at, true); this.at += 2; return v }
  u32() { const v = this.view().getUint32(this.at, true); this.at += 4; return v }
  i32() { const v = this.view().getInt32(this.at, true); this.at += 4; return v }
  u64() { const v = this.view().getBigUint64(this.at, true); this.at += 8; return v }
  code() { const v = new TextDecoder().decode(this.bytes.subarray(this.at, this.at + 8)).replace(/\0+$/, ''); this.at += 8; return v }
  private view() { return new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength) }
}

type ChainRegistry = { depositLamports: bigint; registrationFeeBps: number; cooldownEpochs: bigint; inactivityEpochs: bigint; minMembers: number; codeMinLen: number; codeMaxLen: number }
type ChainHub = { address: string; id: bigint; code: string; x: number; y: number; z: number; registrant: string; depositLamports: bigint; createdEpoch: bigint; lastActiveEpoch: bigint }
type ChainMembership = { address: string; identity: string; hub: string; hubId: bigint; joinedEpoch: bigint; effectiveEpoch: bigint; pending: 'none' | 'leave' | 'move'; pendingHub: string; pendingHubId: bigint; pendingEpoch: bigint; cooldownUntilEpoch: bigint }
const HubActivation = z.object({ hubCode: z.string().min(1), formedOutside: z.boolean(), activatedAtEpoch: Count.nullable(), active: z.boolean() })
type HubActivation = z.infer<typeof HubActivation>
const ValidatorSet = z.object({ epoch: Count, cutoffSlot: Count.nullable(), catalog: z.array(Address), genesisIdentities: z.array(Address),
  members: z.array(z.object({ identity: Address, hub: z.string().min(1), stake: U64, validatorKind: z.enum(['genesis', 'external']), admittedAtEpoch: Count })), hubs: z.array(HubActivation).optional() })

function decodeRegistry(b: Uint8Array): ChainRegistry {
  const r = new Reader(b); r.key(); r.key(); r.key()
  return { depositLamports: r.u64(), registrationFeeBps: r.u16(), cooldownEpochs: r.u64(), inactivityEpochs: r.u64(), minMembers: r.u32(), codeMinLen: r.u8(), codeMaxLen: r.u8() }
}
function decodeHub(address: string, b: Uint8Array): ChainHub {
  const r = new Reader(b); const id = r.u64()
  const code = r.code(), x = r.i32(), y = r.i32(), z = r.i32(), registrant = r.key(), depositLamports = r.u64()
  r.u32(); r.u32(); r.u32(); r.u64()
  return { address, id, code, x, y, z, registrant, depositLamports, createdEpoch: r.u64(), lastActiveEpoch: r.u64() }
}
function decodeMembership(address: string, b: Uint8Array, epoch: bigint): ChainMembership {
  const r = new Reader(b)
  const identity = r.key(), hub = r.key(), hubId = r.u64()
  const joinedEpoch = r.u64(), effectiveEpoch = r.u64(), pending = (['none', 'leave', 'move'] as const)[r.u8()]!
  const pendingHub = r.key(), pendingHubId = r.u64(), pendingEpoch = r.u64(), cooldownUntilEpoch = r.u64()
  if (pending !== 'none' && pendingEpoch <= epoch) {
    // Membership::settle takes effect at the boundary even before its next on-chain write.
    return { address, identity, hub: pendingHub, hubId: pendingHubId, joinedEpoch: pending === 'move' ? pendingEpoch - 1n : joinedEpoch,
      effectiveEpoch: pendingEpoch, pending: 'none', pendingHub: '', pendingHubId: 0n, pendingEpoch: 0n, cooldownUntilEpoch }
  }
  return { address, identity, hub, hubId, joinedEpoch, effectiveEpoch, pending, pendingHub, pendingHubId, pendingEpoch, cooldownUntilEpoch }
}

/** WGS84 ECEF (metres) to geodetic latitude and longitude, Bowring's method. */
export function geodetic(x: number, y: number, z: number) {
  const a = 6_378_137, f = 1 / 298.257223563, b = a * (1 - f), e2 = f * (2 - f), ep2 = (a * a - b * b) / (b * b)
  const p = Math.hypot(x, y), theta = Math.atan2(z * a, p * b)
  const latitude = Math.atan2(z + ep2 * b * Math.sin(theta) ** 3, p - e2 * a * Math.cos(theta) ** 3)
  return { latitude: latitude * 180 / Math.PI, longitude: Math.atan2(y, x) * 180 / Math.PI }
}
/** The regions SIMD-0675 keeps a run inside; the genesis hubs use the same names. */
export function regionOf(latitude: number, longitude: number) {
  if (longitude < -30) return latitude >= 12 ? 'North America' : 'South America'
  if (longitude < 60) return latitude >= 35 ? 'Europe' : 'Africa and Middle East'
  return latitude >= -10 ? 'Asia Pacific' : 'Oceania'
}

export type Chain = 'acrux' | 'solana'
const VoteAccount = z.object({ nodePubkey: Address, activatedStake: z.union([Count, U64]) })
const VoteAccounts = z.object({ current: z.array(VoteAccount), delinquent: z.array(VoteAccount) })

async function rpc<T>(url: string, method: string, params: unknown): Promise<T> {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${method} returned HTTP ${response.status}.`)
  const body = parseExact(await response.text()) as { result?: T; error?: { message: string } }
  if (body?.error) throw new Error(body.error.message)
  if (!body || !Object.hasOwn(body, 'result')) throw new Error(`${method} returned no result.`)
  return body.result as T
}

export async function readVoteStake(url: string) {
  const accounts = VoteAccounts.parse(await rpc(url, 'getVoteAccounts', [{ commitment: 'confirmed' }]))
  const stakes = new Map<string, bigint>()
  let total = 0n
  for (const account of [...accounts.current, ...accounts.delinquent]) {
    const stake = BigInt(account.activatedStake)
    stakes.set(account.nodePubkey, (stakes.get(account.nodePubkey) ?? 0n) + stake)
    total += stake
  }
  return { total, of: (identity: string) => stakes.get(identity) ?? 0n }
}
/** The schedule binary takes stakes in units of 1,000 lamports, with sub-unit balances rounded down. */
const UNIT = 1_000n

export type RegistryState = { config: ChainRegistry | null; epoch: number; slot: number; readAt: number | null; error: string | null }

export class RegistryIndexer {
  state: RegistryState = { config: null, epoch: 0, slot: 0, readAt: null, error: null }
  totalStake = 0n
  private stopped = false
  private active?: Promise<void>
  private timer?: NodeJS.Timeout
  private seen = ''
  private exchangeMembers: ReadonlyMap<string, ReadonlySet<string>> = new Map()
  private hubActivations = new Map<string, HubActivation>()
  constructor(private db: PrismaClient, readonly chain: Chain, private rpcUrl: string, private programId: string, private pollMs: number, private cluster: 'localnet' | 'mainnet-beta' | 'acrux') {}

  start() {
    const tick = () => {
      this.active = this.refresh().catch(error => { this.state.error = String(error?.message ?? error) }).finally(() => {
        if (!this.stopped) this.timer = setTimeout(tick, this.pollMs)
      })
    }
    tick()
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    await this.active
  }
  effectiveHubMembers() { return this.exchangeMembers }
  hubActivation(code: string) { return this.hubActivations.get(code) }

  async refresh() {
    const epochInfo = await rpc<{ epoch: number; absoluteSlot: number }>(this.rpcUrl, 'getEpochInfo', [{ commitment: 'confirmed' }])
    const newest = this.chain === 'solana'
      ? await rpc<{ signature: string; slot: number }[]>(this.rpcUrl, 'getSignaturesForAddress', [this.programId, { limit: 1, commitment: 'confirmed', minContextSlot: epochInfo.absoluteSlot }])
      : []
    const seen = `${epochInfo.epoch}:${this.chain === 'acrux' ? epochInfo.absoluteSlot : newest[0]?.signature ?? 'empty'}`
    if (seen === this.seen) {
      this.state.error = null
      return
    }
    const [validatorSet, stake] = await Promise.all([
      this.chain === 'acrux' ? rpc<unknown>(this.rpcUrl, 'getValidatorSet', { epoch: epochInfo.epoch }).then(value => ValidatorSet.parse(value)) : Promise.resolve(null),
      readVoteStake(this.rpcUrl),
    ])
    if (validatorSet && validatorSet.epoch !== epochInfo.epoch) throw new Error('The node returned a different validator-set epoch.')
    const admitted = new Map(validatorSet?.members.map(member => [member.identity, member]) ?? [])
    // Legacy and bootstrap epochs retain Round 9's proposer draw, independently of vote weights.
    const frozen = validatorSet !== null && validatorSet.cutoffSlot !== null
    const genesis = new Set(validatorSet?.genesisIdentities ?? [])
    const activations = new Map(validatorSet?.hubs?.map(hub => [hub.hubCode, hub]) ?? [])
    if (validatorSet && (admitted.size !== validatorSet.members.length || validatorSet.members.some(member => member.validatorKind !== (genesis.has(member.identity) ? 'genesis' : 'external')))) throw new Error('The node returned inconsistent validator identities.')
    if (validatorSet?.hubs && activations.size !== validatorSet.hubs.length) throw new Error('The node returned duplicate hub activation records.')
    const { of: stakeOf, total: totalStake } = stake
    const accounts = await rpc<{ pubkey: string; account: { data: [string, string] } }[]>(this.rpcUrl, 'getProgramAccounts', [this.programId, { encoding: 'base64', commitment: 'confirmed', minContextSlot: Math.max(epochInfo.absoluteSlot, newest[0]?.slot ?? 0) }])
    const epoch = BigInt(epochInfo.epoch)
    let config: ChainRegistry | null = null
    const hubs: ChainHub[] = [], memberships: ChainMembership[] = []
    for (const { pubkey, account } of accounts) {
      const bytes = fromBase64(account.data[0])
      const tag = [...bytes.subarray(0, 8)].join()
      if (tag === discriminators.registry.join()) config = decodeRegistry(bytes)
      else if (tag === discriminators.hub.join()) hubs.push(decodeHub(pubkey, bytes))
      else if (tag === discriminators.membership.join()) memberships.push(decodeMembership(pubkey, bytes, epoch))
    }
    // A membership counts for its hub from its effective epoch until a leave or move takes effect.
    const counted = (m: ChainMembership) => m.effectiveEpoch <= epoch
    const byAddress = new Map(hubs.map(h => [h.address, h]))
    const matchingHub = (address: string, id: bigint) => {
      const hub = byAddress.get(address)
      return hub?.id === id ? hub : undefined
    }
    const effective = hubs.map(h => ({ code: h.code, region: regionOf(geodetic(h.x, h.y, h.z).latitude, geodetic(h.x, h.y, h.z).longitude),
      members: frozen
        ? validatorSet!.members.filter(m => m.hub === h.code && BigInt(m.stake) > 0n).map(m => ({ identity: m.identity, stake: Number(BigInt(m.stake) / UNIT) }))
        : memberships.filter(m => m.hub === h.address && m.hubId === h.id && counted(m) && stakeOf(m.identity) > 0n).map(m => ({ identity: m.identity, stake: Number(stakeOf(m.identity) / UNIT) })) }))
    const caps = new Map((await hubStakes(effective)).map(h => [h.code, h]))
    const minimumStake = totalStake / 100n
    const minMembers = config?.minMembers ?? 4
    await this.db.$transaction(async tx => {
      await tx.member.deleteMany({ where: { chain: this.chain } })
      await tx.hub.deleteMany({ where: { chain: this.chain } })
      for (const h of hubs) {
        const { latitude, longitude } = geodetic(h.x, h.y, h.z)
        const capped = caps.get(h.code)
        const members = effective.find(e => e.code === h.code)!.members
        const proposerStake = capped ? BigInt(capped.stake) * UNIT : members.reduce((s, m) => s + BigInt(m.stake) * UNIT, 0n)
        const active = validatorSet?.hubs !== undefined ? activations.get(h.code)?.active ?? false : members.length >= minMembers && proposerStake >= minimumStake
        const lastActive = active ? epoch : h.lastActiveEpoch > h.createdEpoch ? h.lastActiveEpoch : null
        const releasableEpoch = (lastActive ?? h.createdEpoch) + (config?.inactivityEpochs ?? 4n)
        await tx.hub.create({ data: { chain: this.chain, code: h.code, registryAddress: h.address, registrant: h.registrant, ecefX: h.x, ecefY: h.y, ecefZ: h.z, latitude, longitude,
          depositLamports: h.depositLamports.toString(), status: active ? 'active' : epoch >= releasableEpoch ? 'inactive' : 'pending',
          createdEpoch: h.createdEpoch, lastActiveEpoch: lastActive, releasableEpoch, indexedSlot: BigInt(epochInfo.absoluteSlot) } })
      }
      for (const m of memberships) {
        const fixed = frozen ? admitted.get(m.identity) : undefined
        const hub = fixed ? hubs.find(hub => hub.code === fixed.hub) : matchingHub(m.hub, m.hubId)
        if (!hub) continue
        const capRow = caps.get(hub.code)?.members.find(c => c.identity === m.identity)
        const stake = stakeOf(m.identity)
        await tx.member.create({ data: { chain: this.chain, identity: m.identity, membershipAddress: m.address, hubCode: hub.code, stakeLamports: stake.toString(),
          proposerStakeLamports: capRow ? (BigInt(capRow.proposerStake) * UNIT).toString() : frozen ? '0' : counted(m) ? stake.toString() : '0',
          capped: capRow?.capped ?? false, effectiveEpoch: m.effectiveEpoch, cooldownUntilEpoch: m.cooldownUntilEpoch,
          validatorKind: validatorSet ? genesis.has(m.identity) ? 'genesis' : 'external' : null,
          admittedAtEpoch: admitted.has(m.identity) ? BigInt(admitted.get(m.identity)!.admittedAtEpoch) : null,
          pendingHubCode: m.pending === 'move' ? matchingHub(m.pendingHub, m.pendingHubId)?.code ?? null : null,
          leavingEpoch: m.pending === 'leave' ? m.pendingEpoch : null, indexedSlot: BigInt(epochInfo.absoluteSlot),
          joinedEpoch: m.joinedEpoch } })
      }
    })
    const exchangeMembers = new Map(hubs.map(hub => [hub.code, new Set<string>()]))
    for (const member of memberships) {
      const hub = matchingHub(member.hub, member.hubId)
      if (hub && counted(member)) exchangeMembers.get(hub.code)!.add(member.identity)
    }
    this.exchangeMembers = exchangeMembers
    this.totalStake = totalStake
    this.hubActivations = activations
    this.state = { config, epoch: epochInfo.epoch, slot: epochInfo.absoluteSlot, readAt: Date.now(), error: null }
    this.seen = seen
  }

  /** The contract's RegistryConfig from the chain's Registry account. */
  configView(): RegistryConfig {
    const c = this.state.config
    return { status: c ? 'ready' : 'waiting', chain: this.chain, programId: this.programId, cluster: this.cluster,
      depositLamports: c ? c.depositLamports.toString() : null, registrationFeeBps: c?.registrationFeeBps ?? null,
      cooldownEpochs: c ? Number(c.cooldownEpochs) : null, inactivityEpochs: c ? Number(c.inactivityEpochs) : null,
      codeRules: { pattern: c ? `^[A-Z]{${c.codeMinLen},${c.codeMaxLen}}$` : null, minLength: c?.codeMinLen ?? null, maxLength: c?.codeMaxLen ?? null },
      minimumMembers: c?.minMembers ?? null, minimumStake: (this.totalStake / 100n).toString(), currentEpoch: this.state.epoch,
      missingConfiguration: c ? [] : ['the registry account (initialize has not run on this cluster)'] }
  }
}

type HubRow = Awaited<ReturnType<PrismaClient['hub']['findFirstOrThrow']>> & { members: Awaited<ReturnType<PrismaClient['member']['findFirstOrThrow']>>[] }

/** Rebuilds the contract's Hub from its rows. */
export function hubView(row: HubRow, config: RegistryConfig, activation?: HubActivation): Hub {
  const effective = row.members.filter(m => BigInt(m.proposerStakeLamports.toString()) > 0n)
  const stake = effective.reduce((s, m) => s + BigInt(m.stakeLamports.toString()), 0n)
  const proposerStake = effective.reduce((s, m) => s + BigInt(m.proposerStakeLamports.toString()), 0n)
  const cap = effective.reduce((s, m) => (BigInt(m.proposerStakeLamports.toString()) > s ? BigInt(m.proposerStakeLamports.toString()) : s), 0n)
  const minimumStake = BigInt(config.minimumStake ?? '0')
  const epoch = BigInt(config.currentEpoch)
  return {
    chain: row.chain as Chain, code: row.code, name: row.code, region: regionOf(row.latitude, row.longitude),
    ecef: { x: row.ecefX, y: row.ecefY, z: row.ecefZ }, latitude: row.latitude, longitude: row.longitude,
    registrant: row.registrant, depositLamports: row.depositLamports.toString(),
    members: row.members.map(memberView), stake: stake.toString(), proposerStake: proposerStake.toString(), proposerStakeCap: cap.toString(),
    status: row.status,
    needs: { members: Math.max(0, (config.minimumMembers ?? 4) - effective.length), stake: (minimumStake > proposerStake ? minimumStake - proposerStake : 0n).toString() },
    createdEpoch: Number(row.createdEpoch), lastActiveEpoch: row.lastActiveEpoch === null ? null : Number(row.lastActiveEpoch),
    releasableEpoch: row.releasableEpoch === null ? null : Number(row.releasableEpoch),
    releasable: row.status !== 'active' && row.releasableEpoch !== null && epoch >= row.releasableEpoch,
    ...(row.chain === 'acrux' && activation ? { formedOutside: activation.formedOutside, activatedAtEpoch: activation.activatedAtEpoch } : {}),
  }
}

export function memberView(m: HubRow['members'][number]): Member {
  return { chain: m.chain as Chain, identity: m.identity, hubCode: m.hubCode, stake: m.stakeLamports.toString(), proposerStake: m.proposerStakeLamports.toString(), capped: m.capped,
    effectiveEpoch: Number(m.effectiveEpoch), joinedEpoch: Number(m.joinedEpoch), pendingMove: m.pendingHubCode,
    pendingLeave: m.leavingEpoch !== null, cooldownUntilEpoch: Number(m.cooldownUntilEpoch),
    ...(m.chain === 'acrux' && m.validatorKind ? { validatorKind: m.validatorKind as 'genesis' | 'external',
      admittedAtEpoch: m.admittedAtEpoch === null ? null : Number(m.admittedAtEpoch) } : {}) }
}
