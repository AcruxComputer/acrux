// Fault Lab runs on the node's runner, one at a time. The runner (`acrux lab run`) appends protocol
// events to events.jsonl while the sandbox runs and writes outcome.json at the end; every event and
// the outcome go to Postgres, so a run replays after its directory is gone.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Evidence, LabProtocol, LabRun, LabScenario, ProtocolEvent } from '@acrux/contract'
import { ProtocolEvent as ProtocolEventSchema } from '@acrux/contract'
import { scenarios } from '@acrux/contract/fixtures'
import type { Prisma, PrismaClient } from '@prisma/client'
import { env } from './config.js'
import { SessionLease } from './engines/indexer/session-lease.js'
import { nodeChildEnvironment } from './child-env.js'

type Listener = (event: ProtocolEvent) => void
type Outcome = { status: 'done' | 'failed'; outcome: string | null; evidence: Evidence[]; yardstick: LabRun['yardstick']; failure: string | null }
type RunRow = Awaited<ReturnType<PrismaClient['labRun']['findFirstOrThrow']>>

export class NodeLab {
  private timer: ReturnType<typeof setInterval>
  private active: Promise<void> | null = null
  private initialized = false
  private stopped = false
  private child: ReturnType<typeof spawn> | null = null
  private listeners = new Map<string, Set<Listener>>()
  private lease = new SessionLease({ connectionString: env.DATABASE_URL!, name: 'acrux:fault-lab', onLost: () => {
    this.initialized = false
    this.child?.kill()
  } })
  constructor(private db: PrismaClient) {
    this.timer = setInterval(() => this.poll(), 1000)
    this.timer.unref()
    this.poll()
  }

  async pending() { return this.db.labRun.count({ where: { status: { in: ['queued', 'running'] } } }) }

  async close() {
    this.stopped = true
    clearInterval(this.timer)
    this.child?.kill()
    await this.active
    await this.lease.release()
  }

  scenario(id: string): LabScenario { return scenarios.find(s => s.id === id)! }

  view(row: RunRow): LabRun {
    const result = row.outcome as { outcome: string | null; evidence: Evidence[]; yardstick?: LabRun['yardstick'] } | null
    const { protocol } = row.parameters as { protocol?: LabProtocol }
    return { id: row.id, scenario: this.scenario(row.scenario), seed: row.seed, ...(protocol ? { protocol } : {}), status: row.status,
      createdAt: row.createdAt.toISOString(), startedAt: row.startedAt?.toISOString() ?? null, endedAt: row.finishedAt?.toISOString() ?? null,
      outcome: result?.outcome ?? null, evidence: result?.evidence ?? [], yardstick: result?.yardstick ?? null, failure: (row.failure as string | null) ?? null }
  }

  async start(scenario: string, seed: string, protocol: LabProtocol = 'today') {
    const row = await this.db.$transaction(async tx => {
      const run = await tx.labRun.create({ data: { scenario, seed, parameters: { ...this.scenario(scenario).parameters, protocol } } })
      const event = { ...this.updated(this.view(run)), sequence: 0 }
      await tx.labRunEvent.create({ data: { runId: run.id, sequence: 0, type: event.type, relativeUs: 0n, event: event as object } })
      return run
    })
    this.poll()
    return this.view(row)
  }

  async events(runId: string, after = -1): Promise<ProtocolEvent[]> {
    const rows = await this.db.labRunEvent.findMany({ where: { runId, sequence: { gt: after } }, orderBy: { sequence: 'asc' } })
    return rows.map(r => r.event as ProtocolEvent)
  }

  listen(runId: string, listener: Listener) {
    const set = this.listeners.get(runId) ?? new Set()
    set.add(listener)
    this.listeners.set(runId, set)
    return () => set.delete(listener)
  }

  private updated(run: LabRun): Omit<ProtocolEvent, 'sequence'> {
    return { version: 1, type: 'lab.updated', streamId: `lab-${run.id}`, slot: null, anchor: 'stream', atUs: 0, data: run } as Omit<ProtocolEvent, 'sequence'>
  }

  /** Appends events in order under the run's own sequence and tells the run's listeners. */
  private async record(runId: string, ...events: Omit<ProtocolEvent, 'sequence'>[]) {
    if (!events.length) return
    const next = await this.db.labRunEvent.count({ where: { runId } })
    const numbered = events.map((e, i) => ({ ...e, streamId: `lab-${runId}`, sequence: next + i }) as ProtocolEvent)
    await this.db.labRunEvent.createMany({ data: numbered.map(e => ({ runId, sequence: e.sequence, type: e.type, relativeUs: BigInt(e.atUs), event: e as object })) })
    for (const event of numbered) for (const listener of this.listeners.get(runId) ?? []) listener(event)
  }

