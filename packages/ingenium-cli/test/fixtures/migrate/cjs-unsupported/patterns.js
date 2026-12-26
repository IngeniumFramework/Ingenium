// Paths that are not plain strings. Ingenium would read each of them as text
// that no request matches, so the app they are registered on is left alone.
const express = require('express')

const patterns = express()

patterns.all('/api/*splat', (req, res, next) => {
  res.set('X-Api', '1')
  next()
})

patterns.get(['/a', '/b'], (req, res) => {
  res.send('either')
})

patterns.use(/^\/re/, (req, res) => res.send('regex mount'))

patterns.listen(process.env.PATTERNS_PORT || 3002)
