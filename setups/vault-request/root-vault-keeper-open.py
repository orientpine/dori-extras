    replace(target, data["keeper-open.ts"], 0o644)
    try:
        conf["requests"].update(spec)
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def remove(root, uid, base):
    """The rollback: the requests first, then the file, only while that file is still this release's."""
    need, regular, replace = base["need"], base["regular"], base["replace"]
    target, cfg = root / base["KEEP"] / "keeper-open.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-open.ts": target}, cfg)
    need(base["digest"](regular(target, uid)) == PINS["keeper-open.ts"], "installed keeper-open.ts must be this release's")
    conf = json.loads(regular(cfg, uid))
    need(isinstance(conf.get("requests"), dict), "dori-vault.json must hold a requests object")
    need(set(NAMES) <= set(conf["requests"]), "keeper.open is not registered")
    for n in NAMES:
        del conf["requests"][n]
    st = cfg.stat()
    replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    target.unlink()


def main(argv):
    if argv not in (["--install"], ["--rollback"]):
        raise ValueError("arguments must be --install or --rollback")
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