  private poll() {
    if (this.stopped || this.active) return
    this.active = this.drain().catch(() => { console.error('Fault Lab queue poll failed.') }).finally(() => { this.active = null })
  }

  private async finish(id: string, data: Prisma.LabRunUpdateInput) {
    const event = await this.db.$transaction(async tx => {
      const row = await tx.labRun.update({ where: { id }, data })
      const sequence = await tx.labRunEvent.count({ where: { runId: id } })
      const terminal = { ...this.updated(this.view(row)), sequence } as ProtocolEvent
      await tx.labRunEvent.create({ data: { runId: id, sequence, type: terminal.type, relativeUs: 0n, event: terminal as object } })
      return terminal
    })
    for (const listener of this.listeners.get(id) ?? []) listener(event)
  }

  private async interrupt(id: string) {
    await this.finish(id, { status: 'failed_to_start', finishedAt: new Date(), failure: 'The sandbox was interrupted before recording an outcome.' })
  }

  private async drain() {
    if (!await this.lease.acquire()) return
    if (!this.initialized) {
      const abandoned = await this.db.labRun.findMany({ where: { status: 'running' }, select: { id: true } })
      for (const { id } of abandoned) {
        if (!this.lease.held) return
        await this.interrupt(id)
      }
      this.initialized = true
    }
    while (!this.stopped && this.lease.held) {
      const row = await this.db.labRun.findFirst({ where: { status: 'queued' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
      if (!row || !this.lease.held) return
      try { await this.execute(row.id) } catch {
        this.child?.kill()
        if (this.lease.held) await this.interrupt(row.id)
      } finally { this.child = null }
    }
  }

  private async execute(id: string) {
    const dir = join(env.LAB_DIR, id)
    mkdirSync(dir, { recursive: true })
    const row = await this.db.labRun.update({ where: { id }, data: { status: 'running', startedAt: new Date() } })
    await this.record(id, this.updated(this.view(row)))
    if (this.stopped || !this.lease.held) return
    const protocol = (row.parameters as { protocol?: LabProtocol }).protocol ?? 'today'
    const child = spawn(env.ACRUX_BIN, ['lab', 'run', '--scenario', row.scenario, '--seed', row.seed, '--protocol', protocol, '--base-port', String(env.LAB_BASE_PORT), '--out', dir, '--genesis', env.ACRUX_GENESIS],
      { cwd: env.ACRUX_NODE_DIR, env: nodeChildEnvironment(true), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    this.child = child
    let stderr = ''
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000) })
    // Tail events.jsonl while the sandbox runs.
    let offset = 0
    const tail = async () => {
      const path = join(dir, 'events.jsonl')
      if (!existsSync(path)) return
      const text = readFileSync(path, 'utf8')
      const end = text.lastIndexOf('\n') + 1
      if (end <= offset) return
      const lines = text.slice(offset, end).split('\n').filter(Boolean)
      offset = end
      await this.record(id, ...lines.map(l => ProtocolEventSchema.parse(JSON.parse(l))))
    }
    const exited = new Promise<number | null>(resolve => { child.on('close', resolve); child.on('error', () => resolve(null)) })
    let code: number | null | undefined
    while (code === undefined) {
      code = await Promise.race([exited, new Promise<undefined>(r => setTimeout(r, 250))])
      if (!this.lease.held) return
      await tail()
    }
    const outcomePath = join(dir, 'outcome.json')
    const outcome: Outcome | null = existsSync(outcomePath) ? JSON.parse(readFileSync(outcomePath, 'utf8')) : null
    const failed = code !== 0 || !outcome
    await this.finish(id, {
      status: failed && !outcome ? 'failed_to_start' : 'done', finishedAt: new Date(),
      outcome: outcome ? { outcome: outcome.outcome, evidence: outcome.evidence, yardstick: outcome.yardstick } : undefined,
      failure: outcome?.failure ?? (failed ? `The sandbox stopped (exit ${code}). ${stderr.trim().split('\n').pop() ?? ''}`.trim() : undefined) })
    rmSync(dir, { recursive: true, force: true })
  }
}
