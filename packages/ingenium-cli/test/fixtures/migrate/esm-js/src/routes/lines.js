import { Router } from 'express'

const lines = Router({ mergeParams: true })

lines.get('/:lineNo', (req, res) => {
  res.json({ order: req.params.orderId, line: Number(req.params.lineNo) })
})

export default lines
