using System;
using System.Runtime.InteropServices;
using System.IO;
using System.Collections.Generic;
using System.Text;
using System.ComponentModel;
public static class Hidden {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct SI {
  public int size; public string reserved, desktop, title;
  public int x,y,w,h,cc,rr,fill,flags; public short show,len; public IntPtr data,input,output,error;
 }
 [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process,thread; public int pid,tid; }
 [DllImport("user32",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateDesktop(string name,string device,IntPtr mode,int flags,int access,IntPtr sa);
 [DllImport("user32")] static extern bool CloseDesktop(IntPtr d);
 [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,int flags,IntPtr env,string work,ref SI si,out PI pi);
 [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
 [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int kind,byte[] data,int size);
 [DllImport("kernel32",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j,int kind,[Out] byte[] data,int size,IntPtr ret);
 [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr p,int status);
 [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32")] static extern int ResumeThread(IntPtr t);
 [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr h,int ms);
 [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr p,out int code);
 delegate bool Visitor(IntPtr w, IntPtr arg);
 [DllImport("user32")] static extern bool EnumDesktopWindows(IntPtr d,Visitor cb,IntPtr arg);
 [DllImport("user32")] static extern bool EnumWindows(Visitor cb,IntPtr arg);
 [DllImport("user32")] static extern bool IsWindowVisible(IntPtr w);
 [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder cls,int n);
 [DllImport("user32")] static extern bool GetWindowRect(IntPtr w,[Out] int[] rect);
 [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr w,out int pid);
 [DllImport("user32")] static extern IntPtr GetForegroundWindow();
 [DllImport("iphlpapi")] static extern int GetExtendedTcpTable([Out] byte[] table,ref int size,bool sort,int af,int cls,int reserved);
 [DllImport("iphlpapi")] static extern int GetExtendedUdpTable([Out] byte[] table,ref int size,bool sort,int af,int cls,int reserved);
 [DllImport("kernel32",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 static int loopback=0;
 static int Ports(HashSet<int> pids,bool tcp,int af){
  int n=262144; byte[] b=new byte[n]; int rc=tcp?GetExtendedTcpTable(b,ref n,false,af,5,0):GetExtendedUdpTable(b,ref n,false,af,1,0);
  if(rc!=0)throw new Exception("IP table "+rc);
  int step=tcp?(af==2?24:56):(af==2?12:28),hits=0;
  for(int i=0;i<BitConverter.ToInt32(b,0);i++) if(pids.Contains(BitConverter.ToInt32(b,(i+1)*step))){
      int o=4+i*step;
      if(tcp && af==2 && BitConverter.ToUInt32(b,o+4)==16777343 && BitConverter.ToUInt32(b,o+12)==16777343 && b[o+16]*256+b[o+17]==loopback) continue;
      hits++;
    }
  return hits;
 }
 static HashSet<int> Pids(IntPtr j){
  var b=new byte[4096]; if(!QueryInformationJobObject(j,3,b,b.Length,IntPtr.Zero))throw new Win32Exception();
  var a=new HashSet<int>(); for(int i=0;i<BitConverter.ToInt32(b,4);i++)a.Add(BitConverter.ToInt32(b,8+8*i)); return a;
 }
 public static int Run(string exe,string args,string root,string environment,int port){loopback=port;
  if(IntPtr.Size!=8)throw new Exception("x64 required");
  var name="DW001_"+Guid.NewGuid().ToString("N");
  IntPtr desk=CreateDesktop(name,null,IntPtr.Zero,0,0x1ff,IntPtr.Zero), job=CreateJobObject(IntPtr.Zero,null);
  var env=Marshal.StringToHGlobalUni(environment);
  PI pi=new PI(); var log=Path.Combine(root,"native.log");
  try{
   byte[] limits=new byte[144];limits[17]=0x20;
   if(desk==IntPtr.Zero||job==IntPtr.Zero||!SetInformationJobObject(job,9,limits,144))throw new Win32Exception();
   var si=new SI{size=Marshal.SizeOf(typeof(SI)),desktop=name,flags=1,show=0};
   if(!CreateProcess(exe,new StringBuilder("\""+exe+"\" "+args),IntPtr.Zero,IntPtr.Zero,false,0x08000404,env,Path.Combine(root,"workspace"),ref si,out pi))throw new Win32Exception();
   if(!AssignProcessToJobObject(job,pi.process)){TerminateProcess(pi.process,99);throw new Win32Exception();}
   File.AppendAllText(log,"suspended, private desktop "+name+" SW_HIDE, NO_WINDOW, job kill-on-close, pid "+pi.pid+"\n");
   if(ResumeThread(pi.thread)<0)throw new Win32Exception();
   var seen=new HashSet<int>(); int samples=0,windows=0,visible=0,foreground=0,tcp=0,udp=0;
   var clock=System.Diagnostics.Stopwatch.StartNew();int privateIme=0;var imeTypes=new HashSet<string>();
   while(WaitForSingleObject(pi.process,45)==258){
    var members=Pids(job);seen.UnionWith(members); samples++;
    Visitor cb=delegate(IntPtr w,IntPtr a){int pid;GetWindowThreadProcessId(w,out pid);if(members.Contains(pid)){windows++;if(IsWindowVisible(w)){
     var cls=new StringBuilder(200);GetClassName(w,cls,200);int[] r=new int[4];GetWindowRect(w,r);
     if(a!=IntPtr.Zero&&(cls.ToString()=="UAC_InputIndicatorOverlayWnd"||cls.ToString()=="UAC Input Indicator")){
      privateIme++;imeTypes.Add(cls+" "+String.Join(",",r));return true;}
     File.AppendAllText(log,"visibleFlag "+a+" pid="+pid+" class="+cls+" bounds="+String.Join(",",r)+"\n");
     visible++;
    }}return true;};
    EnumDesktopWindows(desk,cb,new IntPtr(1)); EnumWindows(cb,IntPtr.Zero);
    int fg;GetWindowThreadProcessId(GetForegroundWindow(),out fg);if(members.Contains(fg))foreground++;
    tcp+=Ports(members,true,2)+Ports(members,true,23); udp+=Ports(members,false,2)+Ports(members,false,23);
    if(visible+foreground+tcp+udp>0||clock.ElapsedMilliseconds>55000){TerminateJobObject(job,91);break;}
   }
   File.AppendAllText(log,"private-only input indicator visibleFlag observations="+privateIme+" classes="+String.Join(" | ",imeTypes)+"\n");
   int code;if(!GetExitCodeProcess(pi.process,out code))throw new Win32Exception();
   File.AppendAllText(log,"pids="+String.Join(",",seen)+" samples="+samples+" windowObs="+windows+" visible="+visible+" foreground="+foreground+" tcp="+tcp+" udp="+udp+" exit="+code+"\n");
   for(int i=0;i<40&&Pids(job).Count>0;i++)System.Threading.Thread.Sleep(25);
   int remaining=Pids(job).Count; File.AppendAllText(log,"remainingBeforeJobClose="+remaining+"\n");
   return visible+foreground+tcp+udp==0 && remaining==0 && samples>0 && windows>0?code:91;
  } finally {
   Marshal.FreeHGlobal(env);CloseHandle(pi.thread);CloseHandle(pi.process);CloseHandle(job);
   File.AppendAllText(log,"desktopClosed="+CloseDesktop(desk)+"\n");
  }
 }
}
