# OR-all5 流程图

先并行验证各 5 个候选，证据不足时在原分支各补 5 个，整组最多扣 10。

```mermaid
---
config:
  theme: base
  htmlLabels: false
  themeVariables:
    fontFamily: 'Microsoft YaHei, Arial, sans-serif'
    fontSize: '18px'
    lineColor: '#334155'
    edgeLabelBackground: '#F1F5F9'
  flowchart:
    nodeSpacing: 30
    rankSpacing: 36
    wrappingWidth: 220
---
flowchart TB
  subgraph inner["内环 · SIM"]
    direction LR
    archive["源 SIM<br/>诊断、试验、评分引用"]
    view["按搜索状态检索<br/>诊断与评分证据"]
    propose["Proposer<br/>提出策略变异"]
    observe["筛选并执行<br/>官方判题后确认"]
    local["本地 SIM<br/>追加试验与修订"]
    archive -->|历史证据| view
    view -->|本轮可见证据| propose
    propose -->|候选策略| observe
    observe -->|实际结果| local
    local -. 本地试验历史 .-> propose
  end

  subgraph outer["外环 · 检索进化"]
    direction LR
    audit["检索审计<br/>展示、引用与结果"]
    develop["离线读已有试验<br/>最多提出一版 · 0 个新候选"]
    validate["先并行各跑 5 个<br/>证据不足各补 5 个<br/>一对最多扣 10"]
    promote["验证通过<br/>确认后启用新版规则"]
    audit -->|已评分记录| develop
    develop -->|锁定候选规则| validate
    validate -->|达标的对照结果| promote
  end

  inner -->|记录引用与评分| outer
  outer -. 更新检索规则 .-> inner

  classDef evidence fill:#E8F3ED,stroke:#287054,color:#122F25,stroke-width:2px
  classDef search fill:#EAF0FC,stroke:#385B98,color:#172C4A,stroke-width:2px
  classDef evolution fill:#F2EBFA,stroke:#725597,color:#332245,stroke-width:2px
  class archive,local,audit evidence
  class view,propose,observe search
  class develop,validate,promote evolution
  style inner fill:#F8FBFF,stroke:#B3C2D7,color:#202C40,stroke-width:2px
  style outer fill:#FCFAFF,stroke:#C9B8DB,color:#342842,stroke-width:2px
  linkStyle default stroke:#334155,stroke-width:2.5px
```
