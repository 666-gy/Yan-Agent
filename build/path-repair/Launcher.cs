using System; using System.IO; using System.Text; using System.Reflection; using System.Diagnostics; using System.Windows.Forms; using System.Drawing; using System.ComponentModel; using System.Collections.Generic; using System.Web.Script.Serialization; using Microsoft.Win32;
class Launcher:Form {
 string dir,source,machine,repaired,obsolete,backup; bool busy;
 string lastBackupFile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"YanPathRepair","last-backup.txt");
 ComboBox target=new ComboBox(); TextBox log=new TextBox(); Label current=new Label(); CheckBox all=new CheckBox();
 Button run=new Button(),browse=new Button(),recover=new Button(),open=new Button(),clean=new Button();
 const string Key=@"Software\00fe455a-5df6-52f1-b09f-1a60c8c11163";
 static string Install(RegistryHive h){using(var r=RegistryKey.OpenBaseKey(h,RegistryView.Registry64))using(var k=r.OpenSubKey(Key))return k==null?"":Convert.ToString(k.GetValue("InstallLocation",""));}

 static string Normalize(string value){
  value=value.Trim().Trim('"').Replace('/','\\');
  if(!System.Text.RegularExpressions.Regex.IsMatch(value,@"^[A-Za-z]:\\")||value.IndexOfAny(new[]{'"','\r','\n'})>=0)throw new ArgumentException("请选择完整目录，例如 X:\\Yan Agent（支持空格和 /）。");
  return Path.GetFullPath(value).TrimEnd('\\');
 }
 void Candidate(string value,string evidence){
  try {string path=Normalize(value);if(String.Equals(path,Normalize(source),StringComparison.OrdinalIgnoreCase))return;
   foreach(object item in target.Items)if(String.Equals(Convert.ToString(item),path,StringComparison.OrdinalIgnoreCase))return;
   target.Items.Add(path);log.AppendText("历史目录候选（"+evidence+"）："+path+Environment.NewLine);
  }catch(Exception){}
 }
 void FindHistory(){
  Candidate(machine,"全用户注册，可能已过期");
  foreach(var hive in new[]{RegistryHive.CurrentUser,RegistryHive.LocalMachine})
   using(var root=RegistryKey.OpenBaseKey(hive,RegistryView.Registry64))
    using(var key=root.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\00fe455a-5df6-52f1-b09f-1a60c8c11163"))
     if(key!=null)Candidate(Convert.ToString(key.GetValue("InstallLocation","")),"卸载记录");
  foreach(var scope in new[]{EnvironmentVariableTarget.User,EnvironmentVariableTarget.Machine})
   foreach(string item in (Environment.GetEnvironmentVariable("Path",scope)??"").Split(';'))
    try{string path=Normalize(Environment.ExpandEnvironmentVariables(item));if(String.Equals(Path.GetFileName(path),"Yan Agent",StringComparison.OrdinalIgnoreCase)||File.Exists(Path.Combine(path,"Yan Agent.exe")))Candidate(path,"PATH 残留");}catch(Exception){}
  try {
   dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
   foreach(var folder in new[]{Environment.SpecialFolder.DesktopDirectory,Environment.SpecialFolder.Programs,Environment.SpecialFolder.CommonDesktopDirectory,Environment.SpecialFolder.CommonPrograms}){
    string root=Environment.GetFolderPath(folder);if(!Directory.Exists(root))continue;
    foreach(string file in Directory.GetFiles(root,"*Yan*.lnk",SearchOption.AllDirectories)){
     dynamic link=shell.CreateShortcut(file);string exe=Convert.ToString(link.TargetPath);
     if(String.Equals(Path.GetFileName(exe),"Yan Agent.exe",StringComparison.OrdinalIgnoreCase))Candidate(Path.GetDirectoryName(exe),"快捷方式残留");
    }
   }
  }catch(Exception){}
  target.Text="";
  log.AppendText(target.Items.Count==0?"没有找到可靠的历史路径记录，请选择你原来的安装目录。\r\n":"请从候选列表选择并核对原目录，也可直接输入；候选不代表已确认的历史位置。\r\n");
 }
 [STAThread] static void Main(){bool created;using(var mutex=new System.Threading.Mutex(true,"Local\\YanAgentPathRepair",out created)){if(!created){MessageBox.Show("修复程序已经打开，请使用现有窗口。","Yan Agent");return;}Application.EnableVisualStyles();try{Application.Run(new Launcher());}catch(Exception e){MessageBox.Show(e.Message,"Yan Agent 路径修复");}}}
 static string Q(string s){if(s.IndexOfAny(new[]{'"','\r','\n'})>=0)throw new ArgumentException("无效路径");return "\""+s.TrimEnd('\\')+"\"";}
 Launcher(){
  dir=Path.Combine(Path.GetTempPath(),"YanPathRepair",Guid.NewGuid().ToString("N"));Directory.CreateDirectory(dir);
  foreach(string n in new[]{"Repair.ps1","update-install.ps1"})using(var r=new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream(n),Encoding.UTF8))File.WriteAllText(Path.Combine(dir,n),r.ReadToEnd(),new UTF8Encoding(true));
  Text="Yan Agent 安装路径修复 · 修订 3";ClientSize=new Size(700,560);MinimumSize=Size;StartPosition=FormStartPosition.CenterScreen;Font=new Font("Microsoft YaHei UI",10);AutoScaleMode=AutoScaleMode.Dpi;
  var title=new Label{Text="恢复到你选择的安装目录",Font=new Font(Font.FontFamily,16,FontStyle.Bold)};title.SetBounds(24,20,650,40);
  var desc=new Label{Text="自动备份配置、会话和安装文件，校验后再切换目录。成功后将原来的多余安装送入回收站；失败自动恢复原安装入口。"};desc.SetBounds(24,70,650,58);
  source=Install(RegistryHive.CurrentUser);machine=Install(RegistryHive.LocalMachine);current.Text="待迁出的当前安装（不是历史目录）："+source;current.SetBounds(24,134,650,32);
  if(File.Exists(lastBackupFile))backup=File.ReadAllText(lastBackupFile,Encoding.UTF8).Trim();
  var label=new Label{Text=@"选择原来的完整安装目录，例如 D:\Yan Agent"};label.SetBounds(24,174,650,26);
  target.DropDownStyle=ComboBoxStyle.DropDown;target.SetBounds(24,206,530,30);browse.Text="选择目录";browse.SetBounds(565,204,110,34);
  all.Text="同时清理全用户残留注册（需一次管理员授权，其他账号将不再使用原全用户入口）";all.SetBounds(24,247,650,44);all.Visible=machine.Length>0;
  run.Text="自动备份并修复";run.SetBounds(24,300,190,38);recover.Text="恢复中断的修复";recover.SetBounds(225,300,170,38);open.Text="打开修复后的软件";open.SetBounds(406,300,269,38);open.Enabled=false;
  log.Multiline=true;log.ReadOnly=true;log.ScrollBars=ScrollBars.Vertical;log.SetBounds(24,352,650,145);
  clean.Text="重试回收原目录";clean.SetBounds(24,508,190,32);clean.Enabled=false;
  var showBackup=new Button{Text="打开自动备份"};showBackup.SetBounds(225,508,170,32);showBackup.Click+=(s,e)=>{if(!String.IsNullOrEmpty(backup))Process.Start("explorer.exe",Q(backup));};
  Controls.AddRange(new Control[]{title,desc,current,label,target,browse,all,run,recover,open,log,clean,showBackup});
  browse.Click+=(s,e)=>{using(var d=new FolderBrowserDialog{Description="选择原安装目录或新建专用文件夹"})if(d.ShowDialog()==DialogResult.OK)target.Text=d.SelectedPath;};
  run.Click+=(s,e)=>{
   try {
    string chosen=Normalize(target.Text);target.Text=chosen;bool existing=true;
    if(existing&&MessageBox.Show("请确认这是你要恢复的专用安装目录。如该目录已有内容，程序会将其整体备份后再恢复 Yan Agent：\n"+chosen,"确认恢复目录",MessageBoxButtons.OKCancel,MessageBoxIcon.Information)!=DialogResult.OK)return;
    Execute("-RepairTo "+Q(chosen)+(all.Checked?" -CleanAllUsers":"")+(existing?" -AllowExistingTarget":""));
   }catch(Exception error){MessageBox.Show(error.Message,"请检查目录");}
  };
  recover.Click+=(s,e)=>{if(!String.IsNullOrEmpty(backup)&&File.Exists(Path.Combine(backup,"transaction.xml"))){Execute("-RecoverJournal "+Q(Path.Combine(backup,"transaction.xml")));return;}using(var d=new OpenFileDialog{Filter="修复恢复记录|transaction.xml"})if(d.ShowDialog()==DialogResult.OK)Execute("-RecoverJournal "+Q(d.FileName));};
  clean.Click+=(s,e)=>Execute("-RecycleSource "+Q(obsolete)+" -ExpectedTarget "+Q(repaired));open.Click+=(s,e)=>Process.Start(Path.Combine(repaired,"Yan Agent.exe"));FormClosing+=(s,e)=>{if(busy)e.Cancel=true;};
  FindHistory();
  if(source.Length==0){run.Enabled=false;log.Text="未检测到已迁移的当前用户安装，未对电脑进行任何修改。";}
 }
 void Append(string s){if(!IsDisposed)BeginInvoke((Action)(()=>{log.AppendText(s+Environment.NewLine);if(s.StartsWith("备份位置：")){backup=s.Substring(5).Trim();try{Directory.CreateDirectory(Path.GetDirectoryName(lastBackupFile));File.WriteAllText(lastBackupFile,backup,Encoding.UTF8);}catch(Exception){}}}));}
 void Execute(string args){
  if(busy)return;busy=true;run.Enabled=browse.Enabled=recover.Enabled=clean.Enabled=open.Enabled=false;
  string result=Path.Combine(dir,Guid.NewGuid().ToString("N")+".json");var worker=new BackgroundWorker();
  worker.DoWork+=(s,e)=>{
   var i=new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),@"WindowsPowerShell\v1.0\powershell.exe"));
   i.Arguments="-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "+Q(Path.Combine(dir,"Repair.ps1"))+" "+args+" -ResultFile "+Q(result)+" -OwnerSid "+Q(System.Security.Principal.WindowsIdentity.GetCurrent().User.Value);
   bool admin=new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent()).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
   if(!admin){
    Append("正在请求管理员授权，以访问旧安装目录。取消授权不会修改安装；请使用当前 Windows 账号授权。");
    i.UseShellExecute=true;i.Verb="runas";i.WindowStyle=ProcessWindowStyle.Hidden;
    using(var p=Process.Start(i)){
     int seen=0;do {if(File.Exists(result+".progress")){try{var lines=File.ReadAllLines(result+".progress",Encoding.UTF8);while(seen<lines.Length)Append(lines[seen++]);}catch(IOException){}}}while(!p.WaitForExit(400));
     if(File.Exists(result+".progress")){var lines=File.ReadAllLines(result+".progress",Encoding.UTF8);while(seen<lines.Length)Append(lines[seen++]);}
     e.Result=p.ExitCode;
    }return;
   }
   i.UseShellExecute=false;i.CreateNoWindow=true;i.RedirectStandardOutput=i.RedirectStandardError=true;i.StandardOutputEncoding=i.StandardErrorEncoding=Encoding.UTF8;
   using(var p=new Process{StartInfo=i}){p.OutputDataReceived+=(ps,pe)=>{if(pe.Data!=null)Append(pe.Data);};p.ErrorDataReceived+=(ps,pe)=>{if(pe.Data!=null)Append(pe.Data);};p.Start();p.BeginOutputReadLine();p.BeginErrorReadLine();p.WaitForExit();e.Result=p.ExitCode;}
  };
  worker.RunWorkerCompleted+=(s,e)=>{
   busy=false;run.Enabled=source.Length>0;browse.Enabled=recover.Enabled=true;
   if(e.Error!=null){var denied=e.Error as Win32Exception;MessageBox.Show(denied!=null&&denied.NativeErrorCode==1223?"已取消管理员授权，未开始修复。":e.Error.Message,"修复未完成");return;}
   if(File.Exists(result)){
    var data=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(result,Encoding.UTF8));
    if(data.ContainsKey("Target")){repaired=Convert.ToString(data["Target"]);obsolete=Convert.ToString(data["Source"]);backup=Convert.ToString(data["Backup"]);current.Text="当前安装："+repaired;MessageBox.Show("修复完成。安装位置："+repaired+"\n备份："+backup,"Yan Agent");}
    else if(data.ContainsKey("Error"))MessageBox.Show(Convert.ToString(data["Error"]),"修复未完成");
   }else if((int)e.Result!=0)MessageBox.Show("进程未正常完成，可使用“恢复中断的修复”。","Yan Agent");
   if(!String.IsNullOrEmpty(repaired)){open.Enabled=true;clean.Enabled=Directory.Exists(obsolete);run.Enabled=false;}
  };worker.RunWorkerAsync();
 }
}
