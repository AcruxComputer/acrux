import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { toBufferLE, toBufferBE, toBigIntLE, toBigIntBE } from 'bigint-buffer'
import { u64, u128, u192, u256, u64be, u128be, u192be, u256be } from '@solana/buffer-layout-utils'

const require = createRequire(import.meta.url)
const layoutRequire = createRequire(require.resolve('@solana/buffer-layout-utils'))
assert.equal(require.resolve('bigint-buffer'), layoutRequire.resolve('bigint-buffer'))
const dir = dirname(require.resolve('bigint-buffer'))
assert.deepEqual(readFileSync(require.resolve('bigint-buffer')), readFileSync(new URL('../vendor/bigint-buffer-js/index.cjs', import.meta.url)))
assert.equal(readdirSync(dir).some(name => /binding|\.node$|\.gyp$/.test(name)), false)
for (const [bytes, little, big] of [[8,u64,u64be],[16,u128,u128be],[24,u192,u192be],[32,u256,u256be]]) {
  for (const value of [0n,1n,0x102n,(1n << BigInt(bytes * 8 - 1)),(1n << BigInt(bytes * 8)) - 1n]) {
    const expected = Buffer.from(value.toString(16).padStart(bytes * 2, '0'), 'hex')
    assert.deepEqual(toBufferBE(value,bytes),expected)
    assert.deepEqual(toBufferLE(value,bytes),Buffer.from(expected).reverse())
    assert.equal(toBigIntBE(expected),value)
    assert.equal(toBigIntLE(Buffer.from(expected).reverse()),value)
    for (const [layout, encoded] of [[little(),toBufferLE(value,bytes)], [big(),expected]]) {
      const storage=Buffer.alloc(bytes+2,254)
      layout.encode(value,storage,1)
      assert.deepEqual(storage.subarray(1,-1),encoded)
      assert.equal(layout.decode(storage,1),value)
      assert.equal(storage[0],254)
      assert.equal(storage.at(-1),254)
    }
  }
}
assert.equal(toBigIntLE(Buffer.alloc(0)),0n)
assert.equal(toBigIntBE(Buffer.alloc(0)),0n)
console.log('PASS pure JavaScript CJS/ESM bindings, four SPL unsigned widths in both byte orders, 20 boundary cases')
