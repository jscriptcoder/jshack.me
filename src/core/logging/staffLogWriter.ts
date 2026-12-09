/**
 * Whose journal row a contract box's own staff lines sit under: the lines the people who work
 * there left in its live logs on the day before the client posted the job.
 *
 * They are written once, when the job is accepted, and nobody writes under this key again, so
 * the rows under it are exactly what the box was born holding. That is what the client's
 * stealth check compares a contractor's cut against. The traces a visit leaves accrete under the
 * network's own key (`apGatewayLogWriterKey`) on top of these rows, and a player's own write
 * under their own key; neither can touch a row filed here. The `staff:` prefix keeps it from
 * reading as a player's 64-hex public key or as the network's `ap:` key.
 */

export const staffLogWriterKey = (essid: string): string => `staff:${essid}`;
