import amqp from 'amqplib'
const c = await amqp.connect(process.env.AMQP_URL || 'amqp://localhost:5672')
const ch = await c.createChannel()
for (const q of ['q.agent.reviewer.gate3', 'q.orch.reviewer.gate3']) {
  const info = await ch.checkQueue(q)
  console.log(q, '→', info.messages, 'msgs, consumers:', info.consumers)
}
// 监听 result 队列 8 秒
console.log('\n等 result 队列 8s...')
const timer = setTimeout(() => { console.log('8s 内没收到'); c.close(); process.exit(0) }, 8000)
await ch.consume('q.orch.reviewer.gate3', (msg) => {
  clearTimeout(timer)
  console.log('=== 收到 result ===')
  console.log(msg.content.toString().slice(0, 600))
  c.close(); process.exit(0)
}, { noAck: true })
