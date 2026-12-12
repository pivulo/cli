# Pivulo CLI

Start database restore tests in [Pivulo](https://www.pivulo.dev) and wait for the result, from a terminal or a CI pipeline. Your pipeline fails when a backup does not restore.

No dependencies. Node.js 18 or newer.

## Quick start

1. In Pivulo, open **Settings > API keys** and create a key with **Read and run tests**.
2. Store it as a secret named `PIVULO_API_KEY` (never commit it).
3. Run:

```sh
npx pivulo databases
npx pivulo test "Production Postgres" --wait
```

## Commands

| Command | What it does |
|---|---|
| `pivulo databases` | Lists your databases with their last result and ID. |
| `pivulo test <name or ID>` | Starts a restore test. If one is already queued or running for that database, it follows that test instead. |
| `pivulo test <name or ID> --wait` | Starts a test and waits for the result. |
| `pivulo run <test ID>` | Shows a test and its checks. |

Options: `--timeout 30m` (with `--wait`; `90s`, `30m`, `2h`), `--json`, `--api-key`, `--api-url`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Passed (or the command succeeded) |
| 1 | The restore test failed |
| 2 | The test could not finish, timed out, or Pivulo could not be reached |
| 3 | Wrong API key, database name, test ID or option |

## GitHub Actions

Use the [Pivulo test backup action](https://github.com/pivulo/test-backup-action), or call the CLI directly:

```yaml
- run: npx --yes pivulo@1 test "Production Postgres" --wait --timeout 30m
  env:
    PIVULO_API_KEY: ${{ secrets.PIVULO_API_KEY }}
```

Inside GitHub Actions the CLI also writes the step outputs `status`, `run-id`, `report-url` and `verify-url`, and a short summary on the job page.

## Notes

- Tests started from the CLI count toward your plan's manual tests per 24 hours.
- Each API key may make 60 requests per minute. The CLI waits and retries when it is rate limited.
- Pressing Ctrl+C stops waiting; the test keeps running in Pivulo.
- API reference: https://www.pivulo.dev/docs/api

## License

MIT
