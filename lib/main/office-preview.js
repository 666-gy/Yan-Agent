'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');

const readOnlyDocument = /\.(?:docx?|xlsx?|pdf)$/i;

function readOfficePreview(target) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'office-preview-worker.js').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'), {
      workerData: target,
      resourceLimits: { maxOldGenerationSizeMb: 384 }
    });
    const timeout = setTimeout(() => {
      reject(new Error('文档解析超时，请在其他应用中打开。'));
      void worker.terminate();
    }, 60000);
    worker.once('message', result => {
      if (result.error) reject(new Error(result.error));
      else resolve(result);
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timeout);
      reject(new Error('文档预览已中断，请刷新后重试。'));
    });
  });
}

module.exports = { readOnlyDocument, readOfficePreview };
