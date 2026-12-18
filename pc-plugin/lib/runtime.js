import path from 'node:path';
import {existsSync,readdirSync} from 'node:fs';

export function resolveDshBin(configured,{executable=process.execPath,resources=process.resourcesPath,local=process.env.LOCALAPPDATA,exists=existsSync,platform=process.platform}={}){
  if(configured)return String(configured);
  const p=platform==='win32'?path.win32:path;
  const roots=[resources,p.join(p.dirname(executable),'resources')];
  if(local)roots.push(p.join(local,'Programs','DeepSeek Harness','resources'),p.join(local,'Programs','DeepSeekHarness','resources'));
  for(const root of roots.filter(Boolean)){
    const file=p.join(root,'runtime','cli','bin',platform==='win32'?'dsh.cmd':'dsh');
    if(exists(file))return file;
  }
  return 'dsh';
}

// Node runtime for our own helper processes (the bridge and the parent guard).
// It must NOT default to process.execPath: inside the DSH host that is the
// installed DeepSeek Harness.exe, and a child that keeps running that image
// locks the installation directory - the DSH updater then fails to swap in a
// new version (MoveFileExW -> Windows error 5, access denied).
// The user-home runtime copy (~/.dsh/dsh-runtimes/<runtime>/dependencies/node)
// lives outside the installation directory. Fall back to the current
// executable when no such copy exists (e.g. a plain-node dev launch).
export function resolveNodeBin({env=process.env,platform=process.platform,exists=existsSync,readdir=readdirSync,executable=process.execPath}={}){
  if(env.DSH_PHONE_NODE_BIN&&exists(env.DSH_PHONE_NODE_BIN))return env.DSH_PHONE_NODE_BIN;
  const p=platform==='win32'?path.win32:path;
  const home=env.DSH_HOME||(env.USERPROFILE||env.HOME?p.join(env.USERPROFILE||env.HOME,'.dsh'):'');
  const name=platform==='win32'?'node.exe':'node';
  if(home){
    const root=p.join(home,'dsh-runtimes');
    let entries=[];
    try{entries=readdir(root);}catch{}
    for(const entry of entries){
      const file=p.join(root,entry,'dependencies','node','bin',name);
      if(exists(file))return file;
    }
  }
  return executable;
}

export function serveRetryDelay(failures){return Math.min(15*60*1000,30000*2**Math.min(failures,5));}
