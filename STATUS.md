# Status

## What works

Foreman queues tasks, runs isolated agent workers concurrently and parks every result at a human gate. See [README.md](README.md) for the overview, [docs/lifecycle.md](docs/lifecycle.md) for the task lifecycle and [docs/commands.md](docs/commands.md) for the commands.

## The gate

Run `npm run verify` (`scripts/verify.sh`) before committing. It runs, in order:

1. the typecheck (`tsgo --noEmit`);
2. the test suite (`npm test`) with a private, empty temp dir;
3. every check in `scripts/checks/`, each as `node <file>`;
4. a scan of that temp dir for `foreman-*` entries the suite left behind.

It prints `verify: PASS` and exits 0 only when all four pass. Its exit status is the result; do not pipe it.

## Known flakes

None known at a 1-minute load average of 16 or below. The wall-clock tests are written to hold under CPU load, and `npm run verify:loaded` runs the gate under load. Above that, on a shared machine, three `flow:` tests in `test/sandbox.test.ts` have failed and then passed when run alone.

## Known limitations

See [docs/limitations.md](docs/limitations.md).

## What is unpushed

Run `git log --oneline @{u}..` to list commits not yet on the upstream branch, and `git status` for uncommitted changes.
