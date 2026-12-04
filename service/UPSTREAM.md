# Upstream sources

ArmorHermes depends on no other ArmorIQ plugin (DESIGN.md §4a). Logic taken from another plugin is copied into `service/` and listed here: the repo and branch it came from, the commit it was copied at, the upstream path, the local path, and the upstream git blob of the copied version.

Copied files are adapted to Hermes, so a local file may differ from its upstream blob. The blob records what was copied, so upstream changes can be found and pulled in by hand, with a review and a test:

```bash
bun run check:upstream --clones /path/to/dir/with/clones   # exit 1 lists each file that moved, with the git diff to read
```

Phase 4 part 1 refreshed four armorAntigravity rows to `8339ec3`: the only upstream change was the `@armoriq/sdk-dev` → `@armoriq/sdk` package rename, which these local files already used.

| Repo | Ref | Commit | Upstream | Local | Blob |
|---|---|---|---|---|---|
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/sanitize.ts` | `src/core/sanitize.ts` | eb8662acd5f1903857802084110e4f53f90fc74d |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/sanitize.test.ts` | `test/core/sanitize.test.ts` | 342d06100769b4e95bd8746dc2ae121116f27e49 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/linear-regex.ts` | `src/core/linear-regex.ts` | 232e240c2aa8254755c15f1171988dc2b2e6d11f |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/linear-regex.test.ts` | `test/core/linear-regex.test.ts` | 440089a94ac1fcd7e4c399ddd33b44f345080b46 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/types.ts` | `src/core/types.ts` | 7df0cb6c89a1ef46d103969c427d050de984197e |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/product.ts` | `src/core/product.ts` | bf69cb5a4189e625f63347699019d941c93b4d9e |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/builtin-rules.ts` | `src/core/builtin-rules.ts` | 1d05d14ba6f54d520734b7dd84e38c6203471e78 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/intent.ts` | `src/core/intent.ts` | e265c0b03938af5833f5bae6b6cbc072982d9522 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/builtin-rules.test.ts` | `test/core/builtin-rules.test.ts` | 6c148aebdbc2e37a873cb58e42496e61cc5fb7ab |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/intent.test.ts` | `test/core/intent.test.ts` | 431f0741147ff2850fcc0081fa86bbce1c5f3fe2 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/products/opencode.ts` | `test/support/opencode.ts` | fb7db282951d36776f3fc2e3072db50d33247060 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/policy.ts` | `src/core/policy.ts` | 65dc1b641edbd9df6d31256b64d4f604fce2fd42 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/policy.test.ts` | `test/core/policy.test.ts` | 731abd84c1b06aa0a8d3971689744ed5207a3df6 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/policy-vocabulary.test.ts` | `test/core/policy-vocabulary.test.ts` | dd3cd4120c21b7cd535f1cc80e9eb4899607dc31 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/support/example-host.ts` | `test/support/example-host.ts` | c163008dc8cf1958bb33beff009182d69a650adc |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/decide.ts` | `src/core/decide.ts` | b4fd9c1fd906133a523568fe586cf42fcfb938c2 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/audit.ts` | `src/core/audit.ts` | ddbdd12974741f51fee1738beccc4276b9c2723a |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/decide.test.ts` | `test/core/decide.test.ts` | 3617f475d58d414479e4d4e5f1eb635c894b4872 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/decide-vocabulary.test.ts` | `test/core/decide-vocabulary.test.ts` | 0e6ec1077e76f1a6bcf67a5d3c9c3d2e49c45373 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/audit.test.ts` | `test/core/audit.test.ts` | 7703eabfd7d85368d202f727d29182f6846ec7ff |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/audit-product.test.ts` | `test/core/audit-product.test.ts` | 29a93b504a047cc42871556fbfae69cb79b7a088 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/core/src/usage.ts` | `src/core/usage.ts` (callKey keeps a Hermes api_request_id; titles and usageCallRecords left out) | 87baaf9e0587e412e66fd57ede91299c37d8325c |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/core/test/usage.test.ts` | `test/core/usage.test.ts` (Hermes steps instead of OpenCode parts; title cases left out) | 6cfc7f901c8bca7d5309ff061d831ad864c2ed35 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/outbox.ts` | `src/core/outbox.ts` | 9dcb5b8df97fe98f8bbaa4edc27c0e66069139a3 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/outbox.test.ts` | `test/core/outbox.test.ts` | 3ecfbae82f7106c5af83e57d77972b5cca6f631c |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/shared-lock.ts` | `src/core/shared-lock.ts` | b5f4e9d6c28e970fd6c41bd3b97f57f0e81682de |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/shared-lock.test.ts` | `test/core/shared-lock.test.ts` | 575514cb0cad803753b1de2c568c22cc2399da06 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/helpers/stub.ts` | `test/core/helpers/stub.ts` | 8ebcb61b9ff229d8e23be5f7236eea2f6051cd00 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/helpers/outbox-child.ts` | `test/core/helpers/outbox-child.ts` | fea2bd9ef3220543cbe5d1dac03f8ce285077886 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/shell.ts` | `src/adapter/shell.ts` | afdc6dc761daf9d36ec4b31be50e8a195c58914e |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/shell-policy.ts` | `src/adapter/shell-policy.ts` | 0221934559854378c014c98d2ddeeecb6284e3ee |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/shell.test.ts` | `test/adapter/shell.test.ts` | aa58046643706e62263786c53ce396ea81a95c27 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/shell-policy.test.ts` | `test/adapter/shell-policy.test.ts` | 5b51b629350c14a38dfcdab1ab2438f63f302a2c |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/shell-lexer-parity.test.ts` | `test/adapter/shell-lexer-parity.test.ts` | fac89a32a94484ba622de7108e95c24673c4f6cd |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/policy-v2.ts` | `src/adapter/policy-v2.ts` | fbf2db0d543f09bee017e694ad9ff559ad44de8d |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/backend-http.ts` | `src/adapter/backend-http.ts` | 50bf975893add44640a3a9563b57c5d1266dfe03 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/decision.ts` | `src/hermes/v2-call.ts (fileFacts, fileReadings, shellFileFacts, v2CallOf)` | bebce9a693c5e1ff8fcff3dc3de058dccae9020b |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/policy-v2.test.ts` | `test/adapter/policy-v2.test.ts` | 351f0ea44ea773f0673a744c8bc63df2f20d3d55 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/backend-http.test.ts` | `test/adapter/backend-http.test.ts` | 3de853a81e18b0869892971f726611d7e358c2d5 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/support/backend.ts` | `test/adapter/support/backend.ts` | 5390d5cdeb46a067f0f483906e4f4eda516054d8 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/support/log.ts` | `test/adapter/support/log.ts` | 5fed476aa0baa80f61adb1e4d49e6dea2db8edf6 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/support/v2.ts` | `test/adapter/support/v2.ts` | fdbaf092da0198bec83e1450a89a38c7b71c376b |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/policy-source.ts` | `src/adapter/policy-source.ts` | 36f0bfa5f466bef1909c179bf1ab63b90ce67b83 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/policy-source.test.ts` | `test/adapter/policy-source.test.ts` | 27238454c2c4a085deaf7562240b21ff7025d186 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/mcp-gate.ts` | `src/adapter/mcp-gate.ts` | 1bbce7f54b3fa3d0e2dbe752e39fe49840af63ff |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/test/mcp-gate.test.ts` | `test/adapter/mcp-gate.test.ts` | ea211c7c0e5fbf6f62b30fd3fc74763aae85506b |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/adapter/src/decision.ts` | `src/hermes/decide.ts (combine, v2Decision, judgeLocal MCP gate)` | bebce9a693c5e1ff8fcff3dc3de058dccae9020b |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/lock.ts` | `src/daemon/lock.ts` | 9d5859c66a24b08bbd48af1255fa185a5efacb87 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/daemon/src/auth.ts` | `src/daemon/auth.ts` | 1515b7163a13d54c43db4d3bfd9c587558245cb9 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/org-mode.ts` | `src/daemon/org-mode.ts` | 27d33bb3f6f3f546f050126f5f8a994969a5b679 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/config.ts` | `src/daemon/config.ts` | fef51af99e23d6216127e4c522c4cecc024f4b36 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/reachability.ts` | `src/daemon/reachability.ts` | dfa85b3c06b9334a3bfad0a184f8d82379cb86b3 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/daemon/test/auth.test.ts` | `test/daemon/auth.test.ts` | 07ecd187c3650895dd640f52fe381c4e154156c7 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/test/org-mode.test.ts` | `test/daemon/org-mode.test.ts` | 3e790be2f6599dc8d8158901b3ce10134a943965 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/test/reachability.test.ts` | `test/daemon/reachability.test.ts` | 12f8409c3cc12e2591c4bad9810fbbe08f4c05c1 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/test/sandbox.ts` | `test/daemon/sandbox.ts` | f990d511cd63f3714994c6b9b84bd1f64a4fccc7 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/intent/src/backend.ts` | `src/intent/backend.ts` | 99d9efe451ebd71f5354f68619530996e6c11b53 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/intent/src/mint-policy.ts` | `src/intent/mint-policy.ts` | 276466a55ec8640c07d91d06e7bd90082419b84e |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/intent/src/types.ts` | `src/intent/types.ts (the types backend.ts uses)` | 5f2d0606837473f180d991d87e0492366f9825cd |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/intent/test/backend.test.ts` | `test/intent/backend.test.ts` | 60e34d49ae0bf16b8458dbf684c46af892061030 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/intent/src/own-tools.ts` | `src/hermes/intent.ts (register, revision, revoke rules and wording)` | f57f7e2c95dcdfa3d2c8ccb301d383586378e83a |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/evidence/src/io/backend-audit.ts` | `src/evidence/backend-audit.ts` | 66cc2c3dd1434e6203b7efbd43ae7973d549192f |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/io/backend-usage.ts` | `src/evidence/backend-usage.ts` (no titles, runs or `reportRun`; symlink-safe reads; `sessions` always empty) | 37cd1b1081d779da233120e4a6695fa5099f58d2 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/test/usage-io.test.ts` | `test/evidence/backend-usage.test.ts` (store cases from armorOpenCode's version; title/source cases left out) | 0425eb1ba2e185b55ab0beb9a44bc3701624cf3c |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/io/trace-spool.ts` | `src/evidence/trace-spool.ts` | 7a512c41802977b4b8ab217f63f06bedcb9252a9 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/pumps/traces.ts` | `src/evidence/trace-pump.ts` (telemetry gate; Hermes agent id; no model canonicalisation; subagent delegation span, error generation) | 4cac1b62f6e24fbe6458c0fd17818061d3521d07 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/test/traces.test.ts` | `test/evidence/traces.test.ts` (Hermes events and spool caps added) | f488b5f05f4b1524f8f2dfe37db19c826c8ea372 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/evidence/src/io/http.ts` | `src/evidence/http.ts` | 2381731bb0dfb2ba75b421ec339c8bf54103c5f5 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/pumps/usage.ts` | `src/evidence/usage-pump.ts` (no runs or titles; telemetry gate; turn latency folded in from `pumps/latency.ts`) | c3ac0b4227f4d62310b426840cc7f7a5d9cff96b |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/pumps/latency.ts` | `src/evidence/usage-pump.ts` (samples kept in memory per login, not on disk) | 8d5552b713c0eee75582c3c4291da89d9fac75a1 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/test/usage.test.ts` | `test/evidence/usage-pump.test.ts`, `test/evidence/usage-e2e.test.ts` (fake client instead of the conmap stub; socket e2e added) | 092ab8e1dcd7b8f6f176a32e8afe9de1885ffb8a |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/test/usage-stub.ts` | `test/evidence/usage-e2e.test.ts` (the two token-usage routes only) | 035a2a6d375bd8e5892ee1b2dd0193d628661667 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/evidence/src/pumps/audit.ts` | `src/evidence/audit-pump.ts` | 011d75777baaafba9c982f285b74b50b744b099f |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/evidence/src/context.ts` | `src/evidence/context.ts (Uploads, EvidenceDeps)` | 2d39548aa735cd2a8e9c10fa6acd589dcd0cabb4 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/evidence/test/audit.test.ts` | `test/evidence/audit.test.ts (attribution test left out)` | c49f12d6618cf403e304c93ec34211b4ffa3be4d |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/evidence/test/support.ts` | `test/evidence/support.ts` | eea17594efac4ff2438bf216e65c319c1653e407 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/hold.ts` | `src/daemon/hold.ts` | 5da11e736e6ccdeb57f6e8ad7039586e20b41530 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/test/hold.test.ts` | `test/daemon/hold.test.ts (cases adapted to Hermes calls)` | b4e5da0767d9043dcdc2a555933973e9f1cd802c |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/log.ts` | `src/daemon/log.ts` | af497dba1888a2fe64bebc4a0d7db3e7fd7a773d |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/daemon/src/armoriq.ts` | `src/service.ts (composition: access, org-mode wait, reachability recovery, signed plans)` | 602267512de05bfaf7583228051fb6bfd4ac08a5 |
| armoriq/armorOpenCode | dev | 8b8f773 | `src/reach/ping.ts` | `src/reach/ping.ts` (telemetry gate, Hermes product, no local counts or sign-in reminder) | b72be6fb3991e0bdea83a5c876ca9b94b561a3d6 |
| armoriq/armorOpenCode | dev | 8b8f773 | `src/reach/state.ts` | `src/reach/state.ts` (armorhermes reach dir; telemetry consent first, then the contract's opt-outs) | efa6406c8d93b074483c943e4c39d80512077cb6 |
| armoriq/armorOpenCode | dev | 8b8f773 | `src/reach/messages.ts` | `src/reach/messages.ts` (the notice only) | 4ffb18e638493525334c0e82f8ab9236031918fb |
| armoriq/armorOpenCode | dev | 8b8f773 | `test/fixtures/install-ping-v1.json` | `test/fixtures/install-ping-v1.json` (unchanged) | 16bd72388a97a0e9a36f8a0cd427c650979caf2f |
| armoriq/armorOpenCode | dev | 8b8f773 | `test/reach/state.test.ts` | `test/reach/state.test.ts` (environment opt-out vectors, origins, body shape, install id, day claim) | 4ac5b9f02c13d2bf43c5e89a4e44b0d9b7059718 |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/policy.mjs` | `src/core/policy-state.ts`, `src/daemon/policy-state-file.ts` (state, history, server ownership; a bad file is an error, not an allow-all reset) | 450e59e34ff8f9c5279aef576c96e0686a609dcd |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/armor-policy-commands.mjs` | `src/hermes/policy-commands.ts`, `src/core/policy-proposal.ts`, `src/core/policy-draft.ts` (list, view, export, staged proposals, drafts, review diff and risk lines, in Hermes tool names) | 849436a3c49297a94dd858cb5f57c8e9f8374693 |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/policy-templates.mjs` | `src/core/policy-templates.ts` (eight templates in Hermes tool names) | 6ee3ebaf9f1ade630532c7d52b971055f438e61d |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/policy-merge.mjs` | `src/core/policy-merge.ts` | 9e72643fc38a7e5ea22719d06d64dcb3b747884e |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/policy-profiles.mjs` | `src/daemon/profile-file.ts` (one file, seeded templates) | 119f77d66ae7cfd8e88a7367d9913dbb4c0893e6 |
| armoriq/armorClaude | dev | ede564e | `scripts/lib/backend-client.mjs` | `src/hermes/profile-sync.ts` (profile push and pull) | 8abb683be38898cb5c853fee92849cf8383c23e6 |
| armoriq/armorAntigravity | dev | 8339ec3 | `scripts/build-release.ts` | `scripts/build-release.ts` (one platform-independent archive; no native binaries, no per-OS targets) | 80f51c80400c0c46b2155e5ede90158a6af811ae |
| armoriq/armorAntigravity | dev | 8339ec3 | `.github/workflows/release.yml` | `.github/workflows/release.yml` (tag or manual dispatch only; no push trigger) | 0f49cd5b2438ba3c16d17d2f4c2e91791f429d35 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/cli/src/service.ts` | `src/cli/service.ts` (unit text inline, exit 75 restart, uid and run injected) | fc5240526384e7a6d59d527a7dd0fe94ba76a069 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/cli/src/install.ts` | `src/cli/install.ts` (payload, config, service, plugin pin, doctor, socket check, login; rollback on any failure) | 8ebc04a34d215082bf653e9ccccc01c2571d0a94 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/cli/src/login.ts` | `src/cli/install.ts` (`hasLogin`, `deviceLogin` through the SDK CLI) | df604deca6acf153b3202b28ec1863d8d3c1d142 |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/daemon/src/update.ts` | `src/daemon/update.ts` (one platform-independent archive, release.json fingerprint for dev, plugin pin only for installer installs, no receipt) | 860e9b2fc7d27305f6849bb29bf390a2bc24234c |
| armoriq/armorIQ-landing | main | c3b64bc | `public/install_armorantigravity.sh` | `installer/install_armorhermes.sh` (one archive; prerequisites before download; no platform matrix) | b695d6177fa2aebc7e647b62007c11dee340645c |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/daemon/service/ai.armoriq.armorantigravity.agd.plist` | `src/cli/service.ts` (armorhermes label, binary and log paths) | 473cdf27e5ded29dc18c6ea463fbbe0407f2ce7b |
| armoriq/armorAntigravity | dev | 8339ec3 | `packages/daemon/service/armoriq-agd.service` | `src/cli/service.ts` (armorhermes unit) | 66b6c1860925cad5582ba34b822021d3e65a59f6 |

`test/fixtures/armorclaude-parity.json` holds PreToolUse verdicts recorded from armoriq/armorClaude at `0d9e05d` for the real Hermes calls in `spike/payloads/`. The recorder runs outside this repo, so nothing here imports ArmorClaude; re-record when ArmorClaude changes its gate.

## Local fixes to copied files

The phase 2 and phase 3 reviews changed these copied files on purpose. When pulling an upstream change into one of them, keep these fixes (each has a test named "phase 2 review" or "phase 3"):

| Local file | Fix |
|---|---|
| `src/reach/ping.ts` | phase 4: the ping needs `telemetryOn` and the two environment opt-outs, checked again after the day claim; `localCounts` is always `[]`; it returns `sent`, `skipped` or `failed`, and the service retries only `failed`, once, never after stop; no sign-in reminder and no settings file beyond `settings.json` |
| `src/evidence/trace-spool.ts` | phase 4 review: a backend 401, 402, 403 or 409 keeps the batch (the login is the problem, not the spans); a crash's temp file is removed after an hour |
| `src/evidence/trace-pump.ts` | phase 4: `record` and each pass check consent; `/v1/traces` is never called while telemetry is off; a Hermes model id is sent as-is (no display-name map); `model_error` ends its span with `error`; a subagent is a `delegation.*` operation on the parent turn; tool output text is not sent; model spans carry the SDK cost estimate as `estimated`; text arguments are sent as their length; a turn idle for 6 hours is closed; `withdraw()` drops and closes everything held and bumps a generation, so a runtime from before it never writes, even after a re-consent; consent and the login are checked right before each upload |
| `src/evidence/usage-pump.ts` | phase 4: `record`/`backfill` drop unless consent is live for the current login; each pass also checks consent, so turning it off leaves queued batches untouched; turn latency is in memory per login (no disk `TurnTimingStore`), keeps the day's samples, and checks consent before each upload; `backfill` reports whether it saved; `withdraw()` drops what it holds, bumps a generation that every write after a network wait checks, and waits for writes in flight |
| `src/evidence/backend-usage.ts` | phase 4: every JSON read refuses a symlink or a file not owned by this user, and every write is `0600` in a `0700` directory; `sessions` is always `[]`; the folder id includes the API key; a stored step outside 2000 to 2100 is dropped |
| `src/evidence/context.ts` | phase 4: `PRODUCT` added; titles and the Antigravity agent id are not |
| `src/core/usage.ts` | phase 4: `callKey` returns `messageId` alone when `partId` is empty, so a Hermes record keeps its exact `api_request_id` (or `turn_id:api_call_count`); `toParts`/`splitParts` carry no session titles; `bucketByHour` skips a step outside 2000 to 2100; `validAt`, `boundedId` and `wholeCount` are new |
| `src/core/types.ts` | phase 4: `StepUsage` gains `costUsd` (null for a model not in the SDK price table) and `auxTask`; the usage-sync wire is unchanged |
| `src/adapter/shell.ts` | backslash-newline joined; values of `sh -o/-O/--rcfile` skipped before `-c`; `env -S` parsed as a command; `dynamic` flag on a program from a variable, glob or brace; a `#` after an expansion on the same line is not read as a comment, and the line is unreadable if that text has a quote, backtick, `$` or backslash |
| `src/adapter/shell-policy.ts` | a dynamic program, or code fed to an interpreter on its input, needs approval |
| `src/adapter/backend-http.ts` | the method may be PUT, for the profile draft route |
| `src/core/policy.ts` | non-string `schemaVersion` and mistyped condition values refused; `mcp_server` and `bash_program` selectors honored; `network.host` from the hostname without port or trailing dot; phase 3: a policy with neither `schemaVersion` nor a `rules` list is refused, and so is a legacy rule that does not parse (both read as allow-all before) |
| `src/adapter/policy-source.ts` | an answer with no `policy` field is a failed pull; phase 3: a confirmed org policy is enforced over the local file, as armorClaude's session-start sync makes the dashboard win; the local file applies when the org has none |
| `src/adapter/mcp-gate.ts` | a sync finished after a login change is discarded; servers the org removed go back to pending; phase 3: an unknown org status is denied, an org-denied server cannot be approved locally and its saved approval is dropped, and only the user's own approve and deny are saved |
| `src/core/policy-merge.ts` | phase 3: a permit keeps only the tools every other bundle permits under no or the same conditions, and `*` stays `*` only when every other bundle allows by default; a hold is never dropped, and becomes a forbid for tools another bundle always blocks. Upstream unions them, so `strict-read-only,all-allow` allowed everything. A test checks every template pair against its inputs |
| `src/hermes/policy-commands.ts`, `src/core/policy-draft.ts` | phase 3: in `add`, a comma clause with no action keeps the one before it, and an unknown tool is refused; `revise` checks the default phrases before `allow <tool>`, needs a known tool, and `remove` prefers an exact id |
| `src/core/policy-proposal.ts` | phase 3: a proposal with no base hash is refused |
| `src/daemon/profile-file.ts`, `src/daemon/policy-draft-file.ts` | phase 3: a file that cannot be parsed is an error and is never overwritten; names inherited from `Object` are not profiles or drafts |
| `src/daemon/lock.ts` | lock created with its pid via a hard link |
| `src/daemon/hold.ts` | released only by an approved delegation; concurrent filings deduplicated; 2.5 s per request |
| `src/daemon/log.ts` | rotates while running |
| `src/intent/backend.ts` | 4 s per attempt, so a mint fits the plugin's deadline |
| `src/core/sanitize.ts`, `src/core/types.ts` | history comments trimmed |

The same gaps exist upstream (armorAntigravity, armorOpenCode, armorClaude for the policy compiler, shell parser, merge and command parser) and should be reported there.

## Upstream commands not ported

ArmorClaude's `/armor` has these and ArmorHermes does not, on purpose:

| Upstream | ArmorHermes |
|---|---|
| `confirm <id> save <name>` | `confirm`, then `profile save <name>` |
| `rebind`, `refresh-token`, `repair-token` re-mint the crypto policy binding | `rebind` clears this conversation's intent token; Hermes has no policy binding token |
| Natural-language `add` (`add allow terminal except curl`) through the draft classifier | `add` takes declarations; use `draft validate <json>` for anything else |
| `revise` rewrites permits and `not_in` conditions | `revise` adds a forbid, removes a statement, allows a known tool, or sets the default |
| `template <profile name>` | `profile switch <name>` |
| `confirm` also proposes the policy to the dashboard | `profile push <name>` |
