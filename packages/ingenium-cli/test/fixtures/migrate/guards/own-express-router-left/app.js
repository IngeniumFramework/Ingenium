const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

// The option keeps this router Express. It is mounted on an app that is converted.
const admin = express.Router({ caseSensitive: true })
admin.use(requireAuth)
admin.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})
admin.post('/users', (req, res) => {
  res.status(201).json({ created: true })
})

app.get('/health', (req, res) => {
  res.json({ ok: true })
})
app.use('/admin', admin)

app.listen(process.env.PORT)
