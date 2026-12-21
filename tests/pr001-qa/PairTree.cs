using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Threading;
using System.Globalization;
using System.Text;

public static class PairSampler300 {
 [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int info,IntPtr ptr,int len,out int size);
 [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long ticks);
 [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle,out long kernel,out long user);
 [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx([In,Out]long[] info);
 [DllImport("psapi.dll")] static extern bool GetProcessMemoryInfo(IntPtr proc,[In,Out]long[] mem,int len);
 const int capacity=16*1024*1024;
 static readonly IntPtr buffer=Marshal.AllocHGlobal(capacity);
 static double Now(){long n;GetSystemTimePreciseAsFileTime(out n);return (n-116444736000000000L)/10000.0;}
 static string N(double d){return d.ToString("F4",CultureInfo.InvariantCulture);}
 class Row {
   public int pid,parent;
   public long birth,ws,priv;
   public string name;
   public string key {get{return pid+"@"+birth;}}
 }
 static List<Row> Read(out double start,out double end){
   int size;start=Now();
   int rc=NtQuerySystemInformation(5,buffer,capacity,out size);
   end=Now();
   if(rc!=0||size<256)throw new Exception("NtQuery "+rc);
   List<Row> list=new List<Row>();
   for(int i=0;i+255<size;){
     IntPtr p=IntPtr.Add(buffer,i);
     int step=Marshal.ReadInt32(p);
     short len=Marshal.ReadInt16(p,56);
     Row r=new Row();
     r.pid=Marshal.ReadInt32(p,80);r.parent=Marshal.ReadInt32(p,88);
     r.birth=Marshal.ReadInt64(p,32);r.ws=Marshal.ReadInt64(p,144);r.priv=Marshal.ReadInt64(p,200);
     r.name=len>0?Marshal.PtrToStringUni(Marshal.ReadIntPtr(p,64),len/2):"";
     list.Add(r);
     if(step==0)break;
     if(step<256||i+step>=size)throw new Exception("layout");
     i+=step;
   }
   return list;
 }
 public static string Verify(){
   if(IntPtr.Size!=8)throw new Exception("x64 only");
   Process p=Process.GetCurrentProcess();
   double start,end;
   Read(out start,out end);
   long[] b=new long[10];b[0]=80;
   if(!GetProcessMemoryInfo(p.Handle,b,80))throw new Exception("memory info");
   Row r=Read(out start,out end).Single(x=>x.pid==p.Id);
   long[] a=new long[10];a[0]=80;
   if(!GetProcessMemoryInfo(p.Handle,a,80))throw new Exception("memory info");
   if(Math.Abs(r.birth-p.StartTime.ToFileTimeUtc())>10000||r.name.ToLowerInvariant()!="powershell.exe"||
      r.ws<=0||r.priv<=0||Math.Abs(r.ws-a[2])>4194304||Math.Abs(r.priv-a[9])>4194304)
       throw new Exception("field check failed "+r.key+" "+r.ws+"/"+a[2]+" "+r.priv+"/"+a[9]);
   return "pid@birth="+r.key+" (WS,PrivateUsage) before="+b[2]+","+b[9]+" Nt="+r.ws+","+r.priv+" after="+a[2]+","+a[9]+" batchMs="+N(end-start);
 }
 static long Free(){
   long[] b=new long[8];b[0]=64;
   if(!GlobalMemoryStatusEx(b))throw new Exception("memory status");
   return b[2];
 }
 static bool Competes(string name){
   switch(name.ToLowerInvariant()){
    case "node.exe":case "electron.exe":case "bun.exe":case "esbuild.exe":case "native science.exe":case "nexus-agent.exe":case "vite.exe": return true;
    default:return false;
   }
 }
 static void CheckLock(string file){
    if(File.Exists(file))using(var s=File.Open(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)){}
 }
 public static void Run(string dir,string exe,string script,string other,double deadline){
   if(Now()>deadline-360000)throw new Exception("insufficient slot");
   CheckLock(other);CheckLock(Path.GetFullPath(".tmp/pr001-single-buffer/active.lock"));
   double t0,t1;
   var prep=Read(out t0,out t1);
   if(prep.Any(x=>Competes(x.name))||Free()<8589934592L)throw new Exception("load at launch");
   var info=new ProcessStartInfo(exe,"\""+script+"\" \""+dir+"\"");
   info.UseShellExecute=false;info.CreateNoWindow=true;info.WindowStyle=ProcessWindowStyle.Hidden;
   info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
   info.EnvironmentVariables["QA_MEM7_ROOT"]=dir;
   var changes=new Dictionary<string,Row>();
   var known=new HashSet<string>();
   var queue=new SortedList<double,string>();
   int rootNum=1,idleNum=0;
   int count=0,high=0;
   long idle,kern,user;
   GetSystemTimes(out idle,out kern,out user);
   using(var w=new StreamWriter(Path.Combine(dir,"batches.tsv"),false,new UTF8Encoding(false)))
   using(var ev=new StreamWriter(Path.Combine(dir,"processes.tsv"),false,new UTF8Encoding(false))){
    w.AutoFlush=true;ev.AutoFlush=true;
    w.WriteLine("id\ttag\ttarget\tbegin\tend\telapsed\tfree\tcpu\tws\tprivate\tmembers");
    ev.WriteLine("utc\tevent\tpid@birth\tparent\tname");
    var clock=Stopwatch.StartNew();
    double launch=Now();
    using(var proc=Process.Start(info)){
     File.WriteAllText(Path.Combine(dir,"pid.txt"),proc.Id.ToString());
     var rootBirth=proc.StartTime.ToFileTimeUtc();
     double origin=Now(),cpuMark=origin,lastCpu=0;
     File.WriteAllText(Path.Combine(dir,"start.txt"),N(launch)+" "+N(origin));
     var step=0;
     double observedExit=-1;
     try{
      for(;;){
       string mark=Path.Combine(dir,"root"+rootNum+".at");
       if(rootNum==1&&File.Exists(mark)){
         double rootWhen=double.Parse(File.ReadAllText(mark),CultureInfo.InvariantCulture);
         queue.Add(rootWhen+450,"root450");queue.Add(rootWhen+3000,"root3000");rootNum++;
       }
       mark=Path.Combine(dir,"idle"+idleNum+".at");
       if(idleNum<=1&&File.Exists(mark)){
         double anchor=double.Parse(File.ReadAllText(mark),CultureInfo.InvariantCulture);
         for(int j=26;j<=30;j++)queue.Add(anchor+j*1000,"idle"+idleNum+"-"+j);
         idleNum++;
       }
       double target=origin+100*step;
       string tag="tick";
       if(queue.Count>0&&queue.Keys[0]<=target){
        target=queue.Keys[0];tag=queue.Values[0];queue.RemoveAt(0);
       }else step++;
       double remain=target-Now();
       if(remain>1)Thread.Sleep((int)(remain+0.5));
       double begin,end;
       var list=Read(out begin,out end);
       var byId=list.ToDictionary(x=>x.pid);
       var tree=new Dictionary<string,Row>();
       foreach(var t in list)if((t.pid==proc.Id&&t.birth==rootBirth)||known.Contains(t.key))tree[t.key]=t;
       if(tree.Count==0&&!proc.HasExited)throw new Exception("lost root");
       bool again=true;
       while(again){
         again=false;
         foreach(var t in list){
          Row parent;
          if(byId.TryGetValue(t.parent,out parent)&&parent.birth<=t.birth&&tree.ContainsKey(parent.key)&&!tree.ContainsKey(t.key)){
           tree[t.key]=t;again=true;
          }
         }
       }
       foreach(var t in tree.Values){
        known.Add(t.key);
        if(!changes.ContainsKey(t.key))ev.WriteLine(N(begin)+"\tfirst\t"+t.key+"\t"+t.parent+"\t"+t.name);
       }
       foreach(var t in changes.Values)if(!tree.ContainsKey(t.key))ev.WriteLine(N(begin)+"\tgone\t"+t.key+"\t"+t.parent+"\t"+t.name);
       changes=tree;
       long free=Free();
       if(begin-cpuMark>=1000){
         long ni,nk,nu;
         if(!GetSystemTimes(out ni,out nk,out nu))throw new Exception("cpu");
         lastCpu=1-(ni-idle)/(double)Math.Max(1L,nk-kern+nu-user);
         high=lastCpu>=0.90?high+1:0;
         cpuMark=begin;idle=ni;kern=nk;user=nu;
         CheckLock(other);CheckLock(Path.GetFullPath(".tmp/pr001-single-buffer/active.lock"));
       }
       long total=tree.Values.Sum(x=>x.ws);
       string members=String.Join(";",tree.Values.Select(x=>x.key+","+x.ws+","+x.priv));
       w.WriteLine(String.Join("\t",new string[]{(++count).ToString(),tag,N(target),N(begin),N(end),N(clock.Elapsed.TotalMilliseconds),free.ToString(),N(lastCpu),total.ToString(),tree.Values.Sum(x=>x.priv).ToString(),members}));
       var overlap=list.FirstOrDefault(x=>Competes(x.name)&&!tree.ContainsKey(x.key));
       if(overlap!=null)throw new Exception("competing process "+overlap.name+" "+overlap.key);
       if(begin>deadline-15000||free<6442450944L||total>1610612736L||high>=3)throw new Exception("resource or time guard");
       if(proc.HasExited){
         if(observedExit<0){
           observedExit=clock.Elapsed.TotalMilliseconds;
           File.WriteAllText(Path.Combine(dir,"exit.txt"),proc.ExitCode.ToString());
           ev.WriteLine(N(Now())+"\trootExit\t"+proc.Id+"@"+rootBirth+"\t0\tcode="+proc.ExitCode);
         }
         // A snapshot taken before HasExited may still include the root.
         // Require one fresh, empty system snapshot after observing exit.
         if(tree.Count==0&&clock.Elapsed.TotalMilliseconds-observedExit>10)break;
         if(clock.Elapsed.TotalMilliseconds-observedExit>4000)throw new Exception("late exit "+String.Join(",",tree.Keys));
       }
       if(origin+100*step<end-99)step=(int)Math.Floor((end-origin)/100);
      }
      if(proc.ExitCode!=0)throw new Exception("exit "+proc.ExitCode);
     }finally{
       if(!proc.HasExited)proc.Kill();
     }
    }
   }
 }
}
