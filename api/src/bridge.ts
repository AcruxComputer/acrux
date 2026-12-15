import { decodeCblock } from './bridge-relayer/proof.js'
// The bridge's read model: deposits, credits, withdrawals and releases, from the acrux_bridge
// program on Solana (SOLANA_RPC_URL) and on Acrux (the gateway), read every BRIDGE_POLL_SECONDS.
// Deposit and withdrawal records are read once, by sequence; what changes after (credited,
// certified, released) is read for the transfers still on their way.
import { ACRUX_BRIDGE_IDL, BridgeNative, paginate, type Bridge, type BridgeTransfer, type PageQuery } from '@acrux/contract'
import { BorshAccountsCoder, BorshInstructionCoder, type Idl } from '@coral-xyz/anchor'
import { PublicKey, VersionedTransaction } from '@solana/web3.js'
import type { PrismaClient } from '@prisma/client'

export async function readBridgeRelayer(db: PrismaClient, program: string | null): Promise<Bridge['relayer']> {
  if (!program) return null
  const state = await db.bridgeRelayerState.findUnique({ where: { program } })
  if (!state) return null
  const [withdrawals, refunds] = await Promise.all([
    db.bridgeUnpaidWithdrawal.count({ where: { program } }),
    db.bridgeRefund.count({ where: { program, signature: null, attempts: { gt: 0 } } }),
  ])
  return {
    wallet: state.wallet, lamports: state.lamports.toFixed(0),
    unpaid: withdrawals + refunds,
    lastCblock: state.lastCblock === null ? null : Number(state.lastCblock),
    lastHandedEpoch: state.lastHandedEpoch === null ? null : Number(state.lastHandedEpoch),
    lastRelayedAt: state.lastRelayedAt?.toISOString() ?? null,
  }
}

const coder = new BorshAccountsCoder(ACRUX_BRIDGE_IDL as unknown as Idl)
const instructions = new BorshInstructionCoder(ACRUX_BRIDGE_IDL as unknown as Idl)
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
type Account = { data: Buffer; owner: string } | null

type Deposit = { sequence: number; depositor: string; recipient: string; mint: string; amount: string; slot: number; seenAt: number }
type Withdrawal = { sequence: number; owner: string; recipient: string; solanaMint: string; amount: string; slot: number; seenAt: number; hash?: string; certified: boolean; released: boolean }

// SkippedBridgeCredit is the executor's bincode record. The serialized reason follows the deposit.
const skipReasons = ['invalidSolanaMint', 'invalidRecipient', 'mintOwner', 'mintLayout', 'mintLamportsOverflow', 'supplyOverflow', 'recipientOwner', 'recipientLayout', 'recipientLamportsOverflow', 'balanceOverflow', 'sequenceOverflow']
function skipReason(data: Buffer, sequence: number): string {
  if (data.readBigUInt64LE(0) !== BigInt(sequence)) throw new Error('Invalid skipped credit sequence.')
  const afterMint = 16 + Number(data.readBigUInt64LE(8))
  const recipientLength = Number(data.readBigUInt64LE(afterMint + 1))
  const reason = skipReasons[data.readUInt32LE(afterMint + 17 + recipientLength)]
  if (!reason) throw new Error('Invalid skipped credit reason.')
  return reason
}

export class BridgeReader {
  readonly program: PublicKey | null
  private deposits = new Map<number, Deposit>()
  private withdrawals = new Map<number, Withdrawal>()
  private timer?: NodeJS.Timeout
  private stopped = false
  private active?: Promise<void>
  private processed = 0
  private skips = new Map<number, string>()
  private decimals = new Map<string, number>()
  private epochSlots: number | null = null
  private journaled: { slot: number; certified: Bridge['lightClient']['latestCertified'] } | null = null
  private view: Omit<Bridge, 'status' | 'program' | 'fromSlot' | 'relayer'> = { native: null, lightClient: { epoch: null, validators: 0, latestCertified: null }, vaults: [], totals: { deposits: 0, credited: 0, withdrawals: 0, released: 0 }, readAt: null }

