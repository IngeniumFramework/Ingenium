const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const admin = express()
admin.use(requireAuth)
admin.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.use('/admin', admin)

app.listen(process.env.PORT)
