import * as pdfjs from '../node_modules/pdfjs-dist/build/pdf.mjs';

const assets = new URL('../node_modules/pdfjs-dist/', import.meta.url);
pdfjs.GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.mjs', assets).href;
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const status = document.querySelector('#status');
const canvas = document.querySelector('canvas');
let pdf, number = 1;

async function showPage() {
  previous.disabled = next.disabled = true;
  try {
    const page = await pdf.getPage(number);
    const size = page.getViewport({ scale: 1 });
    const width = Math.min(2400, Math.max(800, document.documentElement.clientWidth * devicePixelRatio));
    const viewport = page.getViewport({ scale: Math.min(width / size.width, 3200 / size.height) });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
    canvas.hidden = false;
    status.textContent = number + ' / ' + pdf.numPages;
    page.cleanup();
  } catch {
    canvas.hidden = true;
    status.textContent = '无法显示此页';
  } finally {
    previous.disabled = number <= 1;
    next.disabled = number >= pdf.numPages;
  }
}
previous.onclick = () => { number--; void showPage(); };
next.onclick = () => { number++; void showPage(); };
try {
  const url = new URL(decodeURIComponent(location.hash.slice(1)));
  if (url.protocol !== 'file:' || !/\.pdf$/i.test(url.pathname)) throw new Error();
  pdf = await pdfjs.getDocument({
    url: url.href, isEvalSupported: false, useWorkerFetch: false,
    wasmUrl: new URL('wasm/', assets).href, iccUrl: new URL('iccs/', assets).href,
    cMapUrl: new URL('cmaps/', assets).href, cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', assets).href
  }).promise;
  await showPage();
} catch (error) {
  status.textContent = error.name === 'PasswordException' ? 'PDF 已加密，请在其他应用中打开。' : '无法预览 PDF，请确认文件未损坏。';
}
