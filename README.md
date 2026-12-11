# OR-all5

OR-all5 combines SIM and memory-policy evolution. SIM records scored trials and scoped diagnosis revisions. The proposer reads a view of source SIM selected by the active memory policy. The outer loop uses existing trial history to propose one policy and checks it with a short, budgeted comparison. See the [detailed flowchart](figures/or-all5-cycle-detailed.png) and [memory experiments](MEMORY.md).

Organon is a self-improving agent for evolutionary program search. It runs an evolutionary search over candidate programs, analyzes how the search is progressing, and revises the search's own mechanisms (how parents are selected, how variations are produced, how candidates are evaluated and which survive) while the run continues, without losing the population or its history.

Organon runs on the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) 0.1.7 as two plugins and an agent preset, **Evolve Mode**. This repository contains the plugins, the preset, a one-command setup, and the benchmark tasks with their evaluators. The instructions below are written for Linux, with DSH run from a source clone, including inside a Docker container reached over SSH.

## How it works

| component | role | where |
| --- | --- | --- |
| Organon agent | A DSH session with the Evolve Mode preset. It runs the search in small chunks with `evolve_run` and, between chunks, diagnoses what limits progress and revises that part of the search. | `plugins/dsh-evolve-loop/presets/`, `plugins/dsh-evolve-loop/skills/` |
| Search loop | `evolve_run` runs the loop through the `evolve` service, whose five providers (loop, select, mutate, evaluate, survive) can each be replaced. `evolve_status` reports the population and the active providers. | `plugins/dsh-evolve-loop/src/` |
| Runtime revision | `evolve_define`, `evolve_activate`, `evolve_deactivate` and `evolve_plugins` let Organon write a new provider and swap it in during a run; the population and history are kept. | `plugins/dsh-evolve-loop/src/runtime.js` |
| Workers | Each worker improves one candidate inside its own directory. Workers cannot use the web. | `plugins/dsh-candidate-builder/` |
| Evaluation | Each candidate is scored by its task's evaluator; the score is the candidate's fitness. | `plugins/dsh-evolve-loop/src/providers/run_evaluator.py`, `tasks/*/evaluator/` |

## Repository layout

```text
Organon/
├── setup.sh                 installs DSH, the plugins (with the preset) and the benchmark evaluators (one command)
├── PROMPT.md                the prompt to give an Evolve Mode session
├── final_eval.py            final score of a finished ALE-Bench run (private evaluation)
├── private_eval.py          the ALE-Bench private evaluation that final_eval.py runs
├── dist/                    prebuilt plugin tarballs — setup.sh installs these
│   ├── dsh-candidate-builder-0.1.0.tgz
│   └── dsh-evolve-loop-0.1.0.tgz
├── plugins/                 plugin source, for changes and rebuilding the tarballs
│   ├── dsh-candidate-builder/ directory-confined workers (web and runtime tools blocked for workers)
│   └── dsh-evolve-loop/     the evolve service, evolve_run, evolve_status, the runtime tools,
│                            and the "Evolve Mode" preset (presets/evolve.patch.yml, skills/)
└── tasks/
    ├── ale_bench/           10 ALE-Bench problems (ahc008, ahc011, ...)
    ├── frontier_cs/         172 Frontier-CS problems (0, 1, 10, ...)
    ├── math/                8 math problems (circle_packing, heilbronn_triangle, ...)
    ├── adrs/                4 systems problems (cloudcast, eplb, llm_sql, prism)
    ├── kernelbench/         4 KernelBench kernels (convdiv, convmax, layernorm, vgg16)
    ├── kernel_builder/      VLIW SIMD tree-traversal kernel optimization (CPU simulator)
    └── evaluator_sources.json   where each evaluator was taken from
```

## Tasks

