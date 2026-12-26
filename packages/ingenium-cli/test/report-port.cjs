// Preloaded into every fixture app the migrate tests start. The app is told to
// listen on port 0 and this reports, on file descriptor 3, the port it got.
//
// WHY not pick a free port first and pass it in: between closing the probe and
// the app's own listen() another test's server can take that port. The harness
// then talks to a stranger (an HTTP/2 test server answers "Expected HTTP/"),
// or to nothing (ECONNREFUSED). Seen on a loaded CI runner.
'use strict'
const { writeSync } = require('node:fs')
const net = require('node:net')

const listen = net.Server.prototype.listen
let reported = false
net.Server.prototype.listen = function (...args) {
  const first = args[0]
  const wanted = first !== null && typeof first === 'object' ? first.port : first
  // Only the server that was given PORT: a fixture may run others on fixed ports.
  if (!reported && Number(wanted) === 0) {
    this.once('listening', () => {
      const address = this.address()
      if (reported || address === null || typeof address !== 'object') return
      reported = true
      try {
        writeSync(3, `${address.port}\n`)
      } catch {
        // Started by hand, without the harness's pipe.
      }
    })
  }
  return listen.apply(this, args)
}
