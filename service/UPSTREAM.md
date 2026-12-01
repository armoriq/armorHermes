# Upstream sources

ArmorHermes depends on no other ArmorIQ plugin (DESIGN.md §4a). Logic taken from another plugin is copied into `service/` and listed here: the repo and branch it came from, the commit it was copied at, the upstream path, the local path, and the upstream git blob of the copied version.

Copied files are adapted to Hermes, so a local file may differ from its upstream blob. The blob records what was copied, so upstream changes can be found and pulled in by hand, with a review and a test:

```bash
bun run check:upstream --clones /path/to/dir/with/clones   # exit 1 lists each file that moved, with the git diff to read
```

| Repo | Ref | Commit | Upstream | Local | Blob |
|---|---|---|---|---|---|
