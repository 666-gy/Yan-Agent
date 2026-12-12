'use strict';
const path = require('node:path');
const { execFileSync } = require('node:child_process');
if (process.platform !== 'win32') throw new Error('The update helper must be built on Windows');
const root = path.resolve(__dirname, '..');
const framework = path.join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319');
execFileSync(path.join(framework, 'csc.exe'), [
  '/nologo', '/target:exe', '/optimize+', '/platform:anycpu',
  `/out:${path.join(root, 'lib/native/YanUpdate.exe')}`,
  `/win32manifest:${path.join(root, 'build/update-helper.manifest')}`,
  `/win32icon:${path.join(root, 'renderer/assets/logo-light.ico')}`,
  '/reference:System.Windows.Forms.dll',
  '/reference:System.Web.Extensions.dll',
  path.join(root, 'lib/native/update-helper.cs')
], { stdio: 'inherit', windowsHide: true });
console.log('Built native Yan update helper');
