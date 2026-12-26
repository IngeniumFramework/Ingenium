const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const router = express.Router()
router.get('/open', (req, res) => {
  res.json({ open: true })
})
router.use(requireAuth)
router.get('/closed', (req, res) => {
  res.json({ closed: true })
})

app.use('/r', router)

app.listen(process.env.PORT)
