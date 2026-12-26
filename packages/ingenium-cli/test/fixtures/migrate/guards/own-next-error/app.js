const express = require('express')
const app = express()

app.use((req, res, next) => {
  if (req.headers.authorization !== 'Bearer secret') {
    const err = new Error('unauthorized')
    err.status = 401
    return next(err)
  }
  next()
})

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message })
})

app.listen(process.env.PORT)
