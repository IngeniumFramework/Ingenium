const express = require('express')
const app = express()

const users = express.Router()
users.get('/users/:id', (req, res) => {
  res.json({ user: req.params.id })
})

app.use('/orgs/:id', users)

app.listen(process.env.PORT)
