// Keeper transactions that survive restarts. Each action has an idempotency key (what it does,
// e.g. `sweep:<mint>:<epoch>`). The signed bytes are written down before they are sent; a restart
// follows the same signature instead of signing anew, and an action is rebuilt only after its
// transaction provably expired. A missing status never authorizes a replacement.

import { SendTransactionError, type AddressLookupTableAccount, type Connection, type Keypair, type TransactionInstruction } from '@solana/web3.js'
import { buildUnsignedV0, type UnsignedBuild } from '../tx/server/build.js'
import { signatureOf } from '../tx/server/ed25519.js'
import { failureFromLogs, type ErrorRegistry } from '../tx/server/failure.js'
import { blockhashExpired, REBROADCAST_MS, type Broadcast } from '../tx/server/send.js'

export type KeeperTxState = 'signed' | 'confirmed' | 'failed' | 'expired'

export type KeeperTxRow = {
  key: string
  state: KeeperTxState
  signature: string
  signedBase64: string
  blockhash: string
  lastValidBlockHeight: number
  contextSlot: number
  error: string | null
}

export interface KeeperTxStore {
  get(key: string): Promise<KeeperTxRow | null>
  /** Inserts the row, or replaces an 'expired' row whose signature is `replacing`. false if another writer won. */
  put(row: KeeperTxRow, replacing?: string): Promise<boolean>
  update(key: string, patch: Partial<KeeperTxRow>, signedSignature?: string): Promise<void>
  /** rows still 'signed', oldest first */
  pending(): Promise<KeeperTxRow[]>
}

export type JournalOptions = {
  connection: Connection
  store: KeeperTxStore
  signer: Keypair
  /** Latest confirmed dependency; its account state must be visible during the build. */
  minContextSlot?: () => number
  commitment?: 'confirmed' | 'finalized'
  lookupTables?: () => Promise<AddressLookupTableAccount[]>
  microLamports?: () => Promise<bigint>
  /** extra instructions every keeper transaction carries (a Sender tip) */
  extra?: (signer: Keypair) => TransactionInstruction[]
  broadcast?: Broadcast
  /** Reject retired task instructions before rebroadcasting already-journaled bytes. */
  beforeBroadcast?: (bytes: Uint8Array) => void
  registry?: ErrorRegistry
  /** checked before every send: a demoted keeper must not write */
  isLeader?: () => boolean
  /** how long one follow waits before leaving the row 'signed' for the next tick */
  followMs?: number
}

