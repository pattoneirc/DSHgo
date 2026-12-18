const {test}=require('node:test');
const assert=require('node:assert/strict');

test('desktop CLI discovery prefers the runtime shipped with the actual executable',async()=>{
 const {resolveDshBin}=await import('./lib/runtime.js');
 const candidate='D:\\DSH With Spaces\\resources\\runtime\\cli\\bin\\dsh.cmd';
 const options={platform:'win32',executable:'D:\\DSH With Spaces\\DSH.exe',local:'C:\\Local',exists:p=>p===candidate};
 assert.equal(resolveDshBin(undefined,options),candidate);
 assert.equal(resolveDshBin('E:\\custom\\dsh.cmd',options),'E:\\custom\\dsh.cmd');
 assert.equal(resolveDshBin(undefined,{...options,exists:()=>false}),'dsh');
});
test('Serve retry backoff is bounded and does not hammer a permission failure every 30 seconds',async()=>{
 const {serveRetryDelay}=await import('./lib/runtime.js');
 assert.equal(serveRetryDelay(1),60000);
 assert.equal(serveRetryDelay(2),120000);
 assert.equal(serveRetryDelay(99),900000);
});
test('helper processes use the user-home node runtime, not the installed DSH executable',async()=>{
 const {resolveNodeBin}=await import('./lib/runtime.js');
 const node='C:\\Users\\me\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe';
 const opts={platform:'win32',env:{USERPROFILE:'C:\\Users\\me'},executable:'D:\\software\\dsh\\DeepSeek Harness.exe',exists:p=>p===node,readdir:()=>['dsh-primary-runtime']};
 assert.equal(resolveNodeBin(opts),node);
 assert.equal(resolveNodeBin({...opts,readdir:()=>{throw new Error('ENOENT')}}),opts.executable);
 assert.equal(resolveNodeBin({...opts,exists:p=>p==='E:\\custom\\node.exe',env:{...opts.env,DSH_PHONE_NODE_BIN:'E:\\custom\\node.exe'}}),'E:\\custom\\node.exe');
});
