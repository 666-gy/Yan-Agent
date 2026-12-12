'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { buildDelta } = require('./prepare-update-delta.cjs');
const { applyDelta } = require('./apply-update-delta.cjs');
const { indexFile } = require('../lib/update-chunks');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const output = path.resolve(root, process.env.YAN_RELEASE_DIR || 'dist');
const name = pkg.build.nsis.artifactName.replace('${ext}', 'exe');
const target = path.join(output, name);
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
(async () => {
  fs.writeFileSync(target + '.chunks.json', JSON.stringify(await indexFile(target)));
  const beta2 = ['2.0.0-beta.2-rc.1', '2.0.0-beta.2-rc.2', '2.0.0-beta.2-rc.3'].includes(pkg.version);
  const baselines = pkg.version === '2.0.0-beta.2-rc.3' ? [
    ['2.0.0-Beta2-RC2', 'dist/2.0.0-Beta2-RC2/Yan.Agent.Setup.v2.0.0.Beta2-RC2.exe', '114a125d653c8770b7454b3d035a1385aab7aaef108e45c360c2f8272f19c266']
  ] : pkg.version === '2.0.0-beta.2-rc.2' ? [
    ['2.0.0-Beta2-RC1', 'dist/2.0.0-Beta2-RC1/Yan.Agent.Setup.v2.0.0.Beta2-RC1.exe', '28433372cc7643cadc8ff707d5e69c11c27bc5bb7b4282407bcad383879e4e84']
  ] : beta2 ? [
    ['2.0.0-Beta1-RC3', 'dist/2.0.0-Beta1-RC3/Yan.Agent.Setup.v2.0.0.Beta1-RC3.exe', '2b4843eb0d79bdb69b604009835e453d1b75ecfcc134afc1d11285aa139d7e04']
  ] : pkg.version === '2.0.0-beta.1-rc.3' ? [
    ['2.0.0-Beta1-RC2', 'dist/2.0.0-Beta1-RC2/Yan.Agent.Setup.v2.0.0.Beta1-RC2.exe', '5fcc054c4cd81530b21dfd8cadfbf20aa52badaecff3b97941545bf3f8eee96a']
  ] : [
    ['1.8.0', 'dist/Yan.Agent.Setup.v1.8.0.exe', '7ac56863c99c53f8d04b005a1899e75ac9869cedeee767763094bce2646dcaa7'],
    ['1.8.1-Beta1', 'dist/user-update-20261108/Yan.Agent.Setup.v1.8.1.Beta1.exe', '5996e5f388ce82c7af350400332d26a73e5dc4ec65689e6d766ddcf2bf6c6239']
  ];
  const previousDir = path.join(root, 'dist/2.0.0-Beta1-RC1');
  const previousName = 'Yan.Agent.Setup.v2.0.0.Beta1-RC1.exe';
  if (!beta2 && pkg.version !== '2.0.0-beta.1-rc.3' && fs.existsSync(path.join(previousDir, previousName))) {
    const sums = fs.readFileSync(path.join(previousDir, 'SHA256SUMS.txt'), 'utf8');
    const line = sums.split(/\r?\n/).find(line => line.endsWith('  ' + previousName));
    if (!line || !/^[a-f0-9]{64}  /.test(line)) throw Error('RC1 baseline checksum missing');
    baselines.push(['2.0.0-Beta1-RC1', path.join(previousDir, previousName), line.slice(0, 64)]);
  }
  const reports = [];
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-release-delta-'));
  try {
    for (const [id, relative, digest] of baselines) {
      const base = path.resolve(root, relative);
      assert.equal(hash(base), digest, `Baseline ${id} checksum mismatch`);
      const delta = path.join(output, name + '.from-' + id + '.yandelta');
      const report = await buildDelta(base, target, delta);
      const reconstructed = path.join(temporary, id + '.exe');
      await applyDelta(base, delta, reconstructed);
      assert.equal(hash(reconstructed), hash(target), `Delta ${id} reconstruction mismatch`);
      fs.unlinkSync(reconstructed);
      reports.push({ ...report, baseSha256: digest, reconstructionVerified: true });
      console.log(`[release-delta] ${id}: reconstruction verified`);
    }
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  fs.writeFileSync(path.join(output, 'UPDATE-VERIFICATION.json'), JSON.stringify({ version: pkg.version, packagedRuntimeVerified: true, reports }, null, 2) + '\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
