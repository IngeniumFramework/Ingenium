const express = require('express')
const app = express()

let guard = function (req, res, next) {
  next()
}
guard = function (req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

app.use(guard)

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.listen(process.env.PORT)
