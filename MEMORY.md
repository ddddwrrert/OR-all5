# OR-all5 的 SIM 与记忆检索进化

![OR-all5 双层流程](figures/or-all5-cycle-detailed.png)

[简版流程图](figures/or-all5-sim-memevolve.md)

OR-all5 把 **SIM 记录**与**选择源 SIM 的策略**分别持久化。每轮真实试验仍由 Organon 的官方 evaluator 打分。控制器收到确认后追加本地试验摘要、行为检查和诊断修订，并记录 proposer 本轮看到了哪些 ID、引用了哪些 ID。引用记录反映模型自报的证据使用。源 SIM 切片只供 proposer 选择策略，本地试验记录和当前评分继续供两种角色使用。

## 在任务中使用

跟随 [环境安装与单轮流程](README.md)。从目标任务目录初始化，`taskName` 在同一任务的独立运行中使用同一个名字。`memorySource` 接受兼容的 SIM 导出，并从目标任务自己的父代策略开始。需要一并继承父代策略时，可沿用 `init` 的第二个参数传入完整 transfer 文件。

```sh
node "$KIT/or-all.mjs" init '{"model":"YOUR_DSH_MODEL","benchmark":"kernel_builder","split":"single-task","interface":"organon-select-mutate-v1","taskName":"kernel_builder","memorySource":"/absolute/path/to/source-sim.json"}'
```

默认按任务、模型和搜索状态匹配源记录。搜索状态来自最近 15 和 5 个候选的改进、有效评分数以及当前父代最大选择概率。无法确定状态时保留 `unknown`，仍可按任务、模型与时序匹配。检索带上诊断所引用的证据，并在统一的紧凑 JSON 表示上计量 UTF-8 字节。`recent` 与 `state` 使用同一个字节上限，模型实际 token 数取决于所用 tokenizer。`full` 显示整份紧凑化证据。`none` 隐藏源 SIM。以上策略可在 `init` 的 `memoryPolicy` 字段指定。

跨模型迁入时，每条记忆带 `memoryClass`。`search-state` 是原 run 的分数、父代份额和搜索阶段；`harness-fault` 是评估结果里的 `timeout_reported` 或 `error_reported`。模型与源记录不同时，只放行 `harness-fault`，并去掉其中的分数和搜索状态，避免原 run 的状态进入从零开始的新 run。写入时每条记忆单独记下 `model`、`benchmark`、`task` 和 `round`。`prediction` 只保留试验前的预测；`fulfillment` 另记本轮评估、是否提高，以及结构故障信号。

检索时按这两栏和出处降权。同模型同基准标为 `high`，预测和兑现可以直接用。换模型、不换基准标为 `mechanism`：机制文字可作参考，参数、适应度和兑现里的 `improved` 不进入上下文。模型和基准都不同标为 `prior`，只保留出处、预测和兑现；本 run 在同模型、同基准、同任务上写出引用该条且带兑现记录的新记忆之后，机制部分才改为 `verified-prior`。同模型、换基准标为 `benchmark-shift`，记录仍可读，但不算本 run 的经验。

## 消融与外环

外环沿用 Kernel Builder 的托管 `blend-uniform` 父代选择实验。使用同一任务、模型、接口及数据划分，把目录填进 [memory.example.json](memory.example.json) 的副本。源 SIM 可以来自已结束的 OR-all5 运行，也可使用具备整数 ID 的 OR-all4 导出。每条命令使用一个新输出目录。

```sh
node "$KIT/memory-evolution.mjs" memory-experiment.json ablation
node "$KIT/memory-evolution.mjs" memory-experiment.json evolve
```

- `ablation` 从 `development` 中每个可续跑的检查点分出无源记忆、完整源记忆、等字节上限的最近记录、状态检索四组。仍由 `extraCandidates` 控制每组候选数，默认 30。源 SIM 只注入隔离的 proposer 请求。`summary.json` 给出逐检查点的 `bestCycles` 对照，各组目录记录每轮展示和引用的记忆。
- `evolve` 只读 `development` 里已确认的试验记录，阶段开销是 **0 个新增候选**。开发目录可以是已结束的旧运行，也可以是导出源 SIM 的那次运行。优先针对重复的无收益父代设置提出变体。也可以用现有的正反证据提出一个并列展示的变体。每次最多选一版。如果证据不足，或回放开发记录时发现新版取出的记忆及顺序完全相同，就结束且花 0 个候选。
- 有入选规则后，只在 `validation` 的独立检查点上做短对照。旧版和新版从同一检查点分叉并行，先各跑 **5 个候选**。如果两边都未达到判胜门槛，就在各自的分支上再并行续跑 **5 个**，每臂累计 **10 个**。追加前确认总额度和检查点剩余容量。任一方向判胜，都要求平均收益严格超过 `minimumImprovement`，且各搜索状态组的平均收益至少为零。新版胜出才生成启用文件，第二段后仍证据不足就沿用旧规则。
- 一对分支按较大用量扣一次预算，多个检查点的扣账相加。由 `validationCandidates`、`validationMaxCandidates` 和 `evolutionBudget` 分别设置初始每臂额度、累计每臂额度和总扣账上限，默认 **5、10、10**。验证须在已 `confirm`、未结束、未导入源 SIM 的检查点上运行，且与开发运行独立。
- `summary.json` 的 `validationAtFirstLook` 记录第一段结果，`validation` 记录最终结果。第一段结束时，`candidateBudgetUsed` 扣 **5**，`candidateEvaluations` 记实际新增 **10**。续跑后两者累计为 **10** 和 **20**。四组消融按各臂用量相加记账。
- 省略 `validation` 或将其设为 `[]` 时，`evolve` 只做离线诊断，可以一并省略 `runner` 和 `decision`。有候选规则时，结果为 `awaiting_validation`。

验证通过时输出 `promotion.json`。在另一个使用**同一份源 SIM、同一任务配置和同一版现行检索规则**的目标运行里，完成一轮 `confirm` 后可应用。

```sh
node "$KIT/or-all.mjs" memory-adopt /absolute/path/to/promotion.json
```

`state.json` 的 `memoryPolicyHistory` 保留启用记录。`promotion.json` 是本地实验产物，应用时校验配置、源 SIM 指纹、现行规则和验证分数。短批结论只覆盖实际测试的检查点和候选预算。要比较更长搜索视野时，可另行提高验证配置。

历史的单条诊断可见性实验仍可按 [EXPERIMENTS.md](EXPERIMENTS.md) 在 OR-all5 检查点上复用。
