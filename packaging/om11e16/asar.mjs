import {stageRuntimePayload} from '../../scripts/package-desktop.mjs'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const fromDesktop=createRequire(new URL('../../desktop-app/package.json',import.meta.url))
const {createPackage,extractFile}=createRequire(fromDesktop.resolve('@electron/packager'))('@electron/asar')
const [src,dest]=process.argv.slice(2)
const {stagedFiles}=await stageRuntimePayload(src)
await createPackage(src,dest)
for(const name of stagedFiles)assert.ok(readFileSync(join(src,name)).equals(extractFile(dest,name)),name)
const hash=createHash('sha256').update(readFileSync(dest)).digest('hex')
console.log('ASAR',hash,stagedFiles.length,'archivos')
assert.equal(hash,'79ac8db197ca02f81f148fa8050283992ee9114b0250087d898ee0b2f8712987','El artefacto se aparta de RC.8 R3 validada')
