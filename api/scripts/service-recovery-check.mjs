import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { Keypair, SystemProgram } from '@solana/web3.js'
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { scenarios, } from '@acrux/contract/fixtures'
import { toBase58 } from '@acrux/contract'
import { connectDatabase } from '../dist/db.js'
import { createBuybackService } from '../dist/buyback/service.js'
import { createScheduler } from '../dist/engines/keeper/scheduler.js'
import { createKeeperRuntime } from '../dist/engines/keeper/runtime.js'
import { nodeChildEnvironment } from '../dist/child-env.js'

const url = new URL(process.env.DATABASE_URL)
assert.ok(url.hostname === '127.0.0.1' && url.pathname === '/acrux_recovery_check')
const { db, close } = connectDatabase(url.href)
const labDir = await mkdtemp(resolve('.lab-recovery-'))
process.env.LAB_DIR = labDir
process.env.ACRUX_BIN = process.execPath
process.env.ACRUX_NODE_DIR = labDir
process.env.ACRUX_IDENTITY_SEED = 'parent sentinel'
const child = nodeChildEnvironment(true)
assert.notEqual(child.ACRUX_IDENTITY_SEED, process.env.ACRUX_IDENTITY_SEED)
assert.equal(child.DATABASE_URL, undefined)
assert.equal(nodeChildEnvironment().ACRUX_IDENTITY_SEED, undefined)
try {
  const { NodeLab } = await import('../dist/node-lab.js')
  const base = { scenario: scenarios[0].id, seed: '123', parameters: {} }
  const interrupted = await db.labRun.create({ data: { ...base, status: 'running' } })
  const queued = await db.labRun.create({ data: base })
  const lab = new NodeLab(db)
  try {
    for (let n = 0; n < 100 && await lab.pending(); n++) await pause(100)
    assert.equal(await lab.pending(), 0)
    const old = await db.labRun.findUniqueOrThrow({ where: { id: interrupted.id } })
    assert.equal(old.status, 'failed_to_start')
    assert.match(old.failure, /interrupted/)
    const resumed = await db.labRun.findUniqueOrThrow({ where: { id: queued.id } })
    assert.ok(resumed.startedAt && resumed.finishedAt)
    assert.equal((await lab.events(queued.id)).at(-1).data.status, 'failed_to_start')
  } finally { await lab.close() }

  const signer = Keypair.generate(), mintKey = Keypair.generate().publicKey
  const wallet = signer.publicKey.toBase58(), mint = mintKey.toBase58()
  const ata = getAssociatedTokenAddressSync(mintKey, signer.publicKey).toBase58()
  const blockhash = Keypair.generate().publicKey.toBase58()
  const mintBytes = Buffer.alloc(82)
  mintBytes[45] = 1
  let finalized = false, haltBeforeSwap = true
  const cycle = await db.buybackCycle.create({ data: { mint, wallet, state: 'swap' } })
  await db.buybackBudget.create({ data: { mint, wallet, owedLamports: '12345' } })
  const original = toBase58(randomBytes(64)), key = 'buyback:'+cycle.id+':swap'
  await db.keeperTransaction.create({data:{key,state:'failed',signature:original,signedBase64:'AQ==',blockhash,lastValidBlockHeight:1n,contextSlot:1n}})
  let sendCount = 0
  const observations = new Map()
  const actions = new Map()
  const connection = {
    getAccountInfo: async () => ({data:mintBytes,owner:TOKEN_PROGRAM_ID}),
    getTransaction: async (signature, opts) => {
      assert.equal(signature, original); assert.equal(opts.commitment,'finalized')
      return finalized ? { meta: { err: 'FixtureFailure' } } : null
    },
    getLatestBlockhashAndContext: async () => ({context:{slot:1},value:{blockhash,lastValidBlockHeight:300}}),
    simulateTransaction: async () => ({value:{err:null,unitsConsumed:150,accounts:[{lamports:5000000}]}}),
    getSignatureStatuses: async ([signature]) => {
      if (signature === original) return {value:[{err:'FixtureFailure',confirmationStatus:finalized?'finalized':'confirmed'}]}
      if (!actions.has(signature)) actions.set(signature, ++sendCount)
      const seen = (observations.get(signature) ?? 0) + 1
      observations.set(signature, seen)
      if (seen === 1) return {value:[{err:null,confirmationStatus:'confirmed'}]}
      return {value:[{err:null,confirmationStatus:'finalized'}]}
    },
    _rpcRequest: async (method,[signature,options]) => {
      assert.equal(method,'getTransaction')
      assert.equal(options.commitment,'finalized', 'Accounting requires a finalized receipt')
      assert.ok(observations.get(signature) > 1, 'Wait for finality before fetching the receipt')
      const order=actions.get(signature)
      const tokens = amount => [{accountIndex:1,mint,owner:wallet,uiTokenAmount:{amount:String(amount),decimals:6}}]
      return {result:{slot:10,version:'legacy',transaction:{signatures:[signature],message:{header:{numRequiredSignatures:1,numReadonlySignedAccounts:0,numReadonlyUnsignedAccounts:0},accountKeys:[wallet,ata],instructions:[]}},meta:{err:null,fee:5000,preBalances:[100000,200],postBalances:[95000,200],preTokenBalances:tokens(order===1?0:9),postTokenBalances:tokens(order===1?9:0),logMessages:[]}}}
    },
  }
  const config = {wallet:signer.publicKey,mint:mintKey,minSwapLamports:1n,solFloorLamports:0n,slippageBps:50}
  const swapper = {instructions:async ({lamports})=>{
    assert.equal(lamports,12345n)
    if(haltBeforeSwap)throw new Error('Fixture process interruption')
    return {minimumOut:8n,instructions:[SystemProgram.transfer({fromPubkey:signer.publicKey,toPubkey:mintKey,lamports:1})]}
  }}
  const restart = () => createBuybackService({db,config,signer,connection,launchpad:{},swapper}).runCycle()
  await assert.rejects(restart(),/Waiting for the finalized/)
  finalized=true
  await assert.rejects(restart(),/Fixture process interruption/)
  assert.equal((await db.keeperTransaction.findUniqueOrThrow({where:{signature:original}})).key,key+':failed:'+original)
  haltBeforeSwap=false
  await restart()
  assert.equal((await db.buybackCycle.findUniqueOrThrow({where:{id:cycle.id}})).state,'done')
  assert.equal((await db.buybackBudget.findUniqueOrThrow({where:{mint_wallet:{mint,wallet}}})).owedLamports.toString(),'0')
  const rows=await db.buybackRow.findMany({where:{cycleId:cycle.id},orderBy:{createdAt:'asc'}})
  assert.deepEqual(rows.map(r=>[r.action,r.lamports.toString(),r.tokenAmount.toString()]),[['swap','12345','9'],['burn','0','9']])

  let shouldFail=true
  const scheduler=createScheduler([{name:'fixture',everyMs:1,run:async()=>{if(shouldFail)throw new Error('fixture')}}],{backoffMs:2})
  const keeper=createKeeperRuntime({lease:{acquire:async()=>true,renew:async()=>true,release:async()=>{}},leaseMs:1000,tickMs:5,tick:()=>scheduler.tick(),successful:()=>!!scheduler.health.fixture.lastSuccessAt&&!scheduler.health.fixture.failedSince})
  const running=keeper.run()
  try {
    await pause(30); assert.equal(keeper.health.status,'degraded'); assert.ok(scheduler.health.fixture.retryAt)
    shouldFail=false; await pause(30); assert.equal(keeper.health.status,'ready'); assert.equal(scheduler.health.fixture.failedSince,null)
  } finally {await keeper.stop();await running}
  const signerPath = resolve(labDir, 'fixture-relayer.json')
  await writeFile(signerPath, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 })
  const checkPort = createServer()
  checkPort.listen(24623, '127.0.0.1')
  await once(checkPort, 'listening')
  await new Promise(resolve => checkPort.close(resolve))
  const noGateway = createServer(socket => socket.destroy())
  noGateway.listen(24624, '127.0.0.1')
  await once(noGateway, 'listening')
  const child = spawn(process.execPath, ['dist/keeper.js'], { windowsHide: true, stdio: 'ignore',
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: '24623',
      BRIDGE_PROGRAM_ID: mint, BRIDGE_RELAYER_KEYPAIR_FILE: signerPath, BRIDGE_RELAYER_INTERVAL_SECONDS: '1',
      GATEWAY_RPC_URL: 'http://127.0.0.1:24624', GATEWAY_INTERNAL_URL: 'http://127.0.0.1:24624', SOLANA_RPC_URL: 'http://127.0.0.1:24624' } })
  const stopped = once(child, 'exit')
  try {
    let health
    for (let n = 0; n < 160; n++) {
      const response = await fetch('http://127.0.0.1:24623/health').catch(() => null)
      if (response) {
        const snapshot = await response.json()
        if (snapshot.bridge?.status === 'degraded') { assert.equal(response.status, 503); health = snapshot; break }
      }
      if (child.exitCode !== null) throw new Error('Fixture keeper exited before serving health.')
      await pause(100)
    }
    assert.equal(health?.status, 'waiting')
    assert.ok(health.bridge.failedSince && health.bridge.retryAt)
    assert.equal(health.bridge.unpaidWithdrawals, 0)
  } finally { child.kill(); await stopped; await new Promise(resolve => noGateway.close(resolve)) }
  console.log('PASS persisted lab recovery, child isolation, finalized buyback retry across restart, single budget debit, degraded and recovered keeper')
} finally {await close(); await rm(labDir,{recursive:true,force:true})}
