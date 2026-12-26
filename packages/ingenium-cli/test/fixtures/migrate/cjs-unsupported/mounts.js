// Two routers that stay Express, and the app that mounts them. An Express
// router cannot run on an Ingenium app, so this app is left as it is too.
const express = require('express')

const admin = require('./routes/admin')
const legacy = require('./routes/legacy')

const site = express()
site.use('/admin', admin)
site.use('/legacy', legacy)

site.listen(process.env.SITE_PORT || 3001)
