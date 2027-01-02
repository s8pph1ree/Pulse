const {execFileSync}=require('node:child_process')
const path=require('node:path')
const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe')
execFileSync(csc,['/nologo','/optimize+','/r:System.Management.dll','/out:RouteWatch.exe','RouteWatch.cs'],{cwd:__dirname,stdio:'inherit',windowsHide:true})
