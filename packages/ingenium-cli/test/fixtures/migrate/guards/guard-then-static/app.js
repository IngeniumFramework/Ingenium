const express = require('express')
const path = require('path')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

app.get('/health', (req, res) => {
  res.json({ ok: true })
})

// everything below needs a login
app.use(requireAuth)
app.use('/private', express.static(path.join(__dirname, 'private')))

app.listen(process.env.PORT)
