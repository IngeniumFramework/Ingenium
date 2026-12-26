import { Router } from 'express'

import orders from './orders.js'

const shop = Router()

shop.use((req, res, next) => {
  res.set('X-Shop-User', req.user.name)
  next()
})

shop.get('/', (req, res) => {
  res.json({ shop: 'open', for: req.user.name })
})

shop.get('/cart', (req, res) => {
  res.json({ items: [], total: 0 })
})

shop.use('/orders', orders)

export default shop
