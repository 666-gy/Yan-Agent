// The main process owns the write end. An abrupt desktop exit must also
// release the persistent automation database for the next desktop instance.
function shutdown() {
  // OC's SIGTERM handler interrupts its service scope and releases the cron
  // leader lease. process.exit alone would leave that lease for up to a minute.
  if (!process.emit('SIGTERM')) process.exit(0);
  setTimeout(() => process.exit(1), 3000).unref();
}
process.stdin.once('end', shutdown);
process.stdin.once('error', shutdown);
process.stdin.resume();