  constructor(program: string | undefined, private readonly fromSlot: number | null, private readonly solanaUrl: string, private readonly acruxUrl: string, private readonly pollMs: number) {
    this.program = program ? new PublicKey(program) : null
  }

  start() {
    if (!this.program) return
    const loop = () => {
      this.active = this.read().catch(error => { if (!this.stopped) console.error(`bridge read: ${error.message}`) }).finally(() => {
        if (!this.stopped) this.timer = setTimeout(loop, this.pollMs).unref()
      })
    }
    loop()
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    await this.active
  }

  private pda(...seeds: Buffer[]) { return PublicKey.findProgramAddressSync(seeds, this.program!)[0] }

  private async rpc(url: string, method: string, params: unknown[] | Record<string, unknown>) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000) })
    const body = await response.json() as { result?: any; error?: { message: string } }
    if (body.error) throw new Error(`${method}: ${body.error.message}`)
    return body.result
  }

  private async accounts(url: string, keys: PublicKey[]): Promise<Account[]> {
    const out: Account[] = []
    for (let i = 0; i < keys.length; i += 100) {
      const result = await this.rpc(url, 'getMultipleAccounts', [keys.slice(i, i + 100).map(k => k.toBase58()), { encoding: 'base64', commitment: 'finalized' }])
      if (!Array.isArray(result?.value) || result.value.length !== Math.min(100, keys.length - i)) throw new Error('Bridge RPC returned an incomplete account page.')
      out.push(...result.value.map((a: any) => a ? { data: Buffer.from(a.data[0], 'base64'), owner: a.owner } : null))
    }
    return out
  }

  private async programAccounts(name: string) {
    const discriminator = coder.accountDiscriminator(name)
    const result = await this.rpc(this.solanaUrl, 'getProgramAccounts', [this.program!.toBase58(), { encoding: 'base64', commitment: 'finalized', filters: [{ memcmp: { offset: 0, bytes: discriminator.toString('base64'), encoding: 'base64' } }] }])
    return (result as any[]).map(a => {
      const data = Buffer.from(a.account.data[0], 'base64')
      return { address: a.pubkey as string, value: name === 'Cblock' ? decodeCblock(coder, data) : coder.decode(name, data) }
    })
  }

  private async *records(url: string, seed: string, name: string, first: number, end: number) {
    for (let start = first; start < end; start += 100) {
      if (this.stopped) throw new Error('Bridge reader stopped.')
      const keys = Array.from({ length: Math.min(100, end - start) }, (_, i) => this.pda(Buffer.from(seed), u64(start + i)))
      const page = await this.accounts(url, keys)
      for (const [i, account] of page.entries()) {
        const sequence = start + i
        if (!account) throw new Error(`${name} ${sequence} is unavailable at finalized commitment.`)
        const value = coder.decode(name, account.data)
        if (account.owner !== this.program!.toBase58() || value.sequence.toString() !== String(sequence)) throw new Error(`Invalid ${name} record.`)
        yield { sequence, value }
      }
    }
  }

  private async read() {
    const now = Date.now()
    const [bridgeAccount, outbound, creditedAccount, native] = await Promise.all([
      this.accounts(this.solanaUrl, [this.pda(Buffer.from('bridge'))]).then(a => a[0]),
      this.accounts(this.acruxUrl, [this.pda(Buffer.from('outbound'))]).then(a => a[0]),
      this.accounts(this.acruxUrl, [this.pda(Buffer.from('credited'))]).then(a => a[0]),
      this.rpc(this.acruxUrl, 'getNativeSupply', {}).then(value => BridgeNative.nullable().parse(value)),
    ])
    // New deposits on Solana and withdrawals on Acrux, by sequence.
    const bridgeState = bridgeAccount ? coder.decode('Bridge', bridgeAccount.data) : null
    if (bridgeState) this.epochSlots = Number(bridgeState.epoch_slots)
    const made = bridgeState ? Number(bridgeState.deposits) : 0
    for await (const { sequence, value: d } of this.records(this.solanaUrl, 'deposit', 'DepositRecord', this.deposits.size, made)) {
      this.deposits.set(sequence, { sequence, depositor: d.depositor.toBase58(), recipient: d.recipient.toBase58(), mint: d.mint.toBase58(), amount: d.amount.toString(), slot: Number(d.slot), seenAt: now })
    }
    const burned = outbound ? Number(coder.decode('Outbound', outbound.data).withdrawals) : 0
    for await (const { sequence, value: w } of this.records(this.acruxUrl, 'withdrawal', 'Withdrawal', this.withdrawals.size, burned)) {
      this.withdrawals.set(sequence, { sequence, owner: w.owner.toBase58(), recipient: w.recipient.toBase58(), solanaMint: w.solana_mint.toBase58(), amount: w.amount.toString(), slot: Number(w.slot), seenAt: now, certified: false, released: false })
    }
    // The credit counter on Acrux: the next deposit sequence to credit.
    const nextCredit = creditedAccount?.owner === this.program!.toBase58() ? creditedAccount.data.readBigUInt64LE(0) : 0n
    const processed = Math.min(this.deposits.size, Number(nextCredit))
    for (let start = this.processed; start < processed; start += 100) {
      const keys = Array.from({ length: Math.min(100, processed - start) }, (_, i) => this.pda(Buffer.from('skipped_credit'), u64(start + i)))
      const records = await this.accounts(this.acruxUrl, keys)
      records.forEach((record, i) => {
        if (record?.owner === this.program!.toBase58()) this.skips.set(start + i, skipReason(record.data, start + i))
      })
    }
    this.processed = processed

    // Solana's light client: its validator sets and the cblocks posted to it.
    const [sets, cblocks] = await Promise.all([this.programAccounts('ValidatorSet'), this.programAccounts('Cblock')])
    const certified = new Map(cblocks.filter(c => c.value.certified).map(c => [Buffer.from(c.value.hash).toString('hex'), c]))
    const latest = [...certified.values()].sort((a, b) => Number(b.value.slot) - Number(a.value.slot))[0]
    // Withdrawals on their way: their cblock's hash from the gateway, then certified and released.
    const pending = [...this.withdrawals.values()].filter(w => !w.released)
    const buckets = [...new Set(pending.map(w => Math.floor(w.sequence / 8192)))]
    const releases = new Map<number, number[]>()
    const accounts = await this.accounts(this.solanaUrl, buckets.map(bucket => this.pda(Buffer.from('released'), u64(bucket))))
    accounts.forEach((account, i) => {
      if (!account) return
      if (account.owner !== this.program!.toBase58()) throw new Error('Invalid released bitmap owner.')
      const guard = coder.decode('Released', account.data)
      if (Number(guard.bucket) !== buckets[i]) throw new Error('Invalid released bitmap bucket.')
      releases.set(buckets[i], guard.bits)
    })
    const hashes = new Map<number, string | undefined>()
    for (const w of pending) {
      const bits = releases.get(Math.floor(w.sequence / 8192))
      const bit = w.sequence % 8192
      w.released = !!bits && !!(bits[Math.floor(bit / 8)] & (1 << (bit % 8)))
      if (w.released) continue
      if (!w.hash) {
        const slot = Math.floor(w.slot / 4)
        if (!hashes.has(slot)) {
          const proof = await this.rpc(this.acruxUrl, 'getCblockProof', { consensusSlot: slot }).catch(() => null)
          hashes.set(slot, proof?.hash)
        }
        w.hash = hashes.get(slot)
      }
      w.certified = !!w.hash && certified.has(w.hash)
    }

    // Vaults on Solana and the bridged mints on Acrux, for every mint that came across.
    const mints = [...new Set([...this.deposits.values()].map(d => d.mint))]
    const unknown = mints.filter(m => !this.decimals.has(m))
    ;(await this.accounts(this.solanaUrl, unknown.map(m => new PublicKey(m)))).forEach((a, i) => { if (a) this.decimals.set(unknown[i], a.data[44]) })
    const vaults = await this.accounts(this.solanaUrl, mints.map(m => this.pda(Buffer.from('vault'), new PublicKey(m).toBuffer())))
    const bridgedMints = mints.map(m => this.pda(Buffer.from('mint'), new PublicKey(m).toBuffer()))
    const supplies = await this.accounts(this.acruxUrl, bridgedMints)
    this.view = {
      native,
      lightClient: {
        epoch: sets.length ? Math.max(...sets.map(s => Number(s.value.epoch))) : null,
        validators: sets.length ? sets.sort((a, b) => Number(b.value.epoch) - Number(a.value.epoch))[0].value.validators.length : 0,
        latestCertified: latest ? { consensusSlot: Number(latest.value.slot), epoch: Number(latest.value.epoch), hash: Buffer.from(latest.value.hash).toString('hex'), outboxRoot: Buffer.from(latest.value.outbox_root).toString('hex'), account: latest.address } : null,
      },
      vaults: mints.map((m, i) => ({
        solanaMint: m, acruxMint: bridgedMints[i].toBase58(), decimals: this.decimals.get(m) ?? 0,
        lockedBaseUnits: vaults[i] ? vaults[i]!.data.readBigUInt64LE(64).toString() : '0',
        bridgedBaseUnits: supplies[i] ? supplies[i]!.data.readBigUInt64LE(36).toString() : '0',
      })),
      totals: { deposits: this.deposits.size, credited: this.processed - this.skips.size, withdrawals: this.withdrawals.size, released: [...this.withdrawals.values()].filter(w => w.released).length },
      readAt: new Date(now).toISOString(),
    }
  }

  overview(): Bridge {
    return { status: this.program && this.view.readAt ? 'live' : 'waiting', program: this.program?.toBase58() ?? null, fromSlot: this.fromSlot, relayer: null, ...this.view }
  }

  /** The relayer closes each cblock account once nothing needs it, which can leave no certified
   * cblock on Solana between posts. Its journal keeps the signed post of the cblock it certified
   * last (`relayer.lastCblock`), and that transaction carries the hash and the outbox root. */
  async latestCertified(db: PrismaClient, lastCblock: number | null): Promise<Bridge['lightClient']['latestCertified']> {
    const live = this.view.lightClient.latestCertified
    if (!this.program || this.epochSlots === null || lastCblock === null || live && live.consensusSlot >= lastCblock) return live
    if (this.journaled?.slot !== lastCblock || !this.journaled.certified) this.journaled = { slot: lastCblock, certified: await this.journaledPost(db, lastCblock) }
    return this.journaled.certified ?? live
  }

  private async journaledPost(db: PrismaClient, slot: number): Promise<Bridge['lightClient']['latestCertified']> {
    const program = this.program!
    let cursor: string | undefined
    for (;;) {
      const rows = await db.keeperTransaction.findMany({
        where: { state: 'confirmed', key: { startsWith: `bridge:${program.toBase58()}:post:` } },
        select: { key: true, signedBase64: true }, orderBy: [{ createdAt: 'desc' }, { key: 'desc' }], take: 100,
        ...(cursor ? { cursor: { key: cursor }, skip: 1 } : {}),
      })
      for (const row of rows) {
        const message = VersionedTransaction.deserialize(Buffer.from(row.signedBase64, 'base64')).message
        for (const instruction of message.compiledInstructions) {
          if (!message.staticAccountKeys[instruction.programIdIndex]?.equals(program)) continue
          const decoded = instructions.decode(Buffer.from(instruction.data))
          if (decoded?.name !== 'post_cblock') continue
          const { hash, outbox_root, preimage } = decoded.data as { hash: number[]; outbox_root: number[]; preimage: Buffer }
          if (preimage.length < 8 || Buffer.from(preimage).readBigUInt64LE(0) !== BigInt(slot)) continue
          const bytes = Buffer.from(hash)
          return { consensusSlot: slot, epoch: Math.floor(slot * 4 / this.epochSlots!), hash: bytes.toString('hex'), outboxRoot: Buffer.from(outbox_root).toString('hex'), account: this.pda(Buffer.from('cblock'), bytes).toBase58() }
        }
      }
      if (rows.length < 100) return null
      cursor = rows[rows.length - 1].key
    }
  }

  transfers(query: PageQuery & { address?: string; kind?: 'deposit' | 'withdrawal' }) {
    const acruxMint = (mint: string) => this.pda(Buffer.from('mint'), new PublicKey(mint).toBuffer()).toBase58()
    const deposits = query.kind === 'withdrawal' ? [] : [...this.deposits.values()].filter(d =>
      d.sequence < this.view.totals.deposits && (!query.address || query.address === d.depositor || query.address === d.recipient))
    const withdrawals = query.kind === 'deposit' ? [] : [...this.withdrawals.values()].filter(w =>
      w.sequence < this.view.totals.withdrawals && (!query.address || query.address === w.owner || query.address === w.recipient))
    const page = paginate([...deposits, ...withdrawals].sort((a, b) => b.seenAt - a.seenAt || b.sequence - a.sequence), query)
    const items = page.items.map((row): BridgeTransfer => {
      if ('depositor' in row) {
        return {
          kind: 'deposit', sequence: row.sequence, status: this.skips.has(row.sequence) ? 'skipped' : row.sequence < this.processed ? 'credited' : 'locked',
          skipReason: this.skips.get(row.sequence) ?? null, solanaMint: row.mint, acruxMint: acruxMint(row.mint),
          amount: row.amount, from: row.depositor, to: row.recipient, solanaSlot: row.slot, acruxSlot: null, cblock: null, releaseAccount: null, releaseError: null,
        }
      }
      return {
        kind: 'withdrawal', sequence: row.sequence, status: row.released ? 'released' : row.certified ? 'certified' : 'burned', solanaMint: row.solanaMint, acruxMint: acruxMint(row.solanaMint),
        amount: row.amount, from: row.owner, to: row.recipient, solanaSlot: null, acruxSlot: row.slot, cblock: Math.floor(row.slot / 4),
        releaseAccount: row.released ? this.pda(Buffer.from('released'), u64(Math.floor(row.sequence / 8192))).toBase58() : null, releaseError: null,
      }
    })
    return { ...page, items }
  }
}

