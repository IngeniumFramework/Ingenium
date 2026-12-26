const express = require('express')
const app = express()

app.use((req, res, next) => {
  if (req.hostname === 'evil.test' || req.protocol !== 'http' || req.secure) {
    return res.status(403).json({ error: 'forbidden' })
  }
  next()
})

app.get('/whoami', (req, res) => {
  res.json({ protocol: req.protocol, secure: req.secure })
})

app.listen(process.env.PORT)
