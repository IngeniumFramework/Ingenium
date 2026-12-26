const express = require('express')
const app = express()

const INTERNAL = ['localhost', '127.0.0.1', '[::1]']

app.use((req, res, next) => {
  if (INTERNAL.includes(req.hostname)) return res.status(403).json({ error: 'not from here' })
  next()
})

app.get('/whoami', (req, res) => {
  res.json({ ok: true })
})

app.listen(process.env.PORT)
