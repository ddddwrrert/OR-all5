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

## 消融与外环

外环沿用 Kernel Builder 的托管 `blend-uniform` 父代选择实验。按 OR-all5 的正常流程运行若干互相独立的任务副本，初始化时省略 `memorySource`，每个副本在 `confirm` 后保存整个任务目录。每个检查点须保留配置指定的候选额度。使用同一任务、模型、接口及数据划分。将开发与验证目录分别填进 [memory.example.json](memory.example.json) 的副本。源 SIM 可以来自已结束的 OR-all5 运行，也可使用具备整数 ID 的 OR-all4 导出。源运行和验证运行分开准备。每条命令使用一个新输出目录。

```sh
node "$KIT/memory-evolution.mjs" memory-experiment.json ablation
node "$KIT/memory-evolution.mjs" memory-experiment.json evolve
```

- `ablation` 从每个开发检查点分出无源记忆、完整源记忆、等字节上限的最近记录、状态检索四组。源 SIM 只注入隔离的 proposer 请求。`summary.json` 给出逐检查点的 `bestCycles` 对照，各组目录记录每轮展示和引用的记忆。
- `evolve` 先收集现有规则的开发轨迹。试验有有效评分却未刷新最好成绩时，可以生成优先并列支持与反面证据的变体。若同一检查点重复试验过未见收益的设置，也可以生成优先回看失败试验的变体。开发阶段挑出一版，锁定后在不同来源运行的验证检查点上复跑。每组用同样数量的候选，`bestCycles` 越低越好。验证平均收益须严格超过 `minimumImprovement`，各搜索状态组的平均收益须至少为零。输出汇总计入开发和验证阶段完成的候选评估。

验证通过时输出 `promotion.json`。在另一个使用**同一份源 SIM、同一任务配置和同一版现行检索规则**的目标运行里，完成一轮 `confirm` 后可应用。

```sh
node "$KIT/or-all.mjs" memory-adopt /absolute/path/to/promotion.json
```

`state.json` 的 `memoryPolicyHistory` 保留启用记录。`promotion.json` 是本地实验产物，应用时校验配置、源 SIM 指纹、现行规则和验证分数。结论适用于实测检查点。扩大到新任务或模型时需要重新评测。

历史的单条诊断可见性实验仍可按 [EXPERIMENTS.md](EXPERIMENTS.md) 在 OR-all5 检查点上复用。
