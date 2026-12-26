const express = require('express')
const installAuth = require('./auth')
const app = express()

installAuth(app)

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.listen(process.env.PORT)
