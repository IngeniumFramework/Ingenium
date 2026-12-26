import type { NextFunction, Request, Response } from 'express'

export function requireKey(req: Request, res: Response, next: NextFunction): void {
  if (req.get('X-Api-Key') !== 'k1') {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  next()
}
