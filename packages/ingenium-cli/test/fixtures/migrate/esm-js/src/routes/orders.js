import express from 'express'

import lines from './lines.js'

const orders = express.Router()

orders.get('/', (req, res) => {
  res.json({ orders: ['o1'] })
})

orders.get('/:orderId', (req, res) => {
  if (req.params.orderId !== 'o1') {
    const err = new Error('order is locked')
    err.code = 'E_SHOP'
    throw err
  }
  res.json({ id: 'o1', lines: 2 })
})

orders.post('/:orderId/cancel', (req, res, next) => {
  next(new Error('cancelling is not possible'))
})

orders.use('/:orderId/lines', lines)

export default orders
