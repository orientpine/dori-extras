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

