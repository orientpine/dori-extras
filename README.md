# dori-extras

The owner-side layer on top of [sisyphuslabs/dori-superagent](https://github.com/sisyphuslabs/dori-superagent): what the
upstream harness does not have (Discord intake and bridges, the lead keeper, the phone poster, heavy work on helper PCs,
doriterm, voice and image tools, state backups, the gated self-update). The upstream core is installed beside it at a
pinned commit; one `dori` command runs ours and hands every upstream command to the core CLI.

- `tools/` - the former dori-tools (intake, keeper, bridges, lane threads, phone poster, cards, inbox, vault, phone bridge).
  Its history is kept; owner ids and names were moved out of the files into each install's own settings.
- More moves in from the former fork in steps; see the cytoplasm installer for how a node installs core + extras.

Settings (tokens, channel and account ids, the owner's name) live in each install's env files, never in this repository.
