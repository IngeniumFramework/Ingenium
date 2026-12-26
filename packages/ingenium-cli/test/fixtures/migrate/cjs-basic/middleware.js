let counter = 0

function requestId(req, res, next) {
  req.id = 'req-' + ++counter
  res.setHeader('X-Request-Id', req.id)
  next()
}

function requireToken(req, res, next) {
  if (req.headers.authorization !== 'Bearer letmein') {
    return res.status(401).json({ error: 'unauthorized' })
  }
  next()
}

module.exports = { requestId, requireToken }
