const { Router } = require('express')

const router = Router({ mergeParams: true })

router.get('/', (req, res) => {
  res.json({ user: req.params.id, posts: [] })
})

module.exports = router
