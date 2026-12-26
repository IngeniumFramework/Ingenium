const express = require('express')
const app = express()

const LOCAL = ['127.0.0.1', '::1', '::ffff:127.0.0.1']

app.use((req, res, next) => {
  if (!LOCAL.includes(req.ip) || req.hostname === 'evil.test' || req.protocol !== 'http' || req.secure) {
    return res.status(403).json({ error: 'forbidden' })
  }
  next()
})

app.get('/whoami', (req, res) => {
  res.json({ ip: req.ip, hostname: req.hostname, protocol: req.protocol, secure: req.secure })
})

app.listen(process.env.PORT)
