# Contributing

Start with the [local setup](README.md#run-locally). Use Node 24 and the committed lockfile. Open a focused issue for product changes or a draft pull request for a small fix.

1. Reproduce the behavior using a test wallet and local chain.
2. Add a regression test in `test/`. For a change to transaction construction, check the amounts, recipients and failure path.
3. Run `npm test`. For interface work, check both narrow and wide layouts.
4. Describe the change and attach synthetic examples only. Review the staged diff before pushing.

Use [private reporting](SECURITY.md) for security concerns. Contributions to the code are under the [MIT license](LICENSE).
