# Status

## What works

Foreman queues tasks, runs isolated agent workers concurrently and parks every result at a human gate. See [README.md](README.md) for the overview, [docs/lifecycle.md](docs/lifecycle.md) for the task lifecycle and [docs/commands.md](docs/commands.md) for the commands.

Today it works end to end: `foreman serve` runs the daemon and board, tasks go through isolated worktrees, the test gate and review, and nothing lands without a person's approval (or a recorded owner call). The `claude-code` worker runs live daily; `codex-cli` is fixture-tested.

## Last landed

The FM-E11 robustness epic. Its user-visible effects:

- Every network and git call has an explicit timeout, so a hung call ends in a clear error instead of a stuck command: the CLI's short API calls, the trace-sink POST, git calls (a timeout kills the whole git process group), and the file listing in the literals check (a timeout is reported as a note).
- A CLI call whose response body read is cut off by the timeout reports that, instead of returning an empty `{}` as if it had succeeded.
- A git failure keeps git's own stderr in its message.
- Process-group kills no longer signal a group after its leader is known to have exited, and tell a permission error from a gone process.
- Wall-clock tests hold under CPU load, scaling guards count operations or growth ratios so they still catch a planted quadratic, and the under-load gate (`npm run verify:loaded`) kills its burner processes when it stops.

## Worker sandbox: the main open risk

`FOREMAN_SANDBOX` has three modes (see [docs/security.md](docs/security.md)):

- `off`: nothing is sandboxed.
- `tests` (the default): the repo's test command, checks and whatever a worker runs through the slot wrapper run under macOS `sandbox-exec`.
- `all`: also the `claude-code` worker itself.

The worker itself is therefore **unconfined by default**. Full confinement needs two things from the owner: a worker token the owner creates with `claude setup-token` and saves in the token file (`FOREMAN_CLAUDE_TOKEN_FILE`), and `FOREMAN_SANDBOX=all`. Until both are done, a worker runs as the user and can write the real repo's `.git`, the user's home and the database. Foreman only detects some of that and holds the result for a person. The `codex-cli` worker stays unsandboxed in every mode, and the sandbox exists only on macOS.

## Open limitations and follow-ups

The limitations are listed in [docs/limitations.md](docs/limitations.md). The open follow-ups, by subject:

- Confining the worker by default, and a Linux sandbox.
- Proof of who is calling the approve and `landed` endpoints, and authentication of the verify-slot run header.
- Killing process groups by pid with a start-time check, so pid reuse after a long outage cannot hit an innocent group.
- Process-group escapes by a `setsid` child that no sample has seen.
- The advisory daemon lock, which does not catch two homes sharing one database.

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

Live state is not recorded here. Run `git log --oneline @{u}..` to list commits not yet on the upstream branch, `git status` for uncommitted changes, `foreman ls` for the tasks and `foreman doctor` for the models, runners and budget.
