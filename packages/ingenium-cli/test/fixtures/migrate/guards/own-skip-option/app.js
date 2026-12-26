const express = require('express')
const rateLimit = require('express-rate-limit')
const app = express()

app.use(
  rateLimit({
    windowMs: 60000,
    max: 1,
    skip: (req) => req.path.startsWith('/health'),
  }),
)

app.get('/health', (req, res) => {
  res.json({ ok: true })
})
app.post('/login', (req, res) => {
  res.json({ in: true })
})

app.listen(process.env.PORT)
