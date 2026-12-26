function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

module.exports = function installAuth(app) {
  app.use(requireAuth)
}
