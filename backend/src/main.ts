import { createServer } from './server.js';

createServer()
  .then((s) => s.start())
  .then((address) => console.log(`Backend listening on ${address}`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
