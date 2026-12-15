/**
 * Piping a CLI into `head`/`less` closes stdout early; Node then throws EPIPE
 * from the next write. Exiting quietly is the expected Unix behaviour.
 */
export function guardEpipe() {
  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') process.exit(0)
    throw error
  })
}
