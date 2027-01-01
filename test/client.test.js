import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const source=readFileSync(new URL('../client.js',import.meta.url),'utf8')
const tick=()=>new Promise(resolve=>setImmediate(resolve))
const scene=w=>({width:w,height:600,background:'#ffffff',layers:[]})
const response=(value,status=200)=>({ok:status<400,status,json:async()=>value})

// 通过 DSH 的模块入口执行真实面板逻辑，用受控的 fetch 和时钟重排事件。
// 只在测试副本中暴露闭包。此替身不模拟 React DOM 布局及并发渲染。
async function mount() {
  const effects=[], jobs=[], timers=new Map(), intervals=[]
  let panel, plugin, id=0
  const win={__ModuleLoader__:{load:o=>{plugin=o}},addEventListener(){},removeEventListener(){},confirm:()=>true}
  const react={
    memo:f=>f,useMemo:f=>f(),useCallback:f=>f,useRef:current=>({current}),
    useState:v=>[typeof v==='function'?v():v,()=>{}],
    useEffect:f=>effects.push(f),createElement:(tag,props,...children)=>({tag,props,children})
  }
  const sandbox={window:win,URL,Blob,console,structuredClone,
    document:{baseURI:'https://example.invalid/',addEventListener(){},removeEventListener(){}},
    setTimeout:(cb,ms)=>{timers.set(++id,{cb,ms});return id},clearTimeout:key=>timers.delete(key),
    setInterval:cb=>intervals.push(cb),clearInterval(){},
    fetch:async (_,req)=>{
      const data=JSON.parse(req.body)
      if(data.action==='list_sessions')return response({ok:true,sessions:[{id:'A'},{id:'B'}]})
      return new Promise((resolve,reject)=>jobs.push({data,resolve:(v,status)=>resolve(response(v,status)),reject}))
    }}
  const marker="return h('div', { className: 'sk-root'"
  const inject=`window.ui={shared,flushSave,ensureSaved,sendToModel,flushBeforeLeave,updateDoc,docRef,revRef,dirtyRef,sessionRef,
    get blocked(){return typeof blockedRef==='undefined' ? '' : blockedRef.current},
    reload:()=>reloadLatest(),pathCoords,size:d=>pngSize(d)};\n      `
  vm.runInNewContext(source.replace(marker,inject+marker),sandbox,{timeout:2000})
  plugin.factory(()=>react).apply({get:()=>null,slots:{inject:(_,cb)=>cb(),register:(spec,fn)=>{if(spec.name==='main')panel=fn}}})
  panel({useSessions:()=>({A:{retainedBy:{mainView:1}}})})
  for(const f of effects) f()
  assert.equal(jobs[0].data.action,'get')
  jobs.shift().resolve({ok:true,rev:4,doc:scene(800)})
  await tick()
  const ui=win.ui
  return {ui,jobs,timers,poll:intervals[0],edit:w=>ui.updateDoc(d=>({...d,width:w}))}
}
test('发送在途时继续编辑，迟到的确认不能清除下一笔',async()=>{
  const {ui,jobs,edit}=await mount()
  edit(810)
  const sent=ui.sendToModel()
  edit(820)
  jobs.shift().resolve({ok:true,rev:5,doc:scene(810)})
  await sent
  assert.equal(ui.dirtyRef.current,true)
  const saved=ui.ensureSaved()
  assert.equal(jobs[0].data.baseRev,5)
  assert.equal(jobs[0].data.doc.width,820)
  jobs.shift().resolve({ok:true,rev:6})
  assert.equal(await saved,true)
  assert.equal(ui.dirtyRef.current,false)
})
test('发送等待已开始的保存，不并发提交旧版本',async()=>{
  const {ui,jobs,edit}=await mount()
  edit(810)
  const save=ui.flushSave()
  edit(820)
  const sent=ui.sendToModel()
  assert.equal(jobs.length,1)
  jobs.shift().resolve({ok:true,rev:5})
  await save
  await tick()
  assert.equal(jobs[0].data.action,'send')
  assert.equal(jobs[0].data.baseRev,5)
  jobs.shift().resolve({ok:true,rev:6,doc:scene(820)})
  await sent
  assert.equal(ui.revRef.current,6)
})
test('更早发起的轮询不可倒退已确认版本',async()=>{
  const {ui,jobs,poll,edit}=await mount()
  poll()
  const slow=jobs.shift()
  edit(850)
  const saved=ui.flushSave()
  jobs.shift().resolve({ok:true,rev:6})
  await saved
  slow.resolve({ok:true,rev:5,doc:scene(820)})
  await tick()
  assert.equal(ui.revRef.current,6)
  assert.equal(ui.docRef.current.width,850)
})
test('保存冲突后不再重试、切换或覆盖，确认后才载入最新版本',async()=>{
  const {ui,jobs,edit}=await mount()
  edit(810)
  const save=ui.flushSave()
  jobs.shift().resolve({ok:false,conflict:true,message:'冲突'},409)
  assert.equal(await save,false)
  assert.equal(ui.blocked,'冲突')
  ui.shared.setSessionId('B')
  await tick()
  assert.equal(ui.sessionRef.current,'A')
  assert.equal(ui.docRef.current.width,810)
  assert.equal(jobs.length,0)
  const reload=ui.reload()
  jobs.shift().resolve({ok:true,doc:scene(920),rev:6})
  await reload
  assert.equal(ui.docRef.current.width,920)
  assert.equal(ui.blocked,'')
})
test('切换会话等待最后一笔落盘，再清空旧画布',async()=>{
  const {ui,jobs,edit}=await mount()
  edit(850)
  const task=ui.flushSave()
  edit(880)
  ui.shared.setSessionId('B')
  assert.equal(ui.sessionRef.current,'A')
  jobs.shift().resolve({ok:true,rev:5})
  await task
  await tick()
  assert.equal(jobs[0].data.doc.width,880)
  assert.equal(jobs[0].data.sessionId,'A')
  jobs.shift().resolve({ok:true,rev:6})
  await tick()
  assert.equal(ui.sessionRef.current,'B')
  assert.equal(ui.docRef.current,null)
})
test('网络异常只重试保存，不自动重发消息',async()=>{
  const {ui,jobs,edit,timers}=await mount()
  edit(850)
  const task=ui.sendToModel()
  jobs.shift().reject(Error('connection lost'))
  await task
  const retry=[...timers.values()].find(job=>job.ms===600)
  assert.ok(retry)
  retry.cb()
  assert.equal(jobs[0].data.action,'save')
  jobs.shift().resolve({ok:true,rev:5})
  await tick()
})
test('合并回包和本地连续编辑相遇时不能盲目推进版本',async()=>{
  const {ui,jobs,edit}=await mount()
  edit(860)
  const task=ui.flushSave()
  edit(870)
  jobs.shift().resolve({ok:true,rev:8,merged:true,doc:{...scene(860),height:740}})
  assert.equal(await task,false)
  assert.ok(ui.blocked)
  assert.equal(ui.docRef.current.width,870)
  assert.equal(ui.revRef.current,4)
})
test('关闭路径后相对移动以子路径起点为基准',async()=>{
  const {ui}=await mount()
  const pts=ui.pathCoords('M10 20 L30 40 Z m5 7')
  assert.equal(pts.at(-1).x,15)
  assert.equal(pts.at(-1).y,27)
})
test('PNG 保留常规 2 倍倍率，同时限制边长和像素总量',async()=>{
  const {ui}=await mount()
  assert.equal(ui.size(scene(800)).width,1600)
  for (const width of [100,1234,9000,20000]) for (const height of [100,1280,20000]) {
    const s=ui.size({width,height})
    assert.ok(s.width<=8192 && s.height<=8192 && s.width*s.height<=16000000)
  }
})
