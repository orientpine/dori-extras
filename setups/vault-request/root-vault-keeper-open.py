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
