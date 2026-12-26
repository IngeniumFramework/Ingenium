export function stamp(req, res, next) {
  res.set('X-Stamp', req.method + ' ' + req.originalUrl)
  next()
}

export const requireUser = (req, res, next) => {
  const user = req.cookies.user
  if (!user) return res.status(401).json({ error: 'sign in first' })
  req.user = { name: user }
  next()
}
