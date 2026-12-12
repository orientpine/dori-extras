    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("run as root from a fresh root-owned 0700 stage under /root")
    base = v2(stage, 0)
    with base["step"]("preflight"):
        vault = pwd.getpwnam("dori-vault")
        base["need"](vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
    if argv == ["--rollback"]:
        with base["step"]("rollback"):
            remove(Path("/"), 0, base)
        print("ROLLED BACK; keeper.open, keeper.close and keeper-open.ts removed", flush=True)
        return
    with base["step"]("apply"):
        apply(Path("/"), stage, 0, base)
    print("INSTALLED; keeper.open and keeper.close registered", flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        # a base step stops as '<step>: <reason>'; before the base loads only a ValueError's text is shown
        sys.exit("keeper.open stopped at " + (str(e) if hasattr(e, "step") else
                                              "start: " + (str(e) if type(e) is ValueError else type(e).__name__)))

