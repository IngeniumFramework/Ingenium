const express = require('express')
const app = express()

app.use((req, res, next) => {
  if (req.path.startsWith('/admin') && req.headers.authorization !== 'Bearer secret') {
    return res.status(401).json({ error: 'unauthorized' })
  }
  next()
})

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})
app.get('/health', (req, res) => {
  res.json({ ok: true })
})

app.listen(process.env.PORT)
