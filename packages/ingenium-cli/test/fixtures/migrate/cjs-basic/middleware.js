const onFinished = require('on-finished')

let counter = 0

function requestId(req, res, next) {
  req.id = 'req-' + ++counter
  res.setHeader('X-Request-Id', req.id)
  // What body-parser 2 (Express 5) checks before it reads a body.
  res.setHeader('X-Request-Over', String(onFinished.isFinished(req)))
  next()
}

function requireToken(req, res, next) {
  if (req.headers.authorization !== 'Bearer letmein') {
    return res.status(401).json({ error: 'unauthorized' })
  }
  next()
}

module.exports = { requestId, requireToken }
