'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'), temp=fs.mkdtempSync(path.join(os.tmpdir(),'yan-path-policy-'));
const nsis=path.join(process.env.LOCALAPPDATA,'electron-builder/Cache/nsis/nsis-3.0.4.1/makensis.exe');
const source=fs.readFileSync(path.join(root,'build/installer.nsh'),'utf8');
let body=source.slice(source.indexOf('    ReadRegStr $R7 HKCU'),source.indexOf('    StrCpy $YanAddToPathRequested "1"'));
assert.ok(body.includes('SetErrorLevel $2')&&body.includes('SetErrorLevel $0'));
body=body.replace(/    ReadRegStr \$R7 HKCU[^\r\n]+/,'    StrCpy $R7 "${USER_PATH}"')
 .replace(/    ReadRegStr \$R6 HKLM[^\r\n]+/,'    StrCpy $R6 "${MACHINE_PATH}"')
 .replace(/MessageBox[^\r\n]+/g,'DetailPrint "Duplicate installation rejected"')
 .replace('${AndIfNot} ${UAC_IsAdmin}','${AndIf} $R5 == "0"');
const cases=[
 {name:'user-custom-space',user:'D:\\Yan Agent',machine:'',admin:0,code:0,expected:'CurrentUser|D:\\Yan Agent'},
 {name:'machine-original-directory',user:'',machine:'E:\\Apps\\Yan Agent',admin:1,code:0,expected:'all|E:\\Apps\\Yan Agent'},
 {name:'duplicate-rejected',user:'C:\\Users\\User\\Yan Agent',machine:'D:\\Yan Agent',admin:1,code:1},
 {name:'uac-cancel-propagated',user:'',machine:'D:\\Yan Agent',admin:0,uac:1223,code:1223},
 {name:'elevated-failure-propagated',user:'',machine:'D:\\Yan Agent',admin:0,uac:0,inner:7,code:7},
 {name:'elevated-success-propagated',user:'',machine:'D:\\Yan Agent',admin:0,uac:0,inner:0,code:0}
];
for(const c of cases){
 const exe=path.join(temp,c.name+'.exe'), result=path.join(temp,c.name+'.txt');
 const script=`Unicode true
Name "Yan path policy fixture"
OutFile "${exe}"
RequestExecutionLevel user
SilentInstall silent
!include LogicLib.nsh
!define USER_PATH "${c.user}"
!define MACHINE_PATH "${c.machine}"
Var installMode
Var hasPerMachineInstallation
Var hasPerUserInstallation
!macro setInstallModePerUser
 StrCpy $installMode CurrentUser
 StrCpy $INSTDIR $R7
!macroend
!macro setInstallModePerAllUsers
 StrCpy $installMode all
 StrCpy $INSTDIR $R6
!macroend
!macro UAC_RunElevated
 StrCpy $0 ${c.uac||0}
 StrCpy $2 ${c.inner||0}
!macroend
Function .onInit
 StrCpy $R5 ${c.admin}
 ${body}
FunctionEnd
Section
 FileOpen $0 "${result}" w
 FileWrite $0 "$installMode|$INSTDIR"
 FileClose $0
SectionEnd
`;
 const file=path.join(temp,c.name+'.nsi');fs.writeFileSync(file,'\ufeff'+script);
 let run=spawnSync(nsis,['/V2',file],{encoding:'utf8',windowsHide:true,timeout:30000});assert.equal(run.status,0,run.stdout+run.stderr);
 run=spawnSync(exe,['/S'],{encoding:'utf8',windowsHide:true,timeout:30000});assert.equal(run.status,c.code,c.name+': '+run.stderr);
 if(c.expected)assert.equal(fs.readFileSync(result,'utf8'),c.expected);
 console.log('PASS '+c.name);
}
console.log('6 compiled NSIS path-policy cases passed; registry and UAC are simulated.');
