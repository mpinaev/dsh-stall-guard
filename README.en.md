# dsh-stall-guard

**English** · [Русский](README.md) · [简体中文](README.zh.md)

A DeepSeek Harness plugin that rejects agent tool calls where the agent sets its
own deadline or waits idly. One check on the tool pipeline, no core patches and
no prompt edits.

## Why

Agents like to wrap commands in `timeout 25` and wait in `sleep 1` loops. The
first tears an operation apart in the middle: a docker stop is abandoned
halfway, the next step works with a half-done state, and the exit code is lost.
The second burns time instead of checking the result. Instructions alone do not
always cure it — a refusal in the step itself, with a reason and a replacement
action, does. A pause of up to five seconds and a deadline of up to thirty pass:
short checks carry everyday command sequences. Anything longer is cut — alone
and as the sum of deadlines and pauses in one command.

## What it blocks

| Tool | Condition | Why it is refused |
|---|---|---|
| `bash`, `pwsh` | `timeout N cmd` with N above thirty seconds | A long deadline tears the operation apart and loses the exit code. |
| `bash`, `pwsh` | `sleep` summing above five seconds | Sleeping instead of checking the result; every pause in the command counts. |
| `bash`, `pwsh` | every `sleep` plus every `timeout` deadline summing above thirty seconds | Even short deadlines and pauses together keep the step idle. |
| `job_output` | `wait: true` with `timeout_ms` above 15000 | A blocking wait is the same ten minutes, split into pieces. DSH reports a background job's completion by itself. |
| `wait_agent` | `timeout_ms` above 15000 | The completion notice arrives in a later turn; waiting adds nothing. |

The numbers in the table are factory defaults; the limits are edited in the
badge panel.

Lowercase `timeout` is deliberate: ssh's `ConnectTimeout=5` and systemd's
`TimeoutStopSec=` pass through, because the letter differs and there is no space
before the number.

## Badge and panel

The session header carries a badge: `⛨ on · N`, where N is how many calls were
rejected since the host started, or `⛨ off` when the check is off. A click opens
the panel:

- a switch that turns the check off and back on without editing the profile or
  restarting;
- rejection counters by kind: long deadline, long pause, total wait, job wait,
  agent wait;
- editable limit fields: sleep pause, timeout deadline, total wait, job and
  agent wait; Save writes them to the same state file, Defaults restores the
  factory values;
- the version of the loaded plugin;
- `⟳` resets the counters, the language button cycles **EN → 中文 → RU** and the
  choice is remembered in the browser;
- the default language is English, like the other plugins.

The on/off state and the limits apply to the whole host at once (all sessions),
are saved to `<DSH_HOME>/cache/stall-guard/state.json` and survive a restart.
The refusal texts stay in Russian: the model reads them in the same step, not
the user.

## Installation

From npm:

```sh
dsh plugin --profile web add @mpinaev/dsh-stall-guard
```

The package installs as a bundle: `cordis.patch.yml` inserts the row with the
id `stall-guard`, and the `dsh.client.platform` declaration wires `client.js`
into the web app. Restart `dsh web` after installing.

For local development, add a row to the profile patch
(`~/.dsh/profiles/web/cordis.patch.yml`):

```yaml
- insert:
    - id: stall-guard
      name: /home/dragon/Projects/our-dsh-plugins/dsh-stall-guard/index.js
      config:
        enabled: true          # factory state until a choice file exists
        # stateFile: /path/state.json   # defaults to <DSH_HOME>/cache/stall-guard/state.json
```

Restarting `dsh web` picks the row up. Without a restart, the live instance is
reloaded through `dsh_hot_reload` with `entryId: stall-guard`.

The client half needs no build step: DSH serves `client.js` as a revision
(`plugins/??dsh-stall-guard/client.js`) because the package declares
`dsh.client.platform: web` and the `./client` export.

## Checking

The smoke test does not boot a host: it checks command and wait parsing, the
gate, the counters, the panel routes and the saved choice.

```sh
npm test        # 88 host assertions + client smoke: no network, no model, only a temp directory
```

Inspect one command without a host:

```sh
node -e "import('./index.js').then(m => console.log(m.inspectCommand('docker ps -a')))"
```

Live: ask the agent to run a command with its own deadline wrapper — a refusal
with the reason and the replacement action should come back. The badge shows
`⛨ on · 1` and the panel names the kind of refusal.

## Compatibility

| DSH version | State |
|---|---|
| `0.2.0-rc.1` … `<0.3.0` | supported |
| `0.3.0-rc.1` … `<0.4.0` | supported, `0.3.0-rc.3` verified live |
| `0.4.0-rc.1` … `<0.5.0` | supported, `0.4.0-rc.2` verified live |

DSH disables the plugin when its declared range does not cover the running
version. The range lives in `engines.dsh`; the host logs `ready: проверка
включена…` at startup — if that line is missing, the plugin is probably
disabled.

## Boundaries

- Quoted text is parsed as code: `grep "timeout 90"` is refused although it is
  just a search. The cost of the mistake is one rewritten call. The same applies
  to commit messages and script lines that mention `sleep` or `timeout` with a
  number.
- The plugin does not touch the `timeoutMs` argument the model passes to `bash`.
  That ceiling lives in the profile patch (`bash-sandbox.maxTimeoutMs`).
- `promoteOnTimeout` lives inside agent presets, which the profile patch cannot
  reach: a command that hits the ceiling may continue as a background job.
- The check state is shared by every session of the host; counters live since
  the start and are not split per session.

How it works — see [docs/architecture.md](docs/architecture.md); module cards are in
[docs/modules/README.md](docs/modules/README.md).

## License

MIT, see [LICENSE](LICENSE).
