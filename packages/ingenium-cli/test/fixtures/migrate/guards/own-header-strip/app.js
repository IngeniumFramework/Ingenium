const express = require('express')
const app = express()

app.use((req, res, next) => {
  delete req.headers['x-internal-user']
  next()
})

app.get('/me', (req, res) => {
  res.json({ user: req.headers['x-internal-user'] || 'anonymous' })
})

app.listen(process.env.PORT)
