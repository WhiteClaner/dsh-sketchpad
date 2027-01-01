import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

const layers = () => [
  {id:'a', name:'椅子', x:23, y:40, rotation:33, scaleX:2, opacity:0.5, visible:false,
    shapes:[{id:'s',type:'rect',width:77},{id:'k',type:'circle'}]},
  {id:'b',name:'桌子',shapes:[]}
]
async function board(t, init=layers()) {
  const cwd = await fs.mkdtemp(path.resolve('.test-'))
  t.after(()=>fs.rm(cwd,{recursive:true, force:true}))
  const id = randomUUID()
  let tool, route
  const agent={id,session:{header:{cwd}},followup(){}}
  const services={
    tools:{register(x){tool=x}},
    agents:new Map([[id,agent]]),
    webServer:{register(x){route=x}}
  }
  const ctx={get:k=>services[k],inject:(_,f)=>f(ctx),effect:f=>f()}
  apply(ctx)
  const run=(args,caller=agent)=>tool.execute(args,{agent:caller})
  async function post(action, fields={}) {
    const req=Readable.from([Buffer.from(JSON.stringify({action,sessionId:id,...fields}))])
    req.method='POST'
    let status,result
    await route.handler(req,{writeHead(code){status=code},end(body){result=JSON.parse(body)}})
    return {status,...result}
  }
  if(init) assert.equal((await run({action:'draw',layers:init})).ok,true)
  const get=()=>post('get')
  const save=({doc,rev})=>post('save',{doc,baseRev:rev})
  return {get,save,post,agent,run,cwd,route,tool}
}