| benchmark | folder | tasks | adapted from | evaluator needs |
| --- | --- | --- | --- | --- |
| ALE-Bench | `tasks/ale_bench` | 10 | SkyDiscover | Docker (ALE-Bench images, installed by `setup.sh`) |
| Frontier-CS | `tasks/frontier_cs` | 172 | SkyDiscover | Docker (Frontier-CS judge, installed by `setup.sh`) |
| Math | `tasks/math` | 8 | SkyDiscover | Python (installed by `setup.sh`) |
| ADRS (systems) | `tasks/adrs` | 4 | SkyDiscover | extra Python packages, not installed by `setup.sh`: `torch` (eplb), `pandas`, `networkx` and `skyplane` (cloudcast), `pandas` and `networkx` (llm_sql) |
| KernelBench | `tasks/kernelbench` | 4 | SkyDiscover | `torch`, `pydra`, `modal` and the `kernelbench` package, not installed by `setup.sh` |
| Kernel Builder | `tasks/kernel_builder` | 1 | CORAL | Python 3.11+ only |

Each task is a folder with the problem in `statement.md`, the starting program (`solution.py`, `solution.cpp` or `kernel_builder.py`), the evaluator in `evaluator/`, and its settings in `task.json`. The code a candidate may change lies between the `#EVOLVE_START` and `#EVOLVE_END` markers.

**Kernel Builder.** The program builds the instruction stream for a binary-tree traversal on a simulated VLIW SIMD machine. The evaluator runs eight randomized correctness checks per candidate. Fitness is `147734 / cycles` for correct kernels and zero for failures; 147,734 is the cycle count of the scalar reference, and the supplied starting program takes 11,910 cycles.

## Requirements

| what | version | check |
| --- | --- | --- |
| Node.js | 24.x (the harness needs `^22.19.0` or `>=24.0.0`) | `node -v` |
| pnpm | 11.7.0 | `pnpm -v` |
| git | any | `git --version` |
| DeepSeek Harness | a source clone pinned to **0.1.7-rc.1** (tag `dsh-v0.1.7-rc.1`). `setup.sh` clones and builds it when `$DSH_REPO` is missing, so you do not have to — never install `@deepseek-ai/dsh` from npm instead | `node -p "require('$DSH_REPO/apps/cli/package.json').version"` |
| Python | 3.11 to 3.14, reachable as `python` (tested with 3.13), with `venv` | `python --version` |
| Docker | Engine 24+ with the Compose plugin, usable by your user; the ALE-Bench and Frontier-CS judges run in Docker | `docker version` and `docker compose version` |
| bubblewrap | any; DSH's sandbox on Linux uses `bwrap`, then a Landlock launcher | `bwrap --version` |

**Do not also install `@deepseek-ai/dsh` globally with npm.** A second, older `dsh` on your PATH starts instead of your clone, shows fewer models, and can fail its API requests.

## Installation and usage

### Step 1. Set your paths

Every command below uses these four path variables, all under one base folder you choose. Set them in each new shell (or add them to a shell startup file that survives restarts):

```bash
export BASE=/path/you/choose                 # any folder that survives restarts
export DSH_REPO=$BASE/deepseek-harness       # your DSH clone (the folder with apps/cli/package.json)
export DSH_HOME=$BASE/.dsh                   # DSH's home: profiles, presets, settings, sessions
export KIT=$BASE/Organon                     # this kit
export TASKS=$BASE/evolve-tasks              # where runs write
```

**In a container:** by default DSH keeps everything in `~/.dsh`. If the container's home folder is reset on restart, the installed plugins, the preset, your API settings and your sessions would disappear — put `BASE` on a persistent volume (for example a mounted `/data`).

`DSH_HOME` must have the **same value** when you run `setup.sh` and every time you start DSH — otherwise DSH reads another home and does not see the plugins or the preset.

### Step 2. Install the prerequisites

Debian/Ubuntu example (Node 24 already installed):

```bash
npm install -g pnpm@11.7.0
sudo apt install python-is-python3 python3-venv bubblewrap libcairo2-dev libffi-dev
```