/** Attach durable payout failures to the existing chain read model without caching stale errors. */
export async function readBridgeTransfers(db: PrismaClient, reader: BridgeReader, query: PageQuery & { address?: string; kind?: 'deposit' | 'withdrawal' }) {
  const page = reader.transfers(query)
  const sequences = page.items.filter(item => item.kind === 'withdrawal' && item.status !== 'released').map(item => BigInt(item.sequence))
  if (!reader.program) return page
  const program = reader.program.toBase58()
  const deposits = page.items.filter(item => item.kind === 'deposit').map(item => BigInt(item.sequence))
  const [unpaid, refunds] = await Promise.all([
    sequences.length ? db.bridgeUnpaidWithdrawal.findMany({ where: { program, sequence: { in: sequences } }, select: { sequence: true, reason: true } }) : [],
    deposits.length ? db.bridgeRefund.findMany({ where: { program, sequence: { in: deposits } }, select: { sequence: true, cblock: true, signature: true, reason: true, skipReason: true } }) : [],
  ])
  const payments = new Map(refunds.map(row => [Number(row.sequence), row]))
  for (const item of page.items) {
    const refund = item.kind === 'deposit' && payments.get(item.sequence)
    if (!refund) continue
    item.status = refund.signature ? 'refunded' : 'skipped'
    item.skipReason = refund.skipReason
    item.refundError = refund.reason
    item.refundSignature = refund.signature
    item.cblock = Number(refund.cblock)
  }
  const errors = new Map(unpaid.map(row => [Number(row.sequence), row.reason]))
  for (const item of page.items) if (item.kind === 'withdrawal' && item.status !== 'released') item.releaseError = errors.get(item.sequence) ?? null
  return page
}
