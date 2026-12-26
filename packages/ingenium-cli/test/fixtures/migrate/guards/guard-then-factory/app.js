const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}
function createApiRouter() {
  const router = express.Router()
  router.get('/secrets', (req, res) => {
    res.json({ secrets: ['k1'] })
  })
  return router
}

app.get('/health', (req, res) => {
  res.json({ ok: true })
})

app.use(requireAuth)
app.use('/api', createApiRouter())

app.listen(process.env.PORT)