`python-is-python3` matters: the evaluator and the workers run `python`, not `python3`. The cairo libraries are needed by ALE-Bench.

Install Docker Engine 24+ with the Compose plugin (see https://docs.docker.com/engine/install/), then let your user run it and log in again:

```bash
sudo usermod -aG docker $USER
```

### Step 3. Check that the sandbox works

DSH runs the evaluator and the workers' shell commands inside a sandbox. `bwrap` needs to create namespaces, which Docker's default security settings often block:

```bash
bwrap --ro-bind / / true && echo "bwrap works"
```

If this fails with a namespace or permission error, DSH falls back to its Landlock launcher; if that also fails, sandboxed commands refuse to run (`SANDBOX_UNAVAILABLE`) and no candidate can be evaluated. The container then has to be started with a less restrictive seccomp/AppArmor profile — that is a setting of whoever runs the container.

### Step 4. Get the kit

```bash
git clone https://github.com/cheikh025/MorphEvolve.git "$KIT"
```

### Step 5. Run the setup

```bash
bash "$KIT/setup.sh"
```

That one command does the rest: it checks the requirements, clones and builds DSH 0.1.7-rc.1 at `$DSH_REPO` (or uses the clone already there), installs both plugins into `$DSH_HOME` — `dsh-evolve-loop` brings the Evolve Mode preset with it — and verifies the result. It is safe to run again.

It also installs what the task evaluators need, under `$DSH_HOME/benchmarks`: pinned clones of Frontier-CS and ALE-Bench, a Python environment with the evaluator packages (`$DSH_HOME/benchmarks/venv`), the ALE-Bench Docker images, and the Frontier-CS judge, which it starts at `http://localhost:8081`. The first run takes a while.

If you already have a DSH clone, point `DSH_REPO` at it first. If it is not on 0.1.7-rc.1, commit or stash your work in it so setup can switch it.

### Step 6. Copy the tasks where runs can write

A run writes `run/` inside its task folder:

```bash
mkdir -p "$TASKS"
cp -R "$KIT"/tasks/* "$TASKS"/
```

Each task is a folder such as `$TASKS/math/circle_packing`, `$TASKS/ale_bench/ahc008` or `$TASKS/frontier_cs/0`, with the problem in `statement.md`, the starting program (`solution.py`, `solution.cpp`, or `kernel_builder.py`), the evaluator in `evaluator/`, and its settings in `task.json`.

### Step 7. Start DSH and open it

The task evaluators run with `python`, so start DSH with the benchmark environment first on your PATH:

```bash
cd "$DSH_REPO" && PATH="$DSH_HOME/benchmarks/venv/bin:$PATH" pnpm dsh web --no-open
```

DSH serves its page at `http://127.0.0.1:3080` inside the container, and over SSH it only prints the address. Forward that port from your own computer, then open `http://127.0.0.1:3080` there:

```bash
ssh -L 3080:127.0.0.1:3080 <user>@<container-host>
```

This works when your SSH session lands inside the container. If you reach the container another way (for example SSH to a host, then `docker exec`), the container's `127.0.0.1` is not the host's, and port 3080 must also be published by the container.

The first time, add your DeepSeek API key in the page.

### Step 8. Start a run

In the DSH page, for each run:

1. Start a new session.
2. Select the **Evolve Mode** preset.
3. Set the working directory to a task folder, for example `$TASKS/math/circle_packing`.
4. Choose the model **DeepSeek Flash 4.1**.
5. Set reasoning to **max**.
6. Give it **full access**.
7. Give it the [OR-all5 prompt](PROMPT.md) and the absolute path to the controller. `setup.sh` prints both. Use a fresh task directory for each comparison run.

### Shared-search strategy loop

Run `node "$KIT/or-all.mjs" <command> ...` from the task directory. The controller records decisions in `run/or-all/state.json`. Organon keeps the raw candidate code, population, and evaluator output under its existing `run/` paths.

| Command | Arguments and result |
|---|---|
| `init` | JSON with `model`, `benchmark`, `split` (use `single-task` for a task with no split), and `interface` (e.g. `organon-select-mutate-v1`). The default strategy needs no providers. |
| `proposer` | Reads local history, deferred trials and the active policy's source SIM view. Returns the memory IDs shown in this round. |
| `propose` | JSON array of variants with `id`, `problem`, `edit`, `rationale`, `prediction`, `criterion`, and `memoryRefs`. Provide a managed `parentPolicy` or the full `providers` list. A provider definition contains `name`, `purpose`, and `host_code` for `evolve_define`. Use `[]` as the proposal array to continue with the incumbent. |
| `behavior` | For a nonempty proposal array, run before `screen`. Uses existing candidate records to calculate supported parent distributions. Stores snapshot ID and result without generating candidates. |
| `screen` | JSON with `trial` (a proposed ID or null), `limit` (round cap), `trialLimit` (optional when keeping the incumbent), `rationale`, `memoryRefs`, and `rejected` (a map from deferred proposal IDs to reasons). |
| `open` | Arguments `incumbent` or `trial`, candidate cap, and a snapshot JSON. Run `evolve_run` in the same task directory with the returned arguments. |
| `observe` | Snapshot JSON with an additional `outcome` string. Reads the new candidate IDs, scores, failed and missing evaluations, and parent counts from Organon. Trial observations include scored candidate IDs and evaluator-reported timeout or error signals when available. |
| `selector` | Reads measured evidence and local SIM. Use the observations for this trial and the evidence named in its pre-registered criterion. |
| `select` | JSON with `choice` (the tested proposal ID or `keep`), `assessment`, `rationale`, and `memoryRefs`. Use `adopt`, `reject`, `insufficient_evidence`, or `unchanged`. For `insufficient_evidence`, supply `evidenceGap` and `retryWhen`. Optionally include `diagnosisRevision` with a cited memory ID and the supporting scored trial candidate IDs. Returns the required strategy and expected provider snapshot. |
| `confirm` | After applying the decision, pass a fresh snapshot JSON. Completes the round. Records adopted edits, unadopted trial summaries, and any submitted diagnosis revision as separate SIM records. |
| `status`, `finalize` | Inspect state, or close the search and report the historical best valid result. |

A snapshot JSON is the actual `evolve_plugins` result (`providers` and `plugins`) augmented with the exact configured `model`. Never reuse a stale snapshot after switching providers. The controller checks matching reported plugin IDs and package IDs. Keep the standard `loop`, `evaluate`, and `survive` providers and change `select` or `mutate`. The controller coordinates the workflow; the Evolve Mode agent calls the DSH tools.

For the pre-screen behavior check, use a managed proposal such as `"parentPolicy":{"type":"blend-uniform","uniformShare":0.25}` and omit `providers`. It mixes the default fitness-proportional selector with uniform selection over the live pool. The example blend is a strategy setting, independent of the acceptance criteria. With a default or previously managed incumbent, the controller returns the exact provider definition to use for the trial and computes probabilities using the same implementation. It reports the largest parent share, how many parents have a nonzero chance, and the share going to recorded failed parents. Custom provider code can still be proposed, but the behavior check reports it as unavailable. Parent probabilities describe selection behavior; the next real chunk supplies fitness evidence.

If trial results are inconclusive, for example because higher parent diversity has not yet produced informative fitness results, defer adoption with `{"choice":"keep","assessment":"insufficient_evidence","rationale":"Sources diversified; search value is still unclear","memoryRefs":[],"evidenceGap":"Need to observe whether diverse parents produce retainable solutions","retryWhen":"The same concentration and stagnation recur with enough budget for a normal chunk"}`. Correctly restore and confirm the incumbent. The retained strategy stays the incumbent, the trial and evidence gap remain in round history, and the next `proposer` can retrieve them.

For a warmup round, register no proposals, then screen with `{"trial":null,"limit":5,"rationale":"Collect initial feedback","memoryRefs":[]}`. Open an incumbent chunk, observe it, read the selector, choose `keep`, and confirm. Later rounds can allocate part of the same round cap to one trial. Every new candidate is counted once, including failed or interrupted attempts. Candidates generated by a trial remain in the normal population or history according to Organon's own survival decisions, even after restoring the previous strategy. Two chunks on this shared state can start at different points in the search; interpret them as sequential evidence.

To carry a revised diagnosis forward, add `"diagnosisRevision":{"memoryRef":3,"evidenceCandidateIds":["c000004"],"finding":"The trial reduced parent concentration without a measured fitness gain in this batch.","scope":"One scored chunk on this task and model. A fitness effect remains uncertain."}` to the `select` payload. The tested proposal must cite that numeric SIM ID in `memoryRefs`, and every supporting candidate ID must have a recorded score in the trial. On `confirm`, a `trial_summary` records the unadopted proposal, its prediction, the structured measurements, and the decision category, even when no revision was submitted. A `diagnosis_revision` separately links to the old entry via `memoryRef` and to the current trial summary or adopted edit via `evidenceRef`. This keeps the observed results available independently of the model's interpretation.

For later transfer, use `export <new file>` after finalization and pass that file as the second argument to `init` in a fresh compatible task. This carries the retained provider definitions and SIM, including adopted edits, unadopted trial summaries, and diagnosis revisions. OR-all5 can also initialize from compatible OR-all4 or OR-all2 transfers. Use `memorySource` in the `init` configuration to carry the evidence alone. Activate imported provider definitions before the first incumbent chunk when using the full transfer path.

On confirm, each memory record stores `model`, `benchmark`, `task`, and `round` on their own. `prediction` stays the claim registered before the trial. `fulfillment` is a separate record of the assessment, whether fitness improved, and any evaluator timeout or error signal. When the source model differs from the target, init keeps only `harness-fault` memories (a timeout or reported evaluator error) and drops scores, parent shares, and search phase. The proposer then sees `high` trust for the same model and benchmark, `mechanism` when only the model changes, `prior` when both change until this run writes a fulfillment that cites the memory, and `benchmark-shift` when only the benchmark changes.

### Step 9. (ALE-Bench tasks only) Get the final score

For ALE-Bench tasks, the score during the search is on the public test cases. When the run is finished, score its best candidate on the hidden test cases:

```bash
"$DSH_HOME/benchmarks/venv/bin/python" "$KIT/final_eval.py" "$TASKS/ale_bench/ahc008"
```

It prints the result and saves it to `run/final.txt` in the task folder. For the other tasks, the fitness recorded during the run is the final score.

### Step 10. (optional) Check the install

Run these after `setup.sh`. Each should give the expected result.

| check | command | expected |
| --- | --- | --- |
| paths set | `echo "$DSH_REPO $DSH_HOME"` | your two paths, in every shell you use |
| only the clone runs DSH | `which -a dsh` | nothing |
| DSH version | `node -p "require('$DSH_REPO/apps/cli/package.json').version"` | `0.1.7-rc.1`; DSH refuses the plugins on another version (outside `>=0.1.7-rc.1 <0.2.0`) |
| sandbox | `bwrap --ro-bind / / true && echo ok` | `ok` |
| plugins listed in the profile | `grep -A6 '"bundles"' "$DSH_HOME/profiles/web/package.json"` | includes `dsh-candidate-builder` and `dsh-evolve-loop` |
| workers cannot use the web | `grep -c web_search "$DSH_HOME/profiles/web/node_modules/dsh-candidate-builder/lib/index.js"` | `1` |
| status tool installed | `grep -c evolve_status "$DSH_HOME/profiles/web/node_modules/dsh-evolve-loop/src/index.js"` | `2` |
| preset installed | `ls "$DSH_HOME/profiles/web/node_modules/dsh-evolve-loop/presets"` | `evolve.patch.yml` |
| evaluator environment | `"$DSH_HOME/benchmarks/venv/bin/python" --version` | Python 3.11 to 3.14 |
| Frontier-CS judge | `curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/problems` | `200` |
| ALE-Bench image | `docker image inspect ale-bench:cpp20-202301 --format ok` | `ok` |
| evaluator works | `cd "$TASKS/math/circle_packing" && "$DSH_HOME/benchmarks/venv/bin/python" -B "$DSH_HOME/profiles/web/node_modules/dsh-evolve-loop/src/providers/run_evaluator.py" . solution.py` | one JSON line with `"fitness"` and `"metrics"` |
| the plugins load in DSH | in an Evolve Mode session, ask it to call `evolve_status` | default providers for loop, select, mutate, evaluate, survive; `budget: null` before the first run |
| runtime changes work | in an Evolve Mode session, ask it to call `evolve_plugins` | `{ "plugins": [], "providers": { ... } }` |
| workers run in DSH | in a task folder, ask it to run `evolve_run` with `candidates: 1` | a worker starts, and the new candidate gets a score |

## Troubleshooting

- **The Evolve preset or the plugins are missing in DSH** — DSH was started with a different `DSH_HOME` than `setup.sh` used. Check `echo $DSH_HOME` in the shell that starts DSH.
- **Fewer models than before, or DeepSeek API requests fail** — an older `dsh` is running instead of your clone. Check `which -a dsh`; remove a global install with `npm uninstall -g @deepseek-ai/dsh`, and start DSH with `pnpm dsh web` from the clone.
- **`SANDBOX_UNAVAILABLE`** — neither `bwrap` nor the Landlock launcher could start; see Step 3.
- **`evolve_define` or `evolve_activate` says the runner is missing** — the host composition does not mount `@deepseek-ai/dsh-cordis-host-runner`. The DSH web profile mounts it by default; use the `web` profile.
- **`python not found`** — install `python-is-python3`, or put a `python` symlink to `python3` on your PATH.
- **Every candidate fails to evaluate with an import error** — DSH was started without the benchmark environment on its PATH; start it as in Step 7.
- **setup.sh cannot reach Docker** — start the Docker daemon and add your user to the `docker` group (Step 2), then log in again.
- **The Frontier-CS judge does not answer** — see its logs with `cd "$DSH_HOME/benchmarks/Frontier-CS/algorithmic" && docker compose logs`. It runs as a privileged container, which Docker must allow.
- **The page does not open** — forward port 3080 (Step 7); DSH does not open a browser over SSH.
- **Evaluation fails at the baseline with a permission error** — the session's sandbox mode is `read-only`; the evaluator needs `workspace-write` to write its temporary files.
- **Everything disappeared after a container restart** — `DSH_HOME`, the clone, the kit or the tasks were not under a persistent folder.
- **Evolve Mode is not listed, or cannot be selected** — DSH refused `dsh-evolve-loop` or its preset. DSH prints the reason at startup and saves full startup diagnostics; an `incompatible-version` refusal means the DSH clone is not 0.1.7.
- **`evolve_status` or a worker fails** — the plugins are built and tested against DSH 0.1.7-rc.1. On another version something they use may have changed; keep the exact error, since the plugin source may then need updating for that version.

## Uninstall

```bash
cd "$DSH_REPO"
pnpm dsh plugin --profile web remove dsh-evolve-loop
pnpm dsh plugin --profile web remove dsh-candidate-builder
cd "$DSH_HOME/benchmarks/Frontier-CS/algorithmic" && docker compose down
rm -rf "$DSH_HOME/benchmarks"
```

## Acknowledgments

The benchmark tasks are adapted from [SkyDiscover](https://github.com/skydiscover-ai/skydiscover) and [CORAL](https://github.com/Human-Agent-Society/CORAL). We thank their authors.
