const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

function protect(prefix) {
  app.use(prefix, requireAuth)
}

app.get('/health', (req, res) => {
  res.json({ ok: true })
})
protect('/admin')
protect('/billing')

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})
app.get('/billing/invoices', (req, res) => {
  res.json({ invoices: [1] })
})

app.listen(process.env.PORT)