export type FollowResult = 'confirmed' | 'pending'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function createJournal(options: JournalOptions) {
  const { connection, store, signer, isLeader = () => true, followMs = 90_000 } = options
  const own = () => {
    if (!isLeader()) throw new Error('KEEPER_NOT_LEADER')
  }
  const send = (bytes: Uint8Array, contextSlot: number) =>
    options.broadcast ? options.broadcast(bytes) : connection.sendRawTransaction(bytes, {
      // web3.js 1.98 forces processed when skipPreflight is true. Confirmed dependencies
      // (notably a newly certified cblock used by hand_off) must use the confirmed bank.
      skipPreflight: !options.minContextSlot,
      ...(options.minContextSlot ? { preflightCommitment: 'confirmed' as const, minContextSlot: contextSlot } : {}),
      maxRetries: 0,
    })

  /** Follows the journaled transaction; throws on failure or expiry, 'pending' when still unseen. */
  async function follow(key: string): Promise<FollowResult> {
    const row = await store.get(key)
    if (!row) throw new Error(`No keeper transaction ${key}.`)
    if (row.state === 'confirmed') return 'confirmed'
    if (row.state !== 'signed') throw new Error(`Keeper transaction ${key} ${row.state}${row.error ? `: ${row.error}` : ''}.`)
    const bytes = Buffer.from(row.signedBase64, 'base64')
    const deadline = Date.now() + followMs
    let nextSend = 0
    while (Date.now() < deadline) {
      const status = (await connection.getSignatureStatuses([row.signature], { searchTransactionHistory: true })).value[0]
      const settled = status?.confirmationStatus === 'finalized' || (options.commitment !== 'finalized' && status?.confirmationStatus === 'confirmed')
      if (status?.err && status.confirmationStatus === 'finalized') {
        const tx = await connection.getTransaction(row.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }).catch(() => null)
        const failure = failureFromLogs('confirm', tx?.meta?.logMessages, options.registry)
        await store.update(key, { state: 'failed', error: failure.program?.name ?? failure.message }, row.signature)
        throw failure
      }
      if (settled && !status?.err) {
        await store.update(key, { state: 'confirmed' }, row.signature)
        return 'confirmed'
      }
      if (!status) {
        const height = await connection.getBlockHeight('confirmed')
        if (height > row.lastValidBlockHeight) {
          if ((await blockhashExpired(connection, row)) === true) {
            const again = (await connection.getSignatureStatuses([row.signature], { searchTransactionHistory: true })).value[0]
            if (!again) {
              await store.update(key, { state: 'expired' }, row.signature)
              throw new Error(`Keeper transaction ${key} expired; the next cycle rebuilds it.`)
            }
          }
        } else if (Date.now() >= nextSend) {
          own()
          nextSend = Date.now() + REBROADCAST_MS
          options.beforeBroadcast?.(Uint8Array.from(bytes))
          try {
            await send(Uint8Array.from(bytes), row.contextSlot)
          } catch (error) {
            if (error instanceof SendTransactionError && error.message.startsWith('Simulation failed')) {
              // Surface a deterministic preflight refusal, but retain the original bytes: an
              // earlier broadcast may still exist. Only status or proven expiry can retire it.
              throw failureFromLogs('send', error.logs, options.registry, error.message)
            }
            // Transport ambiguity is read on the next poll, never replaced with new bytes.
          }
        }
      }
      await pause(1_000)
    }
    return 'pending'
  }

  /**
   * Runs an action once. Confirmed: done. Signed: follow it. Missing or expired: build, sign,
   * simulate, journal, then send.
   */
  async function execute(key: string, instructions: () => Promise<TransactionInstruction[]> | TransactionInstruction[], prepared?: UnsignedBuild): Promise<FollowResult> {
    const existing = await store.get(key)
    if (existing?.state === 'confirmed') return 'confirmed'
    if (!existing || existing.state === 'expired') {
      own()
      const [tables, price] = await Promise.all([options.lookupTables?.() ?? [], options.microLamports?.() ?? 0n])
      const build = prepared ?? await buildUnsignedV0({
        connection,
        minContextSlot: options.minContextSlot?.(),
        payer: signer.publicKey,
        instructions: [...(await instructions()), ...(options.extra?.(signer) ?? [])],
        lookupTables: tables,
        microLamports: price,
        walletSigned: false,
        registry: options.registry,
      })
      build.transaction.sign([signer])
      const { value } = await connection.simulateTransaction(build.transaction, { sigVerify: true, commitment: 'confirmed', ...(options.minContextSlot ? { minContextSlot: build.contextSlot } : {}) })
      if (value.err) throw failureFromLogs('simulation', value.logs, options.registry)
      own()
      const row: KeeperTxRow = {
        key,
        state: 'signed',
        signature: signatureOf(build.transaction),
        signedBase64: Buffer.from(build.transaction.serialize()).toString('base64'),
        blockhash: build.blockhash,
        lastValidBlockHeight: build.lastValidBlockHeight,
        contextSlot: build.contextSlot,
        error: null,
      }
      await store.put(row, existing?.signature) // losing the race means another writer journaled it: follow theirs
    }
    return follow(key)
  }

  /** Follows every transaction left 'signed' by an earlier run. Call at the start of each tick. */
  async function resume() {
    for (const row of await store.pending()) await follow(row.key).catch(() => {})
  }

  return { execute, follow, resume }
}
