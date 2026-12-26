const express = require('express')

const postsRouter = require('./posts')

const router = express.Router()

const users = new Map([
  ['1', { id: '1', name: 'Ada' }],
  ['2', { id: '2', name: 'Grace' }],
])

router.use((req, res, next) => {
  res.set('X-Area', 'users')
  next()
})

router.get('/', (req, res) => {
  res.json([...users.values()])
})

router.get('/:id', (req, res) => {
  const user = users.get(req.params.id)
  if (!user) {
    return res.status(404).json({ error: 'no such user' })
  }
  res.json(user)
})

router.post('/', (req, res) => {
  if (!req.body || typeof req.body.name !== 'string') {
    return res.status(400).json({ error: 'name is required' })
  }
  const id = String(users.size + 1)
  users.set(id, { id, name: req.body.name })
  res.status(201).json(users.get(id))
})

router.use('/:id/posts', postsRouter)

module.exports = router
