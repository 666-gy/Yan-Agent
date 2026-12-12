# OpenCode V2 runtime

Yan pins [OpenCode v2.4.2](https://github.com/anomalyco/opencode/releases/tag/v2.4.2)
at commit `fc31a485317970bcf6be7b431a9830aaef875731` (MIT).
The desktop adapter uses `@opencode/client@2.4.2`. The private Windows x64
runtime consists of Node 26.4.0, the OpenCode JavaScript bundle and native
assets. Yan serves the desktop UI and supplies an empty upstream AppArchive.

Run `npm run kernel:v2:install` from the project root to install the pinned
client and verify or build the runtime. Use `npm run kernel:v2:install -- --rebuild`
after switching from an older installed runtime. The installer checks out the
tag under `.kernel-build/source-2.4.2`, verifies its commit, applies the five
[Yan patches](patches/README.md), installs the frozen upstream dependencies and
runs upstream's Node bundle build with Bun 1.4.4. The Node archive, patches and
49 runtime files are SHA-256 pinned in `runtime.json`. A rebuild verifies those
hashes before copying its output. Building requires Git and network access.

Run `npm run kernel:v2:check` to verify runtime integrity and the sidecar.
The sidecar uses an authenticated loopback server and owns its per-profile
runtime directory. Model and desktop integration tests use separate fixtures.
