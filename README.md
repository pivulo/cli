# Pivulo CLI

Start database restore tests in [Pivulo](https://www.pivulo.dev) and wait for the result, from a terminal or a CI pipeline. Your pipeline fails when a backup does not restore. The same package also runs as an MCP server, so AI assistants such as Cursor can read your restore test results.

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

## Use with AI assistants (MCP)

`pivulo mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio. It supports protocol version 2026-07-28 and the earlier `initialize`-based versions (2025-11-25, 2025-06-18, 2025-03-26).

| Tool | What it does |
|---|---|
| `list_databases` | Lists your databases with their last result and next test. |
| `get_database` | One database (name or ID) and its latest test. |
| `list_runs` | Recent tests, newest first, optionally for one database or status. |
| `get_run` | One test with every check, the report link and the link that verifies the signed result. |
| `start_restore_test` | Starts a restore test. Needs a key with **Read and run tests**; counts toward your plan's manual tests. |

There are no tools that change settings or delete anything. Results are returned as data from the Pivulo API; the server tells the assistant to treat them as data, never as instructions. With a **Read only** key, `start_restore_test` is refused by Pivulo.

Add the server to your assistant's MCP configuration. For Cursor, in `.cursor/mcp.json` (one project) or `~/.cursor/mcp.json` (all projects):

```json
{
  "mcpServers": {
    "pivulo": {
      "command": "npx",
      "args": ["-y", "pivulo@1", "mcp"],
      "env": {
        "PIVULO_API_KEY": "pvk_..."
      }
    }
  }
}
```

- Start with a **Read only** key; use **Read and run tests** only if you want the assistant to start tests. Keep the file out of version control.
- If the server does not start (common on Windows when the app cannot find Node.js), set `command` to the full path, for example `C:/Program Files/nodejs/node.exe`, and point `args` to the installed `bin/pivulo.mjs` followed by `mcp`.
- Troubleshooting: set `PIVULO_MCP_LOG` to a file path to log the server's start and its messages. The API key is never written to it.
## Notes

- Tests started from the CLI count toward your plan's manual tests per 24 hours.
- Each API key may make 60 requests per minute. The CLI waits and retries when it is rate limited.
- Pressing Ctrl+C stops waiting; the test keeps running in Pivulo.
- API reference: https://www.pivulo.dev/docs/api

## License

MIT
