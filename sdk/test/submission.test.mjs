import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js'
import { externalBlockSlot } from '@acrux/contract/fixtures'
import * as sdk from '../dist/index.js'

const payer = Keypair.generate()
const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58() })
  .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }))
tx.sign(payer)

function client(t, submit) {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { method, params, id } = JSON.parse(init.body)
    const reads = { getRecentSlots: [externalBlockSlot], getCurrentWindow: externalBlockSlot.window, getSchedule: [] }
    const result = method in reads ? reads[method] : await submit(params)
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  return sdk.connect('http://127.0.0.1:24910')
}

test('two acknowledged fragments finish the send while the third receipt is pending', async t => {
  let release
  const lastReceipt = new Promise(resolve => { release = resolve })
  const attempts = []
  const gateway = client(t, async fragment => {
    attempts.push(fragment.index)
    if (fragment.index === 2) await lastReceipt
    return { accepted: true, id: fragment.header.id, targetSlot: fragment.header.targetSlot }
  })
  let admitted = false
  const send = gateway.send(tx, { n: 3, t: 2, signer: payer }).then(() => { admitted = true })
  try {
    await setImmediate()
    assert.deepEqual(attempts, [0, 1, 2])
    assert.equal(admitted, true)
  } finally {
    release()
    await send
  }
})

test('a receipt must identify the submitted transaction', async t => {
  const gateway = client(t, async ({ header }) => ({ accepted: true, id: '0'.repeat(64), targetSlot: header.targetSlot }))
  await assert.rejects(gateway.send(tx), error => error.code === 'NET_UNAVAILABLE' && error.id !== '0'.repeat(64))
})

for (const threshold of [1, 2]) {
  test(`lost submission receipts preserve the original transaction ID for t=${threshold}`, async t => {
    const received = []
    const gateway = client(t, async message => {
      received.push(message)
      throw new Error('Response interrupted')
    })
    const error = await gateway.send(tx, { n: threshold, t: threshold, signer: payer }).catch(e => e)
    assert.ok(error instanceof sdk.AcruxError)
    assert.equal(error.id, received[0].header.id)
    assert.equal(error.targetSlot, received[0].header.targetSlot)
    assert.equal(error.code, 'NET_UNAVAILABLE')
    assert.ok(error instanceof sdk.AcruxSubmissionError)
    if (threshold === 2) {
      for (const index of [0, 1]) {
        const group = received.filter(message => message.index === index)
        assert.equal(group.length, 2)
        assert.deepEqual(group[0], group[1])
      }
    }
  })
}
