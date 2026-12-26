const express = require('express')
const app = express()
const api = express.Router()

api.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})
function apiNotFound(req, res) {
  res.status(404).json({ error: 'no such api endpoint' })
}

app.use('/api', api, apiNotFound)

app.listen(process.env.PORT)
