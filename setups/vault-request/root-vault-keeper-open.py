        base["need"](vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
    if argv == ["--rollback"]:
        with base["step"]("rollback"):
            remove(Path("/"), 0, base)
        print("ROLLED BACK; keeper.open, keeper.close and keeper-open.ts removed", flush=True)
        return
    with base["step"]("apply"):