test('只更新一个零件时保留图层属性与兄弟零件',async t=>{
  const {get,run}=await board(t)
  const old=await get()
  old.doc.layers[0].shapes[0].dx=9
  await run({action:'upsert_layer',mergeShapes:true,layer:{id:'a',shapes:[{id:'s',dx:9}]}})
  assert.deepEqual((await get()).doc,old.doc)
})
test('显式新 ID 可同名，名称歧义时拒绝删除',async t=>{
  const {get,run}=await board(t)
  await run({action:'upsert_layer',layer:{id:'c',name:'椅子',shapes:[]}})
  assert.equal((await get()).doc.layers.length,3)
  assert.equal((await run({action:'remove_layer',layerId:'椅子'})).ok,false)
})
test('局部更新不能吞掉背景、层序和同层不同字段的用户 Diff',async t=>{
  const {get,run,save}=await board(t)
  const a=await get()
  a.doc.background='#112233'
  a.doc.layers[0].x=45
  a.doc.layers.reverse()
  await save(a)
  await run({action:'upsert_layer',layer:{id:'a',name:'椅子',y:80}})
  const {diff}=await get()
  for(const keyword of ['背景色','叠放顺序','平移']) assert.ok(diff.text.includes(keyword),keyword)
  assert.ok(!diff.text.includes('Δy=40'))
})
test('客户端改层序、画布和零件，模型同时改同层另一个字段',async t=>{
  const {get,save,run}=await board(t)
  const a=await get()
  a.doc.width=999
  a.doc.layers[0].shapes[0].width=98
  a.doc.layers.reverse()
  await run({action:'upsert_layer',layer:{id:'a',name:'椅子',y:72}})
  const r=await save(a)
  assert.equal(r.ok,true)
  a.doc.layers[1].y=72
  assert.deepEqual(r.doc,a.doc)
})
test('同字段并发冲突应当拒绝整次提交且不改版本',async t=>{
  const {get,save}=await board(t)
  const a=await get(), b=structuredClone(a)
  a.doc.layers[0].x=30
  b.doc.layers[0].x=31
  const v=await save(a)
  const r=await save(b)
  assert.equal(r.status,409)
  assert.equal((await get()).rev,v.rev)
  assert.deepEqual((await get()).doc,a.doc)
})
test('基线缺失禁止复活已删除图层',async t=>{
  const {get,save,run}=await board(t)
  const a=await get()
  await run({action:'remove_layer',layerId:'a'})
  assert.equal((await save({...a,rev:0})).status,409)
  assert.deepEqual((await get()).doc.layers.map(l=>l.id),['b'])
})
test('模型读取后客户端增量轮询收到已更新的 Diff',async t=>{
  const {get,save,run,post}=await board(t)
  const a=await get()
  a.doc.width=975
  const v=await save(a)
  assert.ok((await run({action:'read'})).userChanges)
  const r=await post('get',{knownRev:v.rev})
  assert.equal(r.diff?.isEmpty,true)
  assert.equal((await post('get',{knownRev:r.rev})).unchanged,true)
})
test('精简读回再绘制保留零端点、非默认颜色与小数',async t=>{
  const {get,run}=await board(t,[{name:'线',x:1.25,shapes:[
    {type:'line',x2:0,y2:0,x1:10.25},{type:'text',stroke:'#2f3640',fill:'#dbeafe'}]}])
  const a=await get()
  const info=await run({action:'read',includeShapes:true})
  await run({action:'draw',...JSON.parse(info.sceneJson)})
  assert.deepEqual((await get()).doc,a.doc)
})
test('超容量时拒绝写入，不静默截断',async t=>{
  const {get,save,run}=await board(t)
  const a=await get()
  const many=Array.from({length:201},(_,i)=>({name:String(i),shapes:[]}))
  assert.equal((await run({action:'draw',layers:many})).ok,false)
  a.doc.layers=many
  assert.equal((await save(a)).status,422)
  assert.equal((await get()).rev,a.rev)
})
test('发送前 JSON 与 SVG 已刷新，提交失败仍保留用户差异',async t=>{
  const {get,post,agent}=await board(t)
  const a=await get()
  a.doc.width=1111
  let disk
  agent.followup=()=>{disk=Promise.all([fs.readFile(a.paths.json,'utf8'),fs.readFile(a.paths.svg,'utf8')]);throw Error('busy')}
  const r=await post('send',{doc:a.doc,baseRev:a.rev})
  assert.equal(r.ok,false)
  assert.equal((await get()).diff.isEmpty,false)
  const [j,s]=await disk
  assert.equal(JSON.parse(j).doc.width,1111)
  assert.match(s,/width="1111"/)
})
test('两个并发保存分别确认自己的版本和文档',async t=>{
  const {get,save}=await board(t)
  const a=await get(), b=structuredClone(a)
  a.doc.layers[0].x=41
  b.doc.layers[1].x=52
  const results=await Promise.all([save(a),save(b)])
  assert.deepEqual(results.map(r=>r.rev).sort(),[a.rev+1,a.rev+2])
  assert.deepEqual((await get()).doc.layers.map(l=>l.x),[41,52])
})
test('子代理共享画板且 HTTP 路由要求认证',async t=>{
  const {route,agent,run,get}=await board(t)
  assert.equal(route.auth,'required')
  const child={id:'child',session:{header:{origin:'subagent',parentSession:agent.id}}}
  await run({action:'upsert_layer',layer:{name:'杯子'}},child)
  assert.equal((await get()).doc.layers.length,3)
})
test('磁盘写入失败保持提交前版本，恢复后允许原版本重试',async t=>{
  const {get,save}=await board(t)
  const a=await get()
  await fs.rename(a.paths.dir,a.paths.dir+'-bak')
  await fs.writeFile(a.paths.dir,'blocked')
  a.doc.width=1010
  const fail=await save(a)
  assert.equal(fail.status,503)
  assert.equal((await get()).doc.width,800)
  assert.equal((await get()).rev,a.rev)
  await fs.unlink(a.paths.dir)
  await fs.rename(a.paths.dir+'-bak',a.paths.dir)
  assert.equal((await save(a)).ok,true)
})
test('损坏的旧草稿不被空画布覆盖，修复文件后可重载',async t=>{
  const {cwd,agent,run,get}=await board(t,null)
  const dir=path.join(cwd,'.dsh-sketch')
  await fs.mkdir(dir)
  const legacy=path.join(dir,agent.id+'.json')
  await fs.writeFile(legacy,'{"')
  assert.equal((await get()).status,503)
  assert.equal((await run({action:'clear'})).ok,false)
  assert.deepEqual(await fs.readdir(dir),[agent.id+'.json'])
  await fs.writeFile(legacy,JSON.stringify({doc:{layers:layers()},rev:22}))
  assert.equal((await get()).rev,22)
})
test('异步投递拒绝保留差异，重试成功才确认基线',async t=>{
  const {get,post,agent}=await board(t)
  const a=await get()
  a.doc.width=1060
  agent.followup=async()=>{throw Error('queue full')}
  const failed=await post('send',{doc:a.doc,baseRev:a.rev})
  assert.equal(failed.status,502)
  assert.equal((await get()).diff.isEmpty,false)
  const messages=[]
  agent.followup=async message=>messages.push(message)
  const success=await post('send',{doc:a.doc,baseRev:failed.rev})
  assert.equal(success.ok,true)
  assert.equal(messages.length,1)
  assert.match(messages[0].content[0].text,/1060/)
  assert.equal((await get()).diff.isEmpty,true)
  const saved=JSON.parse(await fs.readFile(a.paths.json,'utf8'))
  assert.deepEqual(saved.baseline,saved.doc)
  assert.equal(saved.rev,success.rev)
})
test('两个窗口分别添加零件和修改属性时按锚点保留新顺序',async t=>{
  const {get,save}=await board(t)
  const a=await get(), b=structuredClone(a)
  a.doc.layers[0].shapes.splice(1,0,{id:'c',type:'line'})
  b.doc.layers[0].shapes.push({id:'d',type:'rect'})
  b.doc.layers[0].shapes[0].dx=10
  await save(a)
  const result=await save(b)
  assert.deepEqual(result.doc.layers[0].shapes.map(s=>s.id),['s','c','k','d'])
  assert.equal(result.doc.layers[0].shapes[0].dx,10)
})
test('删除与另一个窗口的修改冲突时保留已提交版本',async t=>{
  const {get,save}=await board(t)
  const a=await get(), b=structuredClone(a)
  a.doc.layers.splice(0,1)
  b.doc.layers[0].x=993
  await save(a)
  assert.equal((await save(b)).status,409)
  assert.deepEqual((await get()).doc,a.doc)
})
test('分歧的图层重排不强制覆盖',async t=>{
  const {get,save}=await board(t,[...layers(),{id:'z',name:'Z',shapes:[]}])
  const a=await get(), b=structuredClone(a)
  a.doc.layers.reverse()
  b.doc.layers.push(b.doc.layers.shift())
  await save(a)
  assert.equal((await save(b)).status,409)
})
test('同一个零件的局部补丁保留用户未发的颜色差异',async t=>{
  const {get,save,run}=await board(t)
  const a=await get()
  a.doc.layers[0].shapes[0].fill='#abcabc'
  await save(a)
  await run({action:'upsert_layer',mergeShapes:true,layer:{id:'a',shapes:[{id:'s',dx:7}]}})
  const {diff}=await get()
  assert.match(diff.text,/#abcabc/)
  assert.doesNotMatch(diff.text,/自身平移/)
})
test('路径闭合后相对移动的支点，超长路径和文本拒绝写入',async t=>{
  const {get,run}=await board(t,null)
  const draw=shape=>run({action:'draw',layers:[{name:'路径',shapes:[shape]}]})
  assert.equal((await draw({type:'path',d:'M10 20 L30 40 Z m5 7'})).ok,true)
  const a=await get()
  assert.equal(a.doc.layers[0].pivotX,20)
  assert.equal(a.doc.layers[0].pivotY,30)
  assert.equal((await draw({type:'path',d:'M'.repeat(200001)})).ok,false)
  assert.equal((await draw({type:'text',text:'a'.repeat(5001)})).ok,false)
  assert.equal((await get()).rev,a.rev)
})
test('自动保存只写 JSON，显式 SVG 导出转义文字并保持分层',async t=>{
  const {post,get,save}=await board(t)
  const a=await get()
  a.doc.layers[1].shapes.push({type:'text',id:'new',text:'左<右 & 右>左'})
  await save(a)
  assert.doesNotMatch(await fs.readFile(a.paths.svg,'utf8'),/左/)
  const result=await post('export_svg')
  assert.match(result.svg,/inkscape:groupmode="layer"/)
  assert.match(result.svg,/左&lt;右 &amp; 右&gt;左/)
  assert.equal(await fs.readFile(result.path,'utf8'),result.svg)
})
test('24 份历史快照淘汰基线后，旧请求不能改变当前版本',async t=>{
  const {get,save}=await board(t,Array.from({length:11},(_,i)=>({id:String(i),name:String(i)})))
  const a=await get(), b=structuredClone(a)
  for(let i=0;i<24;i++){
    b.doc.width++
    const result=await save(b)
    assert.equal(result.ok,true)
    b.rev=result.rev
  }
  assert.equal((await save(a)).status,409)
  assert.equal((await get()).doc.width,824)
})
test('用户删除后，模型以原 ID 重建图层不会抛错或重复',async t=>{
  const {get,save,run}=await board(t)
  const a=await get()
  a.doc.layers.shift()
  await save(a)
  const r=await run({action:'upsert_layer',mergeShapes:true,layer:{id:'a',name:'新椅子',shapes:[{id:'s',type:'line'}]}})
  assert.equal(r.ok,true)
  assert.deepEqual((await get()).doc.layers.map(l=>l.id),['b','a'])
  assert.equal((await get()).diff.isEmpty,true)
})
test('重复 ID 的零件补丁应拒绝，不能只确认最后一个字段',async t=>{
  const {get,run}=await board(t)
  const a=await get()
  const r=await run({action:'upsert_layer',mergeShapes:true,layer:{id:'a',shapes:[{id:'s',dx:3},{id:'s',dy:1}]}})
  assert.equal(r.ok,false)
  assert.deepEqual((await get()).doc,a.doc)
})
