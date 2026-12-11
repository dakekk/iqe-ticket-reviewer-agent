# 示例

| 目录 | 用途 |
| --- | --- |
| [protocol/v1/input.json](protocol/v1/input.json) | 入站 `{orchestrator, agent}` 业务样例 |
| [protocol/v1/output.json](protocol/v1/output.json) | 评审结果样例（approve / ok） |

样例中的 IP、节点名、凭据均为脱敏值，不要替换成真实生产消息。

## 投递样例

```bash
# 直接投递 input.json，并等待评审结果回包
node scripts/send-command.mjs examples/protocol/v1/input.json

# 以编排层账号投递 v2 envelope
node scripts/send-orch-envelope.mjs examples/protocol/v1/input.json
```
