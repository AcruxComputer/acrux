import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// Pass the installed package entry to exercise the archive in a clean consumer.
const entry = process.argv[2] ? pathToFileURL(process.argv[2]) : new URL('../dist/index.js', import.meta.url)
const { connect } = await import(entry)
const require = createRequire(entry)
const { externalBlockSlot, lanesActivatedSlot, externalBlockTransaction } = await import(new URL('./dist/fixtures.js', pathToFileURL(require.resolve('@acrux/contract/openapi.json'))))
const vector = JSON.parse(readFileSync(new URL('./vectors/rust-2-of-2.json', import.meta.url)))
let submitted
let failRead = false
globalThis.WebSocket = class {
  constructor() { queueMicrotask(() => this.onopen()) }
  send() {}
  close() {}
}
globalThis.fetch = async (_url, init) => {
  const { method, params, id } = JSON.parse(init.body)
  let result
  switch (method) {
    case 'getRecentSlots': result = [externalBlockSlot]; break
    case 'getCurrentWindow': result = externalBlockSlot.window; break
    case 'getSchedule': result = [lanesActivatedSlot.window]; break
    case 'submitTransaction': submitted = params; result = { id: params.header.id, accepted: true, targetSlot: params.header.targetSlot }; break
    case 'getTransaction':
      if (failRead) throw new Error('Fixture read interrupted')
      result = { ...externalBlockTransaction, header: submitted.header }; break
    default: throw new Error('Unexpected fixture request')
  }
  return Response.json({ jsonrpc: '2.0', id, result })
}
const client = connect('http://127.0.0.1:32000')
const sent = await client.send(Buffer.from(vector.plain.transaction, 'base64'))
assert.equal(submitted.header.id, sent.id)
const trail = []
for await (const update of client.tx.follow(sent.id)) trail.push(update.state)
assert.deepEqual(trail, ['finalized'])
failRead = true
await assert.rejects(client.tx.follow(sent.id).next(), /reconcile/i)
console.log('PASS standalone send with current proposer metadata, terminal follow and explicit initial read error')
