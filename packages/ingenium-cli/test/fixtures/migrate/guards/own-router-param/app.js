const express = require('express')
const app = express()

const router = express.Router()
router.param('id', (req, res, next, id) => {
  if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'bad id' })
  next()
})
router.get('/users/:id', (req, res) => {
  res.json({ user: req.params.id })
})

app.use(router)

app.listen(process.env.PORT)
