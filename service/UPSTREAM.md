# Upstream sources

ArmorHermes depends on no other ArmorIQ plugin (DESIGN.md §4a). Logic taken from another plugin is copied into `service/` and listed here: the repo and branch it came from, the commit it was copied at, the upstream path, the local path, and the upstream git blob of the copied version.

Copied files are adapted to Hermes, so a local file may differ from its upstream blob. The blob records what was copied, so upstream changes can be found and pulled in by hand, with a review and a test:

```bash
bun run check:upstream --clones /path/to/dir/with/clones   # exit 1 lists each file that moved, with the git diff to read
```

| Repo | Ref | Commit | Upstream | Local | Blob |
|---|---|---|---|---|---|
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/sanitize.ts` | `src/core/sanitize.ts` | eb8662acd5f1903857802084110e4f53f90fc74d |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/sanitize.test.ts` | `test/core/sanitize.test.ts` | 342d06100769b4e95bd8746dc2ae121116f27e49 |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/src/linear-regex.ts` | `src/core/linear-regex.ts` | 232e240c2aa8254755c15f1171988dc2b2e6d11f |
| armoriq/armorAntigravity | dev | 24d00f6 | `packages/core/test/linear-regex.test.ts` | `test/core/linear-regex.test.ts` | 440089a94ac1fcd7e4c399ddd33b44f345080b46 |
