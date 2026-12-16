import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require=createRequire(import.meta.url)
const api=(()=>{try{return require('../notification-ledger')}catch(e){if(e.code==='MODULE_NOT_FOUND')return {};throw e}})()
const scratch=path.join(process.env.LOCALAPPDATA || path.dirname(fileURLToPath(import.meta.url)), 'hermes/cache/scratch')
fs.mkdirSync(scratch,{recursive:true})
const root=fs.mkdtempSync(path.join(scratch,'notification-ledger-'))
after(()=>fs.rmSync(root,{recursive:true,force:true}))
const digest=value=>createHash('sha256').update(value).digest('hex')
function spy(base, writes) {
  return new Proxy(base, { get(target, prop) {
    if (prop === 'writeFileSync') return (fd, data, ...rest) => { writes.push(Buffer.byteLength(String(data))); return target.writeFileSync(fd, data, ...rest) }
    if (prop === 'renameSync') return () => { throw Error('whole-file replacement is forbidden') }
    const value = target[prop]
    return typeof value === 'function' ? value.bind(target) : value
  } })
}
test('P3-03: дедуп по уникальному ключу переживает повторное открытие, в файле только хэши',()=>{
  assert.equal(typeof api.createFileLedger,'function')
  fs.mkdirSync(root,{recursive:true})
  const file=path.join(root,'seen.log')
  fs.rmSync(file,{force:true})
  const a=api.createFileLedger(file)
  assert.equal(a.claim('["mm","a","c","m1"]'),true)
  assert.equal(a.claim('["mm","a","c","m1"]'),false,'тот же ключ — повтор')
  assert.equal(a.claim('["mm","a","c","m2"]'),true,'другой eventId — новый ключ')
  const b=api.createFileLedger(file)
  assert.equal(b.claim('["mm","a","c","m1"]'),false,'ключ помнится после reopen')
  assert.equal(b.claim('["mm","a","c","m2"]'),false)
  assert.equal(b.claim('["tg","a","c","m1"]'),true,'другой сервис — другой ключ')
  const saved=fs.readFileSync(file,'utf8')
  assert.ok(saved.startsWith(api.HEADER+'\n'))
  assert.ok(!saved.includes('"mm"') && !saved.includes('"c"'),'ни chatId, ни ключа в открытом виде')
  for (const line of saved.split('\n').slice(1)) if (line) assert.match(line,/^[a-f0-9]{64}$/)
})
test('P3-03: повреждённый или чужой журнал закрывается, а не молча чистится',()=>{
  assert.equal(typeof api.createFileLedger,'function')
  fs.mkdirSync(root,{recursive:true})
  const cases={
    'json.json':'{bad',
    'v1.json':JSON.stringify({version:1,seen:[digest('old')]}),
    'header.log':'wrong-header\n'+digest('x')+'\n',
    'line.log':api.HEADER+'\nnot-a-digest\n'
  }
  for (const [name,text] of Object.entries(cases)) {
    const file=path.join(root,name)
    fs.writeFileSync(file,text)
    assert.throws(()=>api.createFileLedger(file),/ledger unavailable/i,name)
  }
})
test('P3-03: запись не копирует историю — одна дозапись фиксированного размера',()=>{
  assert.equal(typeof api.createFileLedger,'function')
  const sizes=[]
  for (const count of [1,5000]) {
    const file=path.join(root,'scale-'+count+'.log')
    const lines=[api.HEADER]
    for (let i=0;i<count;i++) lines.push(digest('seed-'+count+'-'+i))
    fs.writeFileSync(file,lines.join('\n')+'\n')
    const writes=[]
    const ledger=api.createFileLedger(file,{fs:spy(fs,writes)})
    assert.equal(ledger.claim('new-'+count),true)
    assert.deepEqual(writes,[api.RECORD_BYTES],'ровно одна дозапись 64 hex + перевод строки')
    assert.equal(fs.readFileSync(file,'utf8').split('\n').filter(Boolean).length,count+2,'старые записи не переписаны')
    sizes.push(writes[0])
  }
  assert.deepEqual(sizes,[api.RECORD_BYTES,api.RECORD_BYTES],'размер записи не зависит от истории')
})
test('P3-03: сбой дозаписи не подтверждает ключ и не портит старый журнал',()=>{
  assert.equal(typeof api.createFileLedger,'function')
  const file=path.join(root,'fault.log')
  fs.rmSync(file,{force:true})
  assert.equal(api.createFileLedger(file).claim('one'),true)
  const before=fs.readFileSync(file,'utf8')
  const failing=new Proxy(fs,{ get(target,prop){
    if (prop==='writeFileSync') return ()=>{throw Error('fault')}
    const value=target[prop]
    return typeof value==='function'?value.bind(target):value
  }})
  const bad=api.createFileLedger(file,{fs:failing})
  assert.throws(()=>bad.claim('two'),/ledger unavailable/i)
  assert.equal(fs.readFileSync(file,'utf8'),before,'старый журнал не изменён')
  const again=api.createFileLedger(file)
  assert.equal(again.claim('two'),true,'неподтверждённый ключ можно записать снова')
})
test('P3-03: частичная дозапись откатывается к исходному размеру',()=>{
  const file=path.join(root,'partial.log')
  fs.rmSync(file,{force:true})
  assert.equal(api.createFileLedger(file).claim('one'),true)
  const before=fs.readFileSync(file,'utf8')
  const partial=new Proxy(fs,{ get(target,prop){
    if (prop==='writeFileSync') return (fd,data)=>{ target.writeSync(fd,String(data).slice(0,10)); throw Error('partial') }
    const value=target[prop]
    return typeof value==='function'?value.bind(target):value
  }})
  assert.throws(()=>api.createFileLedger(file,{fs:partial}).claim('two'),/ledger unavailable/i)
  assert.equal(fs.readFileSync(file,'utf8'),before,'частичная строка не осталась в журнале')
  assert.equal(api.createFileLedger(file).claim('two'),true,'ключ можно записать после отката')
})
test('P3-03: оборванный хвост отбрасывается, целая запись без перевода строки сохраняется',()=>{
  assert.equal(typeof api.createFileLedger,'function')
  const file=path.join(root,'torn.log')
  const known=digest('known')
  fs.writeFileSync(file,api.HEADER+'\n'+known+'\nab')
  const a=api.createFileLedger(file)
  assert.equal(fs.readFileSync(file,'utf8'),api.HEADER+'\n'+known+'\n','неполный хвост обрезан')
  assert.equal(a.claim('next'),true)
  assert.equal(fs.readFileSync(file,'utf8'),api.HEADER+'\n'+known+'\n'+digest('next')+'\n')
  const complete=path.join(root,'complete.log')
  fs.writeFileSync(complete,api.HEADER+'\n'+known)
  const b=api.createFileLedger(complete)
  assert.equal(b.claim('known'),false,'полный дайджест без \\n уже считается записанным')
  assert.equal(b.claim('third'),true)
  const lines=fs.readFileSync(complete,'utf8').split('\n')
  assert.deepEqual(lines,[api.HEADER,known,digest('third'),''])
})
