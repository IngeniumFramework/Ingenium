const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

if (process.env.HIDE_BANNER === '1')
  app.disable('x-powered-by')
app.use(requireAuth)

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice', 'bob'] })
})

app.listen(process.env.PORT)
