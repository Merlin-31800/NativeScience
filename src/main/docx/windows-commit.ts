// Native Science DW-001, 2026-12-19. Windows NTFS conditional replacement.
// No user value is interpolated into code. The helper receives only paths,
// file identities and hashes via stdin. No document bytes or passwords.
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const transaction = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.Encoding]::UTF8
$p=ConvertFrom-Json -InputObject ([Console]::In.ReadLine())
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Security.Cryptography;
public static class DocCommit {
 [DllImport("KtmW32.dll",SetLastError=true)] static extern SafeFileHandle CreateTransaction(IntPtr a,IntPtr b,int c,int d,int e,int f,IntPtr g);
 [DllImport("KtmW32.dll",SetLastError=true)] static extern bool CommitTransaction(SafeFileHandle tx);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool MoveFileTransacted(string a,string b,IntPtr c,IntPtr d,int e,SafeFileHandle tx);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool DeleteFileTransacted(string a,SafeFileHandle tx);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFileTransacted(string path,uint access,int share,IntPtr sec,int mode,int flags,IntPtr template,SafeFileHandle tx,IntPtr version,IntPtr extra);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string path,uint access,int share,IntPtr sec,int mode,int flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h,[Out] uint[] info);
 static void Check(bool ok) {
   if(!ok) throw new IOException("WIN"+Marshal.GetLastWin32Error());
 }
 static void Verify(SafeFileHandle h,string id,bool dir) {
   Check(!h.IsInvalid);
   uint[] info=new uint[13];
   Check(GetFileInformationByHandle(h,info));
   string actual=info[7].ToString()+"-"+(((ulong)info[11]<<32)|info[12]).ToString();
   if(actual!=id || (info[0]&1024)!=0 || (!dir && info[10]!=1)) throw new IOException("STALE");
 }
 static void VerifyFile(string path,string id,string hash,SafeFileHandle tx) {
   using(var h=CreateFileTransacted(path,0x80000000,1,IntPtr.Zero,3,0x200000,IntPtr.Zero,tx,IntPtr.Zero,IntPtr.Zero)) {
     Verify(h,id,false);
     using(var stream=new FileStream(h,FileAccess.Read))
     using(var sha=SHA256.Create()) {
       if(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant()!=hash)
         throw new IOException("STALE");
     }
   }
 }
 public static void Run(string dir,string parent,string tmp,string tmpId,string hash,string target,string oldId,string oldHash) {
   using(var pin=CreateFile(dir,0,3,IntPtr.Zero,3,0x2200000,IntPtr.Zero))
   using(var tx=CreateTransaction(IntPtr.Zero,IntPtr.Zero,0,0,0,15000,IntPtr.Zero)) {
     Verify(pin,parent,true);
     Check(!tx.IsInvalid);
     // Move first within the uncommitted transaction. A racing replacement
     // must pass verification as the actual displaced file or we roll back.
     if(!String.IsNullOrEmpty(oldId)) {
       string prior=tmp+".prior";
       Check(MoveFileTransacted(target,prior,IntPtr.Zero,IntPtr.Zero,0,tx));
       VerifyFile(prior,oldId,oldHash,tx);
       Check(DeleteFileTransacted(prior,tx));
     }
     Check(MoveFileTransacted(tmp,target,IntPtr.Zero,IntPtr.Zero,0,tx));
     VerifyFile(target,tmpId,hash,tx);
     Console.WriteLine("READY");
     if(Console.ReadLine()!="commit") throw new IOException("CANCELED");
     Check(CommitTransaction(tx));
   }
 }
}
'@
try {
 [DocCommit]::Run($p.dir,$p.parent,$p.tmp,$p.tmpId,$p.hash,$p.target,$p.oldId,$p.oldHash)
 [Console]::Write('OK')
} catch {
 [Console]::Write($_.Exception.GetBaseException().Message)
 exit 1
}
`

export async function commitWindows(input:{dir:string;parent:string;tmp:string;tmpId:string;hash:string;target:string;oldId?:string;oldHash?:string},guard:()=>void):Promise<void> {
 const child=spawn(join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoLogo','-NoProfile','-NonInteractive','-Command',transaction],
  {windowsHide:true,stdio:'pipe'})
 return new Promise<void>((done,reject)=>{
  let out='',denied:unknown,accepted=false
  const timeout=setTimeout(()=>{child.kill()},30000)
  child.on('error',()=>{clearTimeout(timeout);reject(new Error('IO_FAILED'))})
  child.stderr.resume()
  child.stdin.on('error',()=>{})
  child.stdout.setEncoding('utf8').on('data',s=>{
   out+=s
   if(!accepted && /^READY\r?\n/.test(out)){
    out=out.replace(/^READY\r?\n/,'')
    try{guard();accepted=true;child.stdin.end('commit\n')}
    catch(err){denied=err;child.stdin.end('abort\n')}
   }
  })
  child.on('close',status=>{
   clearTimeout(timeout)
   if(denied)return reject(denied)
   out=out.trim()
   if(status===0&&accepted&&out==='OK')return done()
   const code=out==='STALE'||/^WIN(2|3|80|183)$/.test(out)?'EXTERNAL_MODIFIED'
    :/^WIN(5|32|33|6800)$/.test(out)?'FILE_BUSY':out==='WIN112'?'NO_SPACE'
    :accepted?'OUTCOME_UNKNOWN':'IO_FAILED'
   reject(Object.assign(new Error(code),{code,detail:/^WIN\d+$/.test(out)?out:undefined}))
  })
  child.stdin.write(JSON.stringify(input)+'\n')
 })
}
