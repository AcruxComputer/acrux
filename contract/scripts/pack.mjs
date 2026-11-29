import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = new URL('../package.json', import.meta.url)
const pkg = JSON.parse(readFileSync(manifest,'utf8'))
const parts = pkg.version.split('.').map(Number)
pkg.version = `${parts[0]}.${parts[1]}.${parts[2]+1}`
writeFileSync(manifest, JSON.stringify(pkg,null,2)+'\n')
writeFileSync(new URL('../src/version.ts',import.meta.url), `export const CONTRACT_VERSION = '${pkg.version}'\n`)
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
function run(args) {
 const r=spawnSync(npm,args,{cwd:root,stdio:'inherit',shell:process.platform === 'win32'})
 if(r.status!==0) process.exit(r.status??1)
}
run(['run','build'])
mkdirSync(new URL('../../dist-pack/',import.meta.url),{recursive:true})
run(['pack','--pack-destination','../dist-pack'])